// End-to-end gateway flows against the MOCK RateHawk simulator (local fault coverage only —
// this is NOT sandbox certification evidence).
import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dbAvailable, SEARCH, guestsFor } from '../helpers.js';

const hasDb = await dbAvailable();
const ROOM1 = [{ adults: 2, children_ages: [] }];
const ASYM = [{ adults: 2, children_ages: [3] }, { adults: 2, children_ages: [1, 5, 17] }];

describe('booking lifecycle (mock provider)', { skip: !hasDb && 'MySQL test database unavailable' }, () => {
  let h;
  beforeEach(async () => {
    if (h) await h.close();
    h = await setup();
  });
  after(async () => { if (h) await h.close(); });

  async function hpAndPrebook(rooms = ROOM1, hid = 10004834, pick = 0) {
    const hp = await h.call('POST', '/internal/v1/hotels/availability', { ...SEARCH, hid, rooms, core_correlation_id: 'corr-1' });
    assert.equal(hp.status, 200, JSON.stringify(hp.body));
    const offer = hp.body.data.offers[pick];
    const pb = await h.call('POST', '/internal/v1/offers/prebook', { quote_token_id: offer.quote_token_id, price_increase_percent: 0, core_correlation_id: 'corr-1' });
    return { hp, offer, pb };
  }

  test('RH02: one HP + one prebook, unchanged price, confirm, order info, cancel', async () => {
    const { hp, pb } = await hpAndPrebook();
    assert.equal(h.mock.count('search/hp'), 1);
    assert.equal(hp.body.data.hotel, null); // catalogue not synced yet: no invented hotel content
    assert.equal(pb.status, 200, JSON.stringify(pb.body));
    assert.equal(pb.body.data.result, 'prebook_ok');
    assert.equal(pb.body.data.consent_required, false);
    assert.equal(h.mock.count('hotel/prebook'), 1);
    const quote = pb.body.data.quote;
    assert.ok(!JSON.stringify(pb.body).includes('book_hash'));

    // Duplicate prebook submit replays the stored result: no second provider call.
    const again = await h.call('POST', '/internal/v1/offers/prebook', { quote_token_id: hp.body.data.offers[0].quote_token_id, price_increase_percent: 0 });
    assert.equal(again.body.data.replayed, true);
    assert.equal(h.mock.count('hotel/prebook'), 1);

    const commitBody = {
      idempotency_key: 'idem-rh02-0001', core_correlation_id: 'corr-1', quote_token_id: quote.quote_token_id,
      guest_details: guestsFor(ROOM1), user_ip: '203.0.113.10', commitment_authorization: h.commitment(quote),
    };
    const cm = await h.call('POST', '/internal/v1/bookings/commit', commitBody);
    assert.equal(cm.status, 202, JSON.stringify(cm.body));
    assert.equal(cm.body.data.attempt.state, 'COMMIT_ACCEPTED');
    const ref = cm.body.data.attempt.attempt_reference;

    // Duplicate commit: same attempt, no second booking.
    const dup = await h.call('POST', '/internal/v1/bookings/commit', commitBody);
    assert.equal(dup.body.data.attempt.attempt_reference, ref);
    assert.equal(dup.body.data.replayed, true);

    await h.settle();
    const st = await h.call('POST', '/internal/v1/bookings/status', { attempt_reference: ref });
    const a = st.body.data.attempt;
    assert.equal(a.state, 'CONFIRMED');
    assert.equal(a.liability_verification_status, 'verified');
    assert.equal(a.net_amount_minor, 10000);
    assert.equal(h.mock.count('hotel/order/booking/form'), 1);
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
    assert.ok(h.mock.count('hotel/order/info') >= 1);
    const finish = h.mock.calls.find((c) => c.endpoint === 'hotel/order/booking/finish').body;
    assert.equal(finish.user.email, 'booking@rapidroomz.com');
    assert.equal(finish.payment_type.type, 'deposit');
    assert.equal(finish.payment_type.amount, '100.00');

    const cancel = await h.call('POST', '/internal/v1/bookings/cancel', { attempt_reference: ref, reason: 'certification test' });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    assert.equal(cancel.body.data.attempt.state, 'CANCELLED');

    const events = await h.db('outbox_events').where({ attempt_id: (await h.db('booking_attempts').where({ attempt_reference: ref }).first()).id }).orderBy('event_version');
    const versions = events.map((e) => e.event_version);
    assert.deepEqual(versions, [...versions].sort((x, y) => x - y));
    assert.ok(events.some((e) => e.event_type === 'supplier.booking.confirmed'));
    assert.ok(events.some((e) => e.event_type === 'supplier.booking.cancelled'));
  });

  test('RH03: asymmetric two-room occupancy preserved through HP, prebook and finish', async () => {
    const { pb } = await hpAndPrebook(ASYM);
    const hpBody = h.mock.calls.find((c) => c.endpoint === 'search/hp').body;
    assert.deepEqual(hpBody.guests, [{ adults: 2, children: [3] }, { adults: 2, children: [1, 5, 17] }]);
    assert.equal(hpBody.residency, 'gb');
    const quote = pb.body.data.quote;
    assert.deepEqual(quote.occupancy, ASYM);
    // Taxes: property-payable once per instance (USD 36.40 + 29.12 for two rooms), included VAT not added.
    assert.deepEqual(quote.taxes.property_payable_totals, [{ currency: 'USD', amount_minor: 6552 }]);

    const cm = await h.call('POST', '/internal/v1/bookings/commit', {
      idempotency_key: 'idem-rh03-0001', core_correlation_id: 'corr-3', quote_token_id: quote.quote_token_id,
      guest_details: guestsFor(ASYM), user_ip: '203.0.113.10', commitment_authorization: h.commitment(quote),
    });
    assert.equal(cm.status, 202, JSON.stringify(cm.body));
    await h.settle();
    const finish = h.mock.calls.find((c) => c.endpoint === 'hotel/order/booking/finish').body;
    assert.equal(finish.rooms.length, 2);
    assert.deepEqual(finish.rooms[1].guests.filter((g) => g.is_child).map((g) => g.age), [1, 5, 17]);
  });

  test('RH08: unknown_success polls to confirmed with exactly one finish', async () => {
    const { pb } = await hpAndPrebook();
    const quote = pb.body.data.quote;
    const cm = await h.call('POST', '/internal/v1/bookings/commit', {
      idempotency_key: 'idem-rh08-0001', core_correlation_id: 'corr-8', quote_token_id: quote.quote_token_id,
      guest_details: guestsFor(ROOM1), user_ip: '203.0.113.10', commitment_authorization: h.commitment(quote),
      certification_context: { partner_order_id_suffix: 'unknown_success' },
    });
    await h.settle();
    const st = await h.call('POST', '/internal/v1/bookings/status', { attempt_reference: cm.body.data.attempt.attempt_reference });
    assert.equal(st.body.data.attempt.state, 'CONFIRMED');
    assert.ok(st.body.data.attempt.partner_order_id.endsWith('unknown_success'));
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
    assert.ok(h.mock.count('hotel/order/booking/finish/status') >= 3);
  });

  for (const [suffix, code] of [['unknown_soldout', 'soldout'], ['unknown_book_limit', 'book_limit']]) {
    test(`RH09/10: ${suffix} ends REJECTED with ${code}`, async () => {
      const { pb } = await hpAndPrebook();
      const quote = pb.body.data.quote;
      const cm = await h.call('POST', '/internal/v1/bookings/commit', {
        idempotency_key: `idem-${suffix}`, core_correlation_id: 'corr-9', quote_token_id: quote.quote_token_id,
        guest_details: guestsFor(ROOM1), user_ip: '203.0.113.10', commitment_authorization: h.commitment(quote),
        certification_context: { partner_order_id_suffix: suffix },
      });
      await h.settle();
      const st = await h.call('POST', '/internal/v1/bookings/status', { attempt_reference: cm.body.data.attempt.attempt_reference });
      assert.equal(st.body.data.attempt.state, 'REJECTED');
      assert.equal(st.body.data.attempt.last_error_code, code);
      assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
    });
  }

  test('RH07: 8819557 +10% prebook increase is not accepted at tolerance 0', async () => {
    const { pb } = await hpAndPrebook(ROOM1, 8819557);
    assert.equal(pb.body.data.result, 'unavailable');
    assert.equal(pb.body.data.quote, undefined);
    const tooHigh = await h.call('POST', '/internal/v1/offers/prebook', { quote_token_id: '00000000-0000-4000-8000-000000000000', price_increase_percent: 10 });
    assert.equal(tooHigh.status, 422);
  });

  test('B08: form timeouts retry with fresh partner_order_id, one logical attempt', async () => {
    const { pb } = await hpAndPrebook();
    const quote = pb.body.data.quote;
    h.mock.inject('hotel/order/booking/form', { transportError: 'timeout', httpStatus: 0, status: null });
    h.mock.inject('hotel/order/booking/form', { error: 'unknown' });
    const cm = await h.call('POST', '/internal/v1/bookings/commit', {
      idempotency_key: 'idem-b08-0001', core_correlation_id: 'corr-b08', quote_token_id: quote.quote_token_id,
      guest_details: guestsFor(ROOM1), user_ip: '203.0.113.10', commitment_authorization: h.commitment(quote),
    });
    await h.settle();
    const st = await h.call('POST', '/internal/v1/bookings/status', { attempt_reference: cm.body.data.attempt.attempt_reference });
    assert.equal(st.body.data.attempt.state, 'CONFIRMED');
    const aliases = st.body.data.form_aliases;
    assert.equal(aliases.length, 3);
    assert.equal(new Set(aliases.map((x) => x.partner_order_id)).size, 3);
    assert.deepEqual(aliases.map((x) => x.form_state), ['retired', 'retired', 'chosen']);
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
  });

  test('B10/RH11: status unknown until cutoff -> RECONCILIATION_REQUIRED, never a second finish', async () => {
    const { pb } = await hpAndPrebook();
    const quote = pb.body.data.quote;
    for (let i = 0; i < 400; i += 1) h.mock.inject('hotel/order/booking/finish/status', { error: 'unknown' });
    const cm = await h.call('POST', '/internal/v1/bookings/commit', {
      idempotency_key: 'idem-b10-0001', core_correlation_id: 'corr-b10', quote_token_id: quote.quote_token_id,
      guest_details: guestsFor(ROOM1), user_ip: '203.0.113.10', commitment_authorization: h.commitment(quote),
    });
    const ref = cm.body.data.attempt.attempt_reference;
    for (let i = 0; i < 120; i += 1) {
      await h.c.runner.drain();
      const a = await h.db('booking_attempts').where({ attempt_reference: ref }).first();
      if (a.state === 'RECONCILIATION_REQUIRED') break;
      h.clock.advance(5000);
    }
    const st = await h.call('POST', '/internal/v1/bookings/status', { attempt_reference: ref });
    assert.equal(st.body.data.attempt.state, 'RECONCILIATION_REQUIRED');
    assert.equal(st.body.data.attempt.public_status, 'pending_reconciliation');
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
  });

  test('I03: same idempotency key with a different body is a conflict', async () => {
    const { pb } = await hpAndPrebook();
    const quote = pb.body.data.quote;
    const body = {
      idempotency_key: 'idem-i03-0001', core_correlation_id: 'corr-i03', quote_token_id: quote.quote_token_id,
      guest_details: guestsFor(ROOM1), user_ip: '203.0.113.10', commitment_authorization: h.commitment(quote),
    };
    assert.equal((await h.call('POST', '/internal/v1/bookings/commit', body)).status, 202);
    const changed = await h.call('POST', '/internal/v1/bookings/commit', { ...body, core_correlation_id: 'other' });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error.code, 'IDEMPOTENCY_CONFLICT');
  });

  test('commitment amount/account mismatches are denied before any provider booking call', async () => {
    const { pb } = await hpAndPrebook();
    const quote = pb.body.data.quote;
    const base = {
      idempotency_key: 'idem-cmt-0001', core_correlation_id: 'corr-c', quote_token_id: quote.quote_token_id,
      guest_details: guestsFor(ROOM1), user_ip: '203.0.113.10',
    };
    const wrongAmount = await h.call('POST', '/internal/v1/bookings/commit', { ...base, commitment_authorization: h.commitment(quote, { authorized_amount_minor: 11765 }) });
    assert.equal(wrongAmount.status, 403);
    assert.equal(wrongAmount.body.error.details.reason, 'amount_mismatch');
    const wrongEnv = await h.call('POST', '/internal/v1/bookings/commit', { ...base, idempotency_key: 'idem-cmt-0002', commitment_authorization: h.commitment(quote, { environment: 'production' }) });
    assert.equal(wrongEnv.status, 403);
    const tampered = h.commitment(quote);
    tampered.authorization_reference = 'pi_other';
    const bad = await h.call('POST', '/internal/v1/bookings/commit', { ...base, idempotency_key: 'idem-cmt-0003', commitment_authorization: tampered });
    assert.equal(bad.status, 403);
    assert.equal(h.mock.count('hotel/order/booking/form'), 0);
  });

  test('guest composition must match quoted occupancy', async () => {
    const { pb } = await hpAndPrebook(ASYM);
    const quote = pb.body.data.quote;
    const res = await h.call('POST', '/internal/v1/bookings/commit', {
      idempotency_key: 'idem-guest-001', core_correlation_id: 'corr-g', quote_token_id: quote.quote_token_id,
      guest_details: guestsFor([{ adults: 2, children_ages: [3] }, { adults: 2, children_ages: [1, 5] }]),
      user_ip: '203.0.113.10', commitment_authorization: h.commitment(quote),
    });
    assert.equal(res.status, 422);
  });

  test('S06/S07: invalid residency / ages / rooms rejected before supplier call', async () => {
    const bad = [
      { ...SEARCH, residency: '', hid: 10004834, rooms: ROOM1 },
      { ...SEARCH, residency: 'XX', hid: 10004834, rooms: ROOM1 },
      { ...SEARCH, hid: 10004834, rooms: [{ adults: 2, children_ages: [18] }] },
      { ...SEARCH, hid: 10004834, rooms: [{ adults: 0, children_ages: [] }] },
      { ...SEARCH, checkout_date: '2026-12-31', hid: 10004834, rooms: ROOM1 },
    ];
    for (const b of bad) {
      const r = await h.call('POST', '/internal/v1/hotels/availability', b);
      assert.equal(r.status, 422, JSON.stringify(b));
    }
    for (const residency of ['UZ', 'mc']) {
      const r = await h.call('POST', '/internal/v1/hotels/availability', { ...SEARCH, residency, hid: 10004834, rooms: ROOM1 });
      assert.equal(r.status, 200);
    }
    assert.equal(h.mock.count('search/hp'), 2);
    assert.deepEqual(h.mock.calls.filter((c) => c.endpoint === 'search/hp').map((c) => c.body.residency), ['uz', 'mc']);
  });

  test('I10: unsigned, tampered and replayed requests are rejected', async () => {
    const request = (await import('supertest')).default;
    const unsigned = await request(h.app).post('/internal/v1/search/hotels').send({});
    assert.equal(unsigned.status, 401);
    const { signRequest } = await import('../../src/security/signing.js');
    const { CALLER } = await import('../helpers.js');
    const raw = JSON.stringify({ ...SEARCH, hids: [10004834], rooms: ROOM1 });
    const headers = signRequest({ method: 'POST', path: '/internal/v1/search/hotels', body: raw, keyId: CALLER.id, secret: CALLER.secret, now: h.clock.now() });
    const first = await request(h.app).post('/internal/v1/search/hotels').set(headers).set('Content-Type', 'application/json').send(raw);
    assert.equal(first.status, 200);
    const replay = await request(h.app).post('/internal/v1/search/hotels').set(headers).set('Content-Type', 'application/json').send(raw);
    assert.equal(replay.status, 401);
    const tampered = await request(h.app).post('/internal/v1/search/hotels').set({ ...headers, 'X-RR-Nonce': 'another-nonce-123' })
      .set('Content-Type', 'application/json').send(raw.replace('GB', 'US'));
    assert.equal(tampered.status, 401);
  });

  test('S17: SERP/HP/prebook responses never leak provider hashes', async () => {
    const serp = await h.call('POST', '/internal/v1/search/hotels', { ...SEARCH, hids: [10004834, 8819557], rooms: ROOM1 });
    assert.equal(serp.status, 200);
    assert.equal(serp.body.data.hotels.length, 2);
    assert.equal(serp.body.data.hotels[0].counts.provider_rates, serp.body.data.hotels[0].counts.eligible);
    const { hp, pb } = await hpAndPrebook();
    for (const body of [serp.body, hp.body, pb.body]) {
      const s = JSON.stringify(body);
      for (const needle of ['book_hash', 'match_hash', 'h-ey', 'p-ey', 'm-10004834']) assert.ok(!s.includes(needle), needle);
    }
  });
});
