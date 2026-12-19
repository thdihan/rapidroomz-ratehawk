// Internal request signing (Core <-> gateway).
//
// Canonical string (one field per line):
//   METHOD \n PATH_WITH_QUERY \n TIMESTAMP \n NONCE \n SHA256_HEX(BODY)
// Signature = hex(HMAC-SHA256(secret, canonical)).
//
// Headers (prefix configurable, default "X-RR"):
//   X-RR-Key-Id, X-RR-Timestamp (unix seconds), X-RR-Nonce, X-RR-Content-SHA256, X-RR-Signature
//
// IMPORTANT: the existing Laravel StandaloneRateHawkApiAdapter has its own signing scheme.
// Before cut-over, capture its golden vectors and adapt ONLY this module so the bytes match
// (handover §02 "Internal transport" — preserve existing scheme byte-for-byte until parity is proven).
import crypto from 'node:crypto';
import { hmacHex, sha256Hex, safeEqual } from './canonical.js';

export function headerNames(prefix = 'X-RR') {
  return {
    keyId: `${prefix}-Key-Id`,
    timestamp: `${prefix}-Timestamp`,
    nonce: `${prefix}-Nonce`,
    digest: `${prefix}-Content-SHA256`,
    signature: `${prefix}-Signature`,
    correlation: `${prefix}-Correlation-Id`,
  };
}

export function canonicalRequest({ method, path, timestamp, nonce, bodyDigest }) {
  return [method.toUpperCase(), path, String(timestamp), nonce, bodyDigest].join('\n');
}

/** Produce signing headers for an outbound request. `body` is the exact raw string sent. */
export function signRequest({ method, path, body = '', keyId, secret, prefix = 'X-RR', now = Date.now(), nonce }) {
  const h = headerNames(prefix);
  const timestamp = Math.floor(now / 1000);
  const n = nonce ?? crypto.randomUUID();
  const bodyDigest = sha256Hex(body);
  const signature = hmacHex(secret, canonicalRequest({ method, path, timestamp, nonce: n, bodyDigest }));
  return {
    [h.keyId]: keyId,
    [h.timestamp]: String(timestamp),
    [h.nonce]: n,
    [h.digest]: bodyDigest,
    [h.signature]: signature,
  };
}

/**
 * Verify an inbound request. Returns { ok, keyId, reason, nonce, timestamp }.
 * Replay protection (nonce uniqueness) is enforced by the caller with a durable store.
 */
export function verifyRequest({ method, path, rawBody = '', headers, keys, prefix = 'X-RR', windowSeconds = 300, now = Date.now() }) {
  const h = headerNames(prefix);
  const get = (name) => headers[name.toLowerCase()];
  const keyId = get(h.keyId);
  const ts = get(h.timestamp);
  const nonce = get(h.nonce);
  const digest = get(h.digest);
  const signature = get(h.signature);
  if (!keyId || !ts || !nonce || !digest || !signature) return { ok: false, reason: 'missing_signature_headers' };
  const secret = keys.get(keyId);
  if (!secret) return { ok: false, reason: 'unknown_key' };
  if (!/^\d+$/.test(ts)) return { ok: false, reason: 'invalid_timestamp' };
  const skew = Math.abs(Math.floor(now / 1000) - Number(ts));
  if (skew > windowSeconds) return { ok: false, reason: 'timestamp_outside_window' };
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(nonce)) return { ok: false, reason: 'invalid_nonce' };
  const actualDigest = sha256Hex(rawBody);
  if (!safeEqual(actualDigest, digest)) return { ok: false, reason: 'body_digest_mismatch' };
  const expected = hmacHex(secret, canonicalRequest({ method, path, timestamp: ts, nonce, bodyDigest: actualDigest }));
  if (!safeEqual(expected, signature)) return { ok: false, reason: 'bad_signature' };
  return { ok: true, keyId, nonce, timestamp: Number(ts) };
}
