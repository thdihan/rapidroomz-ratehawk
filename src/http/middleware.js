import crypto from 'node:crypto';
import { verifyRequest, headerNames } from '../security/signing.js';
import { GatewayError, Errors } from '../domain/errors.js';

/** Correlation id: accept Core's header (bounded charset) or mint one. */
export function correlation(prefix) {
  const h = headerNames(prefix).correlation.toLowerCase();
  return (req, res, next) => {
    const incoming = req.headers[h];
    req.correlationId = typeof incoming === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming) ? incoming : crypto.randomUUID();
    req.requestId = crypto.randomUUID();
    res.setHeader(headerNames(prefix).correlation, req.correlationId);
    res.setHeader('X-Request-Id', req.requestId);
    next();
  };
}

/**
 * HMAC authentication + durable replay protection. In SUPPLIER_ENVIRONMENT=local with no caller
 * keys configured, auth is bypassed (explicitly logged) for developer convenience only.
 */
export function internalAuth({ config, db, logger, clock }) {
  const keys = config.security.callerKeys;
  const bypass = config.environment === 'local' && keys.size === 0;
  if (bypass) logger.warn('INTERNAL AUTH BYPASSED: local environment without INTERNAL_CALLER_KEYS');
  return async (req, res, next) => {
    if (bypass) {
      req.caller = 'local-unauthenticated';
      return next();
    }
    try {
      const v = verifyRequest({
        method: req.method,
        path: req.originalUrl,
        rawBody: req.rawBody ?? '',
        headers: req.headers,
        keys,
        prefix: config.security.headerPrefix,
        windowSeconds: config.security.replayWindowSeconds,
        now: clock.now(),
      });
      if (!v.ok) {
        logger.warn({ reason: v.reason, path: req.originalUrl, correlation_id: req.correlationId }, 'internal auth rejected');
        throw Errors.unauthorized(`Request signature rejected (${v.reason})`);
      }
      try {
        await db('request_nonces').insert({
          key_id: v.keyId, nonce: v.nonce, expires_at: new Date(clock.now() + config.security.replayWindowSeconds * 2000),
        });
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') throw Errors.unauthorized('Replayed request (nonce reuse)');
        throw err;
      }
      req.caller = v.keyId;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export function errorHandler({ logger, schemaVersion }) {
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
    res.status(e.status).json({
      schema_version: schemaVersion,
      ok: false,
      error: { code: e.code, message: e.message, details: e.details ?? null, provider: e.provider ?? null },
      meta: { correlation_id: req.correlationId ?? null, request_id: req.requestId ?? null },
    });
  };
}
