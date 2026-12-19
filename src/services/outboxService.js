// Delivers durable outbox events to Laravel Core's inbox: POST {CORE_INTERNAL_API_ORIGIN}/internal/v1/events/supplier
// (CoreSupplierEventInboxController, guarded by VerifyCoreInternalHmacMiddleware:events.deliver).
//
// Mirrors supplier-engine/ratehawk OutboxDeliveryService:
//  * X-Internal-* signature with key ratehawk_to_core_v1, sender "ratehawk", recipient "core";
//  * optional Unix socket transport (CORE_INTERNAL_API_SOCKET), no redirects, origin allowlist;
//  * an event is DELIVERED only on 2xx AND a valid X-Internal-Ack-Signature from Core; otherwise retried with
//    exponential backoff + jitter (same event_id; Core dedupes on event_id and payload fingerprint).
//  * 409 EVENT_PAYLOAD_CONFLICT is permanent: dead-lettered for operator review.
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { HEADERS, signedHeaders, verifyAck, assertTrustedOrigin } from '../security/signing.js';

export const CORE_INBOX_PATH = '/internal/v1/events/supplier';

/** Minimal HTTP POST over TCP or a Unix socket. Resolves { status, headers, body }. */
export function postJson(url, { headers, body, socketPath, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      method: 'POST',
      hostname: u.hostname,
      port: u.port || undefined,
      path: `${u.pathname}${u.search}`,
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
      ...(socketPath ? { socketPath } : {}),
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

export class OutboxService {
  constructor({ db, clock, config, logger, sender }) {
    Object.assign(this, { db, clock, config, logger });
    this.post = sender ?? postJson;
  }

  async deliverDue(limit = 20) {
    const core = this.config.core;
    if (!core.origin || !core.secret) return 0; // events stay pending until Core's inbox is configured
    const url = `${core.origin}${CORE_INBOX_PATH}`;
    try {
      assertTrustedOrigin(url, core.allowedOrigins);
    } catch (err) {
      this.logger.error({ err: err.message }, 'ALERT: Core inbox origin not allowlisted; outbox delivery paused');
      return 0;
    }
    const events = await this.db.transaction(async (trx) => {
      const rows = await trx('outbox_events').where({ state: 'pending' }).andWhere('next_attempt_at', '<=', new Date(this.clock.now()))
        .orderBy('id').limit(limit).forUpdate().skipLocked();
      if (rows.length) {
        await trx('outbox_events').whereIn('id', rows.map((r) => r.id))
          .update({ next_attempt_at: new Date(this.clock.now() + 60000) }); // claim lease
      }
      return rows;
    });

    const sec = this.config.security;
    for (const ev of events) {
      const body = typeof ev.payload === 'string' ? ev.payload : JSON.stringify(ev.payload);
      const envelope = JSON.parse(body);
      const headers = signedHeaders({
        method: 'POST', path: CORE_INBOX_PATH, rawBody: body, keyId: core.keyId, secret: core.secret,
        sender: sec.serviceIdentity, recipient: core.recipient, environment: sec.contractEnvironment,
        contractVersion: sec.contractVersion, correlationId: envelope.core_correlation_id ?? '', now: this.clock.now(),
      });
      let outcome = 'retry';
      let err = null;
      try {
        const res = await this.post(url, { headers, body, socketPath: core.unixSocket || undefined, timeoutMs: core.eventTimeoutMs });
        const ackHeader = res.headers?.[HEADERS.ack.toLowerCase()] ?? '';
        const ackValid = verifyAck(core.secret, Array.isArray(ackHeader) ? '' : ackHeader, {
          timestamp: headers[HEADERS.timestamp], nonce: headers[HEADERS.nonce], statusCode: res.status, responseBody: res.body,
          sender: core.recipient, recipient: sec.serviceIdentity,
        });
        if (!ackValid) err = 'invalid_ack_signature';
        else if (res.status >= 200 && res.status < 300) outcome = 'delivered';
        else if (res.status === 409) { outcome = 'dead'; err = `http_409 ${res.body.slice(0, 200)}`; }
        else err = `http_${res.status}`;
      } catch (e) {
        err = `transport_exception: ${String(e.message ?? e).slice(0, 200)}`;
      }

      const attempts = ev.delivery_attempts + 1;
      if (outcome === 'delivered') {
        await this.db('outbox_events').where({ id: ev.id }).update({ state: 'delivered', delivery_attempts: attempts, acked_at: new Date(this.clock.now()), last_error: null });
        continue;
      }
      const dead = outcome === 'dead' || attempts >= core.eventMaxAttempts;
      const base = Math.min(3600, 15 * 2 ** Math.min(8, attempts)) * 1000; // Laravel: min(3600, 15 * 2^n) seconds
      const jitter = crypto.randomInt(0, Math.max(1, Math.floor(base * 0.2)));
      await this.db('outbox_events').where({ id: ev.id }).update({
        state: dead ? 'dead' : 'pending', delivery_attempts: attempts, last_error: err, next_attempt_at: new Date(this.clock.now() + base + jitter),
      });
      this.logger[dead ? 'error' : 'warn']({ event_id: ev.event_id, attempts, err }, dead ? 'ALERT: outbox event dead-lettered' : 'outbox delivery failed');
    }
    return events.length;
  }

  /** Authorized ops replay of a dead-lettered event (same event_id). */
  async replay(eventId) {
    const n = await this.db('outbox_events').where({ event_id: eventId, state: 'dead' })
      .update({ state: 'pending', next_attempt_at: new Date(this.clock.now()), delivery_attempts: 0 });
    return { replayed: n === 1 };
  }
}
