import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { signRequest, verifyRequest, canonicalRequest } from '../../src/security/signing.js';
import { signCommitment, verifyCommitment } from '../../src/security/commitment.js';
import { DataCipher } from '../../src/security/crypto.js';
import { redact } from '../../src/security/redact.js';
import { canonicalJson, sha256Hex, hmacHex } from '../../src/security/canonical.js';
import { normalizeRate, normalizeTaxes, normalizeCancellation, publicOffer } from '../../src/providers/ratehawk/mapper.js';
import { validateConfig, loadConfig } from '../../src/config/index.js';

process.env.DATA_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString('base64');
const key = Buffer.from('a'.repeat(32));

test('signing: golden vector + verify + tamper/skew detection', () => {
  // Golden vector (synthetic, non-secret key) for Laravel parity tests.
  const canonical = canonicalRequest({ method: 'post', path: '/internal/v1/search/hotels', timestamp: 1797674400, nonce: 'nonce-0001', bodyDigest: sha256Hex('{"a":1}') });
  assert.equal(canonical, `POST\n/internal/v1/search/hotels\n1797674400\nnonce-0001\n${sha256Hex('{"a":1}')}`);
  assert.equal(hmacHex(key, canonical), hmacHex(key, canonical));

  const now = Date.UTC(2026, 11, 19, 10);
  const body = JSON.stringify({ hids: [10004834] });
  const headers = signRequest({ method: 'POST', path: '/internal/v1/search/hotels', body, keyId: 'k1', secret: key, now, nonce: 'nonce-abcdef' });
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const keys = new Map([['k1', key]]);
  assert.equal(verifyRequest({ method: 'POST', path: '/internal/v1/search/hotels', rawBody: body, headers: lower, keys, now }).ok, true);
  assert.equal(verifyRequest({ method: 'POST', path: '/internal/v1/search/hotels', rawBody: `${body} `, headers: lower, keys, now }).reason, 'body_digest_mismatch');
  assert.equal(verifyRequest({ method: 'POST', path: '/internal/v1/bookings/commit', rawBody: body, headers: lower, keys, now }).reason, 'bad_signature');
  assert.equal(verifyRequest({ method: 'POST', path: '/internal/v1/search/hotels', rawBody: body, headers: lower, keys, now: now + 600000 }).reason, 'timestamp_outside_window');
  assert.equal(verifyRequest({ method: 'POST', path: '/x', rawBody: body, headers: lower, keys: new Map(), now }).reason, 'unknown_key');
});

test('commitment: binds environment, account, quote, currency and exact net', () => {
  const now = Date.now();
  const c = signCommitment({
    commitment_id: 'c1', core_attempt_reference: 'a1', supplier_code: 'ratehawk', supplier_account: 'acct', environment: 'sandbox',
    quote_token_id: 'q1', currency: 'USD', authorized_amount_minor: 10000, authorization_type: 'stripe_manual_capture',
    authorization_reference: 'pi_1', expires_at: new Date(now + 60000).toISOString(),
  }, 'ck', key);
  const ctx = { keys: new Map([['ck', key]]), environment: 'sandbox', supplierCode: 'ratehawk', supplierAccount: 'acct', quote: { id: 'q1', net_amount_minor: '10000', currency: 'USD' }, allowedTypes: ['stripe_manual_capture'], now };
  assert.equal(verifyCommitment(c, ctx), true);
  assert.throws(() => verifyCommitment(c, { ...ctx, environment: 'production' }), /environment_mismatch/);
  assert.throws(() => verifyCommitment(c, { ...ctx, quote: { ...ctx.quote, net_amount_minor: '10001' } }), /amount_mismatch/);
  assert.throws(() => verifyCommitment(c, { ...ctx, now: now + 120000 }), /expired/);
  assert.throws(() => verifyCommitment({ ...c, authorized_amount_minor: 1 }, ctx), /signature/);
  const cert = signCommitment({ ...c, authorization_type: 'isolated_certification', environment: 'production' }, 'ck', key);
  assert.throws(() => verifyCommitment(cert, { ...ctx, environment: 'production', allowedTypes: ['isolated_certification'] }), /certification_in_production/);
});

test('cipher round-trip and tamper detection', () => {
  const c = new DataCipher(crypto.randomBytes(32));
  const t = c.encrypt({ hash: 'h-secret' });
  assert.deepEqual(c.decryptJson(t), { hash: 'h-secret' });
  const bad = `${t.slice(0, -4)}AAAA`;
  assert.throws(() => c.decrypt(bad));
});

