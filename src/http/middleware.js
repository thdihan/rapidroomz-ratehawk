// Internal API security, mirroring Laravel VerifyInternalHmacMiddleware
// (supplier-engine/ratehawk/app/Http/Middleware/VerifyInternalHmacMiddleware.php):
//   duplicate security headers -> 400 AMBIGUOUS_SECURITY_HEADERS
//   missing headers -> 401 MISSING_HMAC_HEADERS, recipient -> 403 RECIPIENT_MISMATCH,
//   environment -> 403 ENVIRONMENT_MISMATCH, version -> 400 UNSUPPORTED_CONTRACT_VERSION,
//   key -> 401 UNKNOWN_KEY_ID / KEY_REVOKED_OR_DISABLED, sender -> 403 SENDER_IDENTITY_MISMATCH,
//   timestamp -> 401 INVALID_TIMESTAMP / TIMESTAMP_OUT_OF_WINDOW, signature -> 401 INVALID_SIGNATURE,
//   nonce reuse -> 401 REPLAYED_NONCE, scope -> 403 INSUFFICIENT_SCOPE.
// Every authenticated response (success or error) carries X-Internal-Ack-Signature over the exact body bytes.
import crypto from 'node:crypto';
import { HEADERS, SECURITY_HEADERS, canonicalRequest, signCanonical, signAck } from '../security/signing.js';
import { safeEqual } from '../security/canonical.js';
import { GatewayError, Errors } from '../domain/errors.js';

/** JSON serialization that keeps BigInt values exact (as strings). */
export function toJson(body) {
  return JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

/** Correlation id: Core sends X-Correlation-ID (may be empty). */
export function correlation() {
  return (req, res, next) => {
    const incoming = req.headers[HEADERS.correlation.toLowerCase()];
    req.coreCorrelationHeader = typeof incoming === 'string' ? incoming.trim() : '';
    req.correlationId = /^[A-Za-z0-9._:-]{1,128}$/.test(req.coreCorrelationHeader) ? req.coreCorrelationHeader : crypto.randomUUID();
    req.requestId = crypto.randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    next();
  };
}

function reject(code, status) {
  return new GatewayError(code, 'Internal API security verification failed.', { status });
}

/**
 * Builds a per-route guard: `guard('search.execute')`. In SUPPLIER_ENVIRONMENT=local with no inbound key configured,
 * authentication is bypassed (and logged) for developer convenience only; no ack header is produced then.
 */
export function internalAuth({ config, db, logger, clock }) {
  const keys = config.security.inboundKeys;
  const sec = config.security;
  const bypass = config.environment === 'local' && keys.size === 0;
  if (bypass) logger.warn('INTERNAL AUTH BYPASSED: local environment without INTERNAL_API_CORE_SECRET');

  const audit = (row) => db('audit_log').insert({
    actor: row.sender || 'unknown', action: `internal:${row.scope}`, environment: config.environment,
    account_alias: config.ratehawk.accountAlias, correlation_id: row.correlation || null, subject: row.path,
    outcome: row.outcome, details: JSON.stringify({ key_id: row.keyId || null, reason: row.reason ?? null }),
  }).catch(() => {}); // never break request flow on audit failure

  return (scope) => async (req, res, next) => {
    if (bypass) {
      req.caller = 'core';
      return next();
    }
    const h = (name) => {
      const v = req.headers[name.toLowerCase()];
      return typeof v === 'string' ? v.trim() : '';
    };
    const ctx = { scope, path: req.path, correlation: req.coreCorrelationHeader };
    try {
      // Duplicate header detection (Node joins repeated custom headers with ", ").
      const seen = new Set();
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i].toLowerCase();
        if (!SECURITY_HEADERS.includes(name)) continue;
        if (seen.has(name)) throw reject('AMBIGUOUS_SECURITY_HEADERS', 400);
        seen.add(name);
      }
      const keyId = h(HEADERS.keyId);
      const timestamp = h(HEADERS.timestamp);
      const nonce = h(HEADERS.nonce);
      const sender = h(HEADERS.sender).toLowerCase();
      const recipient = h(HEADERS.recipient).toLowerCase();
      const environment = h(HEADERS.environment).toLowerCase();
      const version = h(HEADERS.contractVersion).toLowerCase();
      const signature = h(HEADERS.signature);
      Object.assign(ctx, { keyId, sender });
      if (!keyId || !timestamp || !nonce || !sender || !recipient || !environment || !version || !signature) {
        throw reject('MISSING_HMAC_HEADERS', 401);
      }
      if (recipient !== sec.serviceIdentity.toLowerCase()) throw reject('RECIPIENT_MISMATCH', 403);
      if (environment !== sec.contractEnvironment) throw reject('ENVIRONMENT_MISMATCH', 403);
      if (version !== sec.contractVersion) throw reject('UNSUPPORTED_CONTRACT_VERSION', 400);
      const key = keys.get(keyId);
      if (!key) throw reject('UNKNOWN_KEY_ID', 401);
      if (!['active', 'rotating'].includes(key.status)) throw reject('KEY_REVOKED_OR_DISABLED', 401);
      if (key.sender.toLowerCase() !== sender) throw reject('SENDER_IDENTITY_MISMATCH', 403);
      if (!/^\d+$/.test(timestamp)) throw reject('INVALID_TIMESTAMP', 401);
      const nowSec = Math.floor(clock.now() / 1000);
      if (Math.abs(nowSec - Number(timestamp)) > sec.timestampToleranceSeconds) throw reject('TIMESTAMP_OUT_OF_WINDOW', 401);

      const q = req.originalUrl.indexOf('?');
      const expected = signCanonical(key.secret, canonicalRequest({
        method: req.method,
        path: req.originalUrl, // canonicalPath() drops the query string (Laravel getPathInfo)
        queryString: q >= 0 ? req.originalUrl.slice(q + 1) : '',
        rawBody: req.rawBody ?? '',
        timestamp, nonce, keyId, sender, recipient, environment, contractVersion: version,
      }));
      if (!safeEqual(expected, signature.toLowerCase())) throw reject('INVALID_SIGNATURE', 401);

      try {
        await db('request_nonces').insert({
          key_id: keyId, nonce: nonce.slice(0, 128), expires_at: new Date(clock.now() + sec.timestampToleranceSeconds * 2000),
        });
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') throw reject('REPLAYED_NONCE', 401);
        throw err;
      }
      if (!key.scopes.includes(scope)) throw reject('INSUFFICIENT_SCOPE', 403);

      await audit({ ...ctx, outcome: 'allowed' });
      req.caller = sender;
      req.internalAuth = { secret: key.secret, timestamp, nonce, responder: sec.serviceIdentity, caller: sender };
      return next();
    } catch (err) {
      if (err instanceof GatewayError) {
        logger.warn({ reason: err.code, path: req.originalUrl, correlation_id: req.correlationId }, 'internal auth rejected');
        await audit({ ...ctx, outcome: 'rejected', reason: err.code });
      }
      return next(err);
    }
  };
}

