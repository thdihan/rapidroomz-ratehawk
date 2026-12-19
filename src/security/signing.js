// Internal HMAC contract shared with Laravel Core (ePorichoy/rapidroomz-ecosystem).
//
// Byte-for-byte port of:
//   Core:        app/Services/Suppliers/Internal/CoreInternalHmacService.php
//   Standalone:  supplier-engine/ratehawk/app/Services/InternalApi/HmacSignatureService.php
// Golden vectors produced by the PHP implementation live in tests/fixtures/laravel-hmac-vectors.json.
//
// Canonical request (lines joined with "\n"):
//   UPPER(method), "/" + ltrim(path, "/"), query_string, sha256_hex(raw_body), timestamp, nonce,
//   key_id, lower(trim(sender)), lower(trim(recipient)), lower(trim(environment)), lower(trim(contract_version))
//   [+ "idempotency-key:<key>" — Core variant only, when an idempotency key is supplied]
// Signature  = hex(HMAC-SHA256(raw secret string, canonical))
// Ack        = hex(HMAC-SHA256(secret, "ack|ts|nonce|status|sha256_hex(response_body)|lower(sender)|lower(recipient)"))
//   where sender = the responder and recipient = the original caller.
import crypto from 'node:crypto';
import { hmacHex, sha256Hex, safeEqual } from './canonical.js';

export const HEADERS = {
  keyId: 'X-Internal-Key-Id',
  timestamp: 'X-Internal-Timestamp',
  nonce: 'X-Internal-Nonce',
  sender: 'X-Internal-Sender',
  recipient: 'X-Internal-Recipient',
  environment: 'X-Internal-Environment',
  contractVersion: 'X-Internal-Contract-Version',
  signature: 'X-Internal-Signature',
  ack: 'X-Internal-Ack-Signature',
  ackCorrelation: 'X-Internal-Correlation-Id',
  correlation: 'X-Correlation-ID',
};

/** Headers that must appear at most once (Laravel rejects duplicates with AMBIGUOUS_SECURITY_HEADERS). */
export const SECURITY_HEADERS = [
  HEADERS.keyId, HEADERS.timestamp, HEADERS.nonce, HEADERS.sender, HEADERS.recipient,
  HEADERS.environment, HEADERS.contractVersion, HEADERS.signature,
].map((h) => h.toLowerCase());

const norm = (v) => String(v ?? '').trim().toLowerCase();

/** PHP: '/' . ltrim(parse_url($path, PHP_URL_PATH) ?: $path, '/') */
export function canonicalPath(path) {
  const p = String(path ?? '');
  const q = p.indexOf('?');
  const pathOnly = (q >= 0 ? p.slice(0, q) : p) || p;
  return `/${pathOnly.replace(/^\/+/, '')}`;
}

export function canonicalRequest({
  method, path, queryString = '', rawBody = '', timestamp, nonce, keyId, sender, recipient, environment,
  contractVersion = 'v1', idempotencyKey = null,
}) {
  const lines = [
    String(method).toUpperCase(),
    canonicalPath(path),
    queryString ?? '',
    sha256Hex(rawBody ?? ''),
    String(timestamp),
    String(nonce),
    String(keyId),
    norm(sender),
    norm(recipient),
    norm(environment),
    norm(contractVersion),
  ];
  if (idempotencyKey !== null && idempotencyKey !== undefined && String(idempotencyKey).trim() !== '') {
    lines.push(`idempotency-key:${String(idempotencyKey).trim()}`);
  }
  return lines.join('\n');
}

export function signCanonical(secret, canonical) {
  if (!secret) throw new Error('INTERNAL_HMAC_SECRET_MISSING: Signing secret must be configured.');
  return hmacHex(secret, canonical);
}

export function canonicalAck({ timestamp, nonce, statusCode, responseBody = '', sender, recipient }) {
  return ['ack', String(timestamp), String(nonce), String(statusCode), sha256Hex(responseBody ?? ''), norm(sender), norm(recipient)].join('|');
}

export function signAck(secret, args) {
  return hmacHex(secret, canonicalAck(args));
}

export function verifyAck(secret, provided, args) {
  if (!secret || !provided) return false;
  return safeEqual(signAck(secret, args), String(provided).trim().toLowerCase());
}

/**
 * Build the full signed header set for an outbound request (gateway -> Core events, test clients).
 * `rawBody` must be the exact string that is sent.
 */
export function signedHeaders({
  method, path, rawBody = '', keyId, secret, sender, recipient, environment, contractVersion = 'v1',
  correlationId = '', now = Date.now(), nonce,
}) {
  const timestamp = String(Math.floor(now / 1000));
  const n = nonce ?? crypto.randomBytes(16).toString('hex');
  const signature = signCanonical(secret, canonicalRequest({
    method, path, queryString: '', rawBody, timestamp, nonce: n, keyId, sender, recipient, environment, contractVersion,
  }));
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    [HEADERS.keyId]: keyId,
    [HEADERS.timestamp]: timestamp,
    [HEADERS.nonce]: n,
    [HEADERS.sender]: sender,
    [HEADERS.recipient]: recipient,
    [HEADERS.environment]: environment,
    [HEADERS.contractVersion]: contractVersion,
    [HEADERS.signature]: signature,
    [HEADERS.correlation]: correlationId ?? '',
  };
}

/**
 * Port of HmacSignatureService::assertTrustedOrigin. Throws when the URL's origin is not allowlisted.
 */
export function assertTrustedOrigin(url, allowedOrigins = []) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('UNTRUSTED_INTERNAL_DESTINATION: Invalid URL.');
  }
  const scheme = u.protocol.replace(/:$/, '').toLowerCase();
  if (!['https', 'http'].includes(scheme)) throw new Error('UNTRUSTED_INTERNAL_DESTINATION: Unsupported scheme.');
  const origin = `${scheme}://${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ''}`;
  for (const allowed of allowedOrigins) {
    const a = String(allowed ?? '').trim().toLowerCase().replace(/\/+$/, '');
    if (a !== '' && (origin === a || origin.startsWith(`${a}:`))) return;
  }
  throw new Error(`UNTRUSTED_INTERNAL_DESTINATION: Origin [${origin}] is not in configured allowlist.`);
}
