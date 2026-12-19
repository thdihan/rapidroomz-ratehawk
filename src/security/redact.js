// Redaction for logs/evidence summaries: never log Authorization, card data, guest identity,
// provider booking hashes or supplier net in public traces.
const SENSITIVE_KEYS = new Set([
  'authorization', 'password', 'api_key', 'apikey', 'key', 'secret', 'token',
  'book_hash', 'hash', 'search_hash', 'match_hash', 'availability_hash',
  'first_name', 'last_name', 'first_name_original', 'last_name_original', 'email', 'phone', 'comment',
  'card', 'card_number', 'cvc', 'pay_uuid', 'init_uuid', 'user_ip', 'real_ip',
  'url', // presigned dump URLs
  'signature',
]);

export function redact(value, depth = 0) {
  if (depth > 12) return '[depth]';
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? (v === null || v === undefined ? v : '[REDACTED]') : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'bigint') return value.toString();
  return value;
}

export function maskEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) return null;
  const [u, d] = email.split('@');
  return `${u.slice(0, 1)}***@${d}`;
}