/** Sends JSON with the exact bytes covered by X-Internal-Ack-Signature (when the request was authenticated). */
export function sendJson(req, res, status, body) {
  const raw = toJson(body);
  const a = req.internalAuth;
  if (a) {
    res.setHeader(HEADERS.ack, signAck(a.secret, {
      timestamp: a.timestamp, nonce: a.nonce, statusCode: status, responseBody: raw, sender: a.responder, recipient: a.caller,
    }));
    res.setHeader(HEADERS.ackCorrelation, req.coreCorrelationHeader ?? '');
  }
  res.status(status).type('application/json').send(raw);
}

/** Laravel error envelope: { status:"error", error_code, message, schema_version:"v1" } (+ optional extras). */
export function errorHandler({ logger }) {
  return (err, req, res, _next) => {
    let e = err;
    if (err?.type === 'entity.parse.failed') e = Errors.validation('Malformed JSON body');
    else if (err?.type === 'entity.too.large') e = new GatewayError('PAYLOAD_TOO_LARGE', 'Request body too large', { status: 413 });
    else if (!(err instanceof GatewayError)) {
      logger.error({ err, path: req.originalUrl, correlation_id: req.correlationId }, 'unhandled error');
      e = new GatewayError('INTERNAL_ERROR', 'Internal error', { status: 500 });
    }
    if (e.status >= 500 && err instanceof GatewayError) {
      logger.warn({ code: e.code, provider: e.provider, correlation_id: req.correlationId }, 'request failed');
    }
    const body = { status: 'error', error_code: e.code, message: e.message, schema_version: 'v1' };
    if (e.details && typeof e.details === 'object' && !Array.isArray(e.details) && e.details.extra) Object.assign(body, e.details.extra);
    else if (e.details !== undefined && e.details !== null) body.details = e.details;
    sendJson(req, res, e.status, body);
  };
}
