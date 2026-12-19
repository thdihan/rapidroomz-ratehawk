// Signed commitment authorization issued by Core after it holds a local booking and a
// customer payment authorization (handover §06 "Signed commitment fields").
// The gateway verifies it before ANY non-idempotent provider booking call.
import { canonicalJson, hmacHex, safeEqual } from './canonical.js';
import { Errors } from '../domain/errors.js';

export const COMMITMENT_FIELDS = [
  'commitment_id', 'core_attempt_reference', 'supplier_code', 'supplier_account', 'environment',
  'quote_token_id', 'currency', 'authorized_amount_minor', 'authorization_type', 'authorization_reference',
  'expires_at',
];

export function commitmentPayload(c) {
  const p = {};
  for (const f of COMMITMENT_FIELDS) p[f] = c[f] === undefined ? null : c[f];
  p.authorized_amount_minor = p.authorized_amount_minor === null ? null : String(p.authorized_amount_minor);
  return canonicalJson(p);
}

export function signCommitment(c, keyId, secret) {
  return { ...c, key_id: keyId, signature: hmacHex(secret, commitmentPayload(c)) };
}

/**
 * Verify commitment against the binding context. Throws GatewayError on any mismatch.
 * ctx: { keys, environment, supplierCode, supplierAccount, quote: {id, net_amount_minor, currency}, allowedTypes, now }
 */
export function verifyCommitment(c, ctx) {
  if (!c || typeof c !== 'object') throw Errors.forbidden('commitment_authorization is required');
  const secret = ctx.keys.get(c.key_id);
  if (!secret) throw Errors.forbidden('commitment key is unknown', { reason: 'unknown_commitment_key' });
  if (!safeEqual(hmacHex(secret, commitmentPayload(c)), String(c.signature ?? ''))) {
    throw Errors.forbidden('commitment signature is invalid', { reason: 'bad_commitment_signature' });
  }
  const fail = (reason) => { throw Errors.forbidden(`commitment rejected: ${reason}`, { reason }); };
  if (c.environment !== ctx.environment) fail('environment_mismatch');
  if (c.supplier_code !== ctx.supplierCode) fail('supplier_mismatch');
  if (c.supplier_account !== ctx.supplierAccount) fail('account_mismatch');
  if (c.quote_token_id !== ctx.quote.id) fail('quote_mismatch');
  if (String(c.currency).toUpperCase() !== String(ctx.quote.currency).toUpperCase()) fail('currency_mismatch');
  if (String(c.authorized_amount_minor) !== String(ctx.quote.net_amount_minor)) fail('amount_mismatch');
  if (!ctx.allowedTypes.includes(c.authorization_type)) fail('authorization_type_not_allowed');
  if (c.authorization_type === 'isolated_certification' && ctx.environment === 'production') fail('certification_in_production');
  if (!c.authorization_reference) fail('authorization_reference_missing');
  const exp = Date.parse(c.expires_at);
  if (!Number.isFinite(exp) || exp <= (ctx.now ?? Date.now())) fail('expired');
  return true;
}
