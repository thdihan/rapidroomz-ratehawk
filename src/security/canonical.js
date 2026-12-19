import crypto from 'node:crypto';

/** Deterministic JSON: object keys sorted recursively, undefined dropped, BigInt as string. */
export function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(v) {
  if (v === undefined) return undefined;
  if (typeof v === 'bigint') return v.toString();
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : sortValue(x)));
  const out = {};
  for (const key of Object.keys(v).sort()) {
    const sv = sortValue(v[key]);
    if (sv !== undefined) out[key] = sv;
  }
  return out;
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function hmacHex(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest('hex');
}

/** Constant-time compare of two hex/strings. */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}
