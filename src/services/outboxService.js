// Delivers durable outbox events to Core's signed internal event inbox.
// ACK = 2xx from Core (durable acceptance). Retries keep the same event_id; DLQ after max attempts.
import { signRequest } from '../security/signing.js';

export class OutboxService {
  constructor({ db, clock, config, logger, fetchImpl }) {
    Object.assign(this, { db, clock, config, logger });
    this.fetch = fetchImpl ?? globalThis.fetch;
  }

  async deliverDue(limit = 20) {
    const url = this.config.core.eventInboxUrl;
    if (!url) return 0; // events remain pending and visible to Core via /events/pending
    const [keyId, secret] = [...this.config.security.outboundKeys.entries()][0] ?? [];
    if (!keyId) {
      this.logger.warn('CORE_EVENT_SIGNING_KEYS missing; outbox delivery paused');
      return 0;
    }
    const events = await this.db.transaction(async (trx) => {
      const rows = await trx('outbox_events').where({ state: 'pending' }).andWhere('next_attempt_at', '<=', new Date(this.clock.now()))
        .orderBy('id').limit(limit).forUpdate().skipLocked();
      if (rows.length) {
        await trx('outbox_events').whereIn('id', rows.map((r) => r.id))
          .update({ next_attempt_at: new Date(this.clock.now() + 60000) }); // soft lease
      }
      return rows;
    });
    const target = new URL(url);
    for (const ev of events) {
      const body = typeof ev.payload === 'string' ? ev.payload : JSON.stringify(ev.payload);
      const headers = signRequest({
        method: 'POST', path: `${target.pathname}${target.search}`, body, keyId, secret, prefix: this.config.security.headerPrefix,
      });
      let ok = false; let err = null;
      try {
        const res = await this.fetch(target, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-RR-Event-Id': ev.event_id, ...headers },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(this.config.core.eventTimeoutMs),
        });
        ok = res.status >= 200 && res.status < 300;
        if (!ok) err = `HTTP ${res.status}`;
      } catch (e) {
        err = String(e.message ?? e);
      }
      const attempts = ev.delivery_attempts + 1;
      if (ok) {
        await this.db('outbox_events').where({ id: ev.id }).update({ state: 'delivered', delivery_attempts: attempts, acked_at: new Date(this.clock.now()), last_error: null });
      } else {
        const dead = attempts >= this.config.core.eventMaxAttempts;
        const backoff = Math.min(2 ** attempts * 1000, 15 * 60 * 1000);
        await this.db('outbox_events').where({ id: ev.id }).update({
          state: dead ? 'dead' : 'pending', delivery_attempts: attempts, last_error: err, next_attempt_at: new Date(this.clock.now() + backoff),
        });
        this.logger[dead ? 'error' : 'warn']({ event_id: ev.event_id, attempts, err }, dead ? 'ALERT: outbox event dead-lettered' : 'outbox delivery failed');
      }
    }
    return events.length;
  }

  /** Pull-mode fallback for Core: list undelivered events after a cursor. */
  async pending({ after_id: afterId = 0, limit = 50 } = {}) {
    const rows = await this.db('outbox_events').whereIn('state', ['pending', 'dead']).andWhere('id', '>', Number(afterId) || 0)
      .orderBy('id').limit(Math.min(Number(limit) || 50, 200));
    return {
      events: rows.map((r) => ({ id: Number(r.id), state: r.state, ...(typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) })),
      next_after_id: rows.length ? Number(rows[rows.length - 1].id) : Number(afterId) || 0,
    };
  }

  /** Pull-mode ACK (durable acceptance by Core). */
  async ack(eventIds) {
    const n = await this.db('outbox_events').whereIn('event_id', eventIds).whereIn('state', ['pending', 'dead'])
      .update({ state: 'delivered', acked_at: new Date(this.clock.now()) });
    return { acknowledged: n };
  }

  /** Authorized ops replay of a dead-lettered event (same event_id). */
  async replay(eventId) {
    const n = await this.db('outbox_events').where({ event_id: eventId, state: 'dead' })
      .update({ state: 'pending', next_attempt_at: new Date(this.clock.now()), delivery_attempts: 0 });
    return { replayed: n === 1 };
  }
}