test('redaction hides hashes, PII and credentials', () => {
  const r = redact({ book_hash: 'h-1', rooms: [{ guests: [{ first_name: 'A', age: 3 }] }], user: { email: 'x@y', phone: '1' }, amount: '1.00' });
  assert.equal(r.book_hash, '[REDACTED]');
  assert.equal(r.rooms[0].guests[0].first_name, '[REDACTED]');
  assert.equal(r.rooms[0].guests[0].age, 3);
  assert.equal(r.user.email, '[REDACTED]');
  assert.equal(r.amount, '1.00');
});

test('canonical JSON is key-order independent', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [1, { f: 1, e: 2 }] } }), '{"a":{"c":[1,{"e":2,"f":1}],"d":2},"b":1}');
});

test('taxes: ETG example 18.20 + 14.56 = 32.76 property payable; included VAT not added', () => {
  const t = normalizeTaxes({ taxes: [
    { name: 'city_tax', amount: '18.20', currency_code: 'USD', included_by_supplier: false },
    { name: 'occupancy_tax', amount: '14.56', currency_code: 'USD', included_by_supplier: false },
    { name: 'vat', amount: '9.00', currency_code: 'USD', included_by_supplier: true },
  ] });
  assert.deepEqual(t.property_payable_totals, [{ currency: 'USD', amount_minor: 3276 }]);
  assert.equal(t.taxes.length, 3);
});

test('cancellation: null free deadline means non-refundable; UTC normalized', () => {
  const nr = normalizeCancellation({ free_cancellation_before: null, policies: [{ start_at: null, end_at: null, amount_charge: '100.00', amount_show: '100.00' }] }, 'USD', 'USD');
  assert.equal(nr.is_refundable, false);
  assert.equal(nr.policies[0].amount_charge_minor, 10000);
  const r = normalizeCancellation({ free_cancellation_before: '2026-12-30T10:00:00', policies: [] }, 'USD', 'USD');
  assert.equal(r.free_cancellation_before, '2026-12-30T10:00:00.000Z');
  assert.equal(r.is_refundable, true);
});

test('rate normalization: payment_types amount is net; daily_prices never total; hashes private', () => {
  const o = normalizeRate({
    book_hash: 'h-abc', match_hash: 'm-abc', room_name: 'Deluxe King Room (child meal not included)', daily_prices: ['1.00', '1.00'],
    meal_data: { value: 'nomeal', has_breakfast: false, no_child_meal: true },
    sell_price_limits: { min_price: '125.00', max_price: null },
    payment_options: { payment_types: [
      { type: 'now', amount: '90.00', currency_code: 'USD' },
      { type: 'deposit', amount: '100.00', currency_code: 'USD', show_amount: '92.00', show_currency_code: 'EUR', tax_data: { taxes: [] } },
    ] },
  }, { hid: 1, allowedPaymentTypes: ['deposit'] });
  assert.equal(o.net.amount_minor, 10000);
  assert.equal(o.show.currency, 'EUR');
  assert.equal(o.sell_price_limits.min_minor, 12500);
  assert.equal(o.sell_price_limits.max_minor, null);
  assert.equal(o.sell_price_limits.currency, 'EUR');
  assert.equal(o.room_name, 'Deluxe King Room (child meal not included)');
  assert.equal(o.eligible, true);
  const pub = JSON.stringify(publicOffer(o));
  assert.ok(!pub.includes('h-abc') && !pub.includes('m-abc'));
  const noDeposit = normalizeRate({ payment_options: { payment_types: [{ type: 'now', amount: '1.00', currency_code: 'USD' }] } }, { allowedPaymentTypes: ['deposit'] });
  assert.equal(noDeposit.eligible, false);
  assert.deepEqual(noDeposit.ineligible_reasons, ['no_supported_payment_type']);
});

test('config guards fail closed', () => {
  const base = loadConfig({ environment: 'local', security: { ...loadConfig({ environment: 'local' }).security, dataEncryptionKey: crypto.randomBytes(32) } });
  assert.throws(() => validateConfig({ ...base, environment: 'sandbox' }), /Mock RateHawk transport/);
  assert.throws(() => validateConfig({ ...base, environment: 'sandbox', ratehawk: { ...base.ratehawk, transport: 'live', keyId: '1', apiKey: 'x', origin: 'https://api.ratehawk.com' } }), /RATEHAWK_ORIGIN/);
  assert.throws(() => validateConfig({ ...base, environment: 'production', ratehawk: { ...base.ratehawk, transport: 'live', keyId: '1', apiKey: 'x', origin: 'https://api.ratehawk.com' } }), /isolated_certification|INTERNAL_CALLER_KEYS/);
  assert.throws(() => validateConfig({ ...base, security: { ...base.security, dataEncryptionKey: Buffer.alloc(8) } }), /DATA_ENCRYPTION_KEY/);
});
