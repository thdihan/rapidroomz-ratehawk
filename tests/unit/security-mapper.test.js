import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalRequest, signCanonical, signAck, verifyAck, signedHeaders, assertTrustedOrigin, HEADERS } from '../../src/security/signing.js';
import { DataCipher } from '../../src/security/crypto.js';
import { redact } from '../../src/security/redact.js';
import { canonicalJson } from '../../src/security/canonical.js';
import { normalizeRate, normalizeTaxes, normalizeCancellation, publicOffer } from '../../src/providers/ratehawk/mapper.js';
import { validateConfig, loadConfig } from '../../src/config/index.js';

process.env.DATA_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString('base64');

const vectors = JSON.parse(readFileSync(new URL('../fixtures/laravel-hmac-vectors.json', import.meta.url), 'utf8'));

test('signing: byte-for-byte parity with Laravel HmacSignatureService (PHP golden vectors)', () => {
  for (const v of vectors.requests) {
    const canonical = canonicalRequest({
      method: v.m, path: v.p, queryString: v.q, rawBody: v.b, timestamp: v.ts, nonce: v.nonce, keyId: v.key,
      sender: v.s, recipient: v.r, environment: v.e, contractVersion: 'v1',
    });
    assert.equal(canonical, v.canon, `${v.m} ${v.p}`);
    assert.equal(signCanonical(vectors.secret, canonical), v.sig);
  }
});

test('signing: ack parity with Laravel (response ack signature)', () => {
  for (const v of vectors.acks) {
    const args = { timestamp: v.ts, nonce: v.nonce, statusCode: v.status, responseBody: v.body, sender: v.sender, recipient: v.recipient };
    assert.equal(signAck(vectors.secret, args), v.ack);
    assert.equal(verifyAck(vectors.secret, v.ack, args), true);
    assert.equal(verifyAck(vectors.secret, v.ack, { ...args, statusCode: v.status + 1 }), false);
  }
});

test('signing: Core idempotency-key canonical line (CoreInternalHmacService)', () => {
  const v = vectors.core_idempotency;
  const canonical = canonicalRequest({
    method: 'POST', path: '/internal/v1/bookings/commit', queryString: '', rawBody: '{}', timestamp: v.ts, nonce: v.nonce,
    keyId: 'core_to_ratehawk_v1', sender: 'core', recipient: 'ratehawk', environment: 'sandbox', contractVersion: 'v1', idempotencyKey: v.idem,
  });
  assert.equal(canonical, v.canon);
  assert.equal(signCanonical(vectors.secret, canonical), v.sig);
});

test('signing: signedHeaders produce a request that verifies against its own canonical form', () => {
  const headers = signedHeaders({
    method: 'POST', path: '/internal/v1/search/hotels', rawBody: '{"a":1}', keyId: 'k1', secret: 's', sender: 'core',
    recipient: 'ratehawk', environment: 'sandbox', now: Date.UTC(2026, 11, 19), nonce: 'c'.repeat(32),
  });
  assert.equal(headers[HEADERS.timestamp], String(Math.floor(Date.UTC(2026, 11, 19) / 1000)));
  const expected = signCanonical('s', canonicalRequest({
    method: 'POST', path: '/internal/v1/search/hotels', queryString: '', rawBody: '{"a":1}', timestamp: headers[HEADERS.timestamp],
    nonce: 'c'.repeat(32), keyId: 'k1', sender: 'core', recipient: 'ratehawk', environment: 'sandbox', contractVersion: 'v1',
  }));
  assert.equal(headers[HEADERS.signature], expected);
  assert.throws(() => assertTrustedOrigin('http://evil.test/x', ['http://127.0.0.1:8000']), /UNTRUSTED_INTERNAL_DESTINATION/);
  assertTrustedOrigin('http://127.0.0.1:8000/internal/v1/events/supplier', ['http://127.0.0.1:8000']);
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
  assert.throws(() => validateConfig({ ...base, environment: 'production', ratehawk: { ...base.ratehawk, transport: 'live', keyId: '1', apiKey: 'x', origin: 'https://api.ratehawk.com' } }), /isolated_certification|INTERNAL_API_CORE_SECRET/);
  assert.throws(() => validateConfig({ ...base, security: { ...base.security, dataEncryptionKey: Buffer.alloc(8) } }), /DATA_ENCRYPTION_KEY/);
});
