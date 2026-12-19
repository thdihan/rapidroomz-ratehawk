// End-to-end gateway flows over the Laravel internal contract, against the MOCK RateHawk simulator
// (local fault coverage only — this is NOT sandbox certification evidence).
// Request/response shapes are the ones Core's StandaloneRateHawkApiAdapter sends and reads.
import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dbAvailable, SEARCH, guestsFor, CORE_KEY, CONTRACT_ENV } from '../helpers.js';

const hasDb = await dbAvailable();
const ROOM1 = [{ adults: 2, children_ages: [] }];
const ASYM = [{ adults: 2, children_ages: [3] }, { adults: 2, children_ages: [1, 5, 17] }];
const HP = '/internal/v1/hotels/availability';
const PREBOOK = '/internal/v1/offers/prebook';
const COMMIT = '/internal/v1/bookings/commit';
const STATUS = '/internal/v1/bookings/status';

describe('booking lifecycle over the Laravel contract (mock provider)', { skip: !hasDb && 'MySQL test database unavailable' }, () => {
  let h;
  beforeEach(async () => {
    if (h) await h.close();
    h = await setup();
  });
  after(async () => { if (h) await h.close(); });

  // Same payload as StandaloneRateHawkApiAdapter::getLiveAvailability.
  const hpPayload = (rooms = ROOM1, hid = 10004834) => ({
    checkin_date: SEARCH.checkin_date, checkout_date: SEARCH.checkout_date, residency: 'gb', rooms, hid,
  });

  async function hpAndPrebook(rooms = ROOM1, hid = 10004834, pick = 0) {
    const hp = await h.call('POST', HP, hpPayload(rooms, hid));
    assert.equal(hp.status, 200, hp.text);
    const offer = hp.body.offers[pick];
    const pb = await h.call('POST', PREBOOK, { quote_token_id: offer.quote_token_id, price_increase_percent: 0, core_correlation_id: 'ATT-PB1' });
    return { hp, offer, pb };
  }

  const commitBody = (offer, key, extra = {}) => ({
    idempotency_key: key,
    core_correlation_id: extra.core_correlation_id ?? 'ATT-CORE1',
    quote_token_id: offer.quote_token_id,
    guest_details: extra.guest_details ?? guestsFor(ROOM1),
    commitment_authorization: extra.commitment_authorization ?? h.commitment(offer),
    ...(extra.certification_context ? { certification_context: extra.certification_context } : {}),
  });

  test('RH02: HP + prebook + synchronous commit (in_flight) -> supplier_confirmed, order info, cancel; events in Laravel envelope', async () => {
    const { hp, offer, pb } = await hpAndPrebook();
    assert.ok(hp.ackValid, 'HP response must carry a valid X-Internal-Ack-Signature');
    assert.equal(hp.body.status, 'ok');
    assert.equal(hp.body.schema_version, 'v1');
    // Offer shape consumed by Core mapOfferToDto.
    assert.ok(Number.isInteger(offer.net_amount_minor));
    assert.equal(offer.currency, 'USD');
    assert.ok(offer.extensions.book_hash.startsWith('h-'));
    assert.deepEqual(offer.occupancy_snapshot, [{ room_index: 1, adults: 2, children: 0, children_ages: [] }]);
    assert.equal(h.mock.count('search/hp'), 1);

    assert.equal(pb.status, 200, pb.text);
    assert.ok(pb.ackValid);
    assert.equal(pb.body.status, 'prebook_ok');
    assert.equal(pb.body.error_code, null);
    assert.equal(pb.body.price_changed, false);
    const replacement = pb.body.offer;
    assert.ok(replacement.extensions.book_hash.startsWith('p-'), 'Core requires the p- replacement hash');
    assert.notEqual(replacement.quote_token_id, offer.quote_token_id);
    assert.equal(h.mock.count('hotel/prebook'), 1);

    const body = commitBody(replacement, 'IDEM-RH02-0001');
    const cm = await h.call('POST', COMMIT, body);
    assert.equal(cm.status, 200, cm.text);
    assert.ok(cm.ackValid);
    assert.equal(cm.body.status, 'ok');
    assert.equal(cm.body.attempt.state, 'in_flight'); // Form + Finish ran inside the request
    assert.equal(h.mock.count('hotel/order/booking/form'), 1);
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
    const ref = cm.body.attempt.attempt_reference;
    const partner = cm.body.attempt.partner_order_id;

    // Duplicate commit: same attempt, no second booking.
    const dup = await h.call('POST', COMMIT, body);
    assert.equal(dup.status, 200);
    assert.equal(dup.body.attempt.attempt_reference, ref);
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);

    await h.settle();
    // Core polls with { core_correlation_id, partner_order_id } (pollBookingStatus with partner id).
    const st = await h.call('POST', STATUS, { core_correlation_id: 'ATT-CORE1', partner_order_id: partner });
    assert.equal(st.status, 200, st.text);
    const a = st.body.attempt;
    assert.equal(a.state, 'supplier_confirmed');
    assert.equal(a.liability_verification_status, 'verified');
    assert.equal(a.net_amount_minor, 10000);
    assert.equal(a.verified_liability_minor, 10000);
    assert.equal(a.evidence.terminal_status_response.status, 'ok');
    assert.equal(a.evidence.terminal_status_response.error, null);
    assert.ok(a.evidence.finish_response.debug.request_id);
    assert.ok(h.mock.count('hotel/order/info') >= 1);
    const finish = h.mock.calls.find((c) => c.endpoint === 'hotel/order/booking/finish').body;
    assert.equal(finish.user.email, 'booking@rapidroomz.com');
    assert.equal(finish.payment_type.type, 'deposit');
    assert.equal(finish.payment_type.amount, '100.00');

    const te = await h.call('POST', '/internal/v1/bookings/terminal-evidence', { core_correlation_id: 'ATT-CORE1', partner_order_id: partner });
    assert.equal(te.status, 200, te.text);
    assert.equal(te.body.attempt.state, 'supplier_confirmed');

    const fin = await h.call('POST', '/internal/v1/financial/evidence', { attempt_reference: ref });
    assert.equal(fin.body.financial_evidence.confirmed_supplier_payable_minor, 10000);

    const ret = await h.call('POST', '/internal/v1/bookings/retrieve', { partner_order_id: partner });
    assert.equal(ret.status, 200, ret.text);
    assert.equal(ret.body.retrieval.status, 'confirmed');

    const cancel = await h.call('POST', '/internal/v1/bookings/cancel', { attempt_reference: ref, reason: 'certification test' });
    assert.equal(cancel.status, 200, cancel.text);
    assert.equal(cancel.body.attempt.state, 'cancelled');

    const events = await h.db('outbox_events').where({ attempt_id: (await h.db('booking_attempts').where({ attempt_reference: ref }).first()).id }).orderBy('event_version');
    const versions = events.map((e) => e.event_version);
    assert.deepEqual(versions, [...versions].sort((x, y) => x - y));
    const types = events.map((e) => e.event_type);
    for (const t of ['ratehawk.attempt.prepared', 'ratehawk.attempt.in_flight', 'ratehawk.attempt.supplier_confirmed', 'ratehawk.attempt.cancelled']) {
      assert.ok(types.includes(t), t);
    }
    const raw = events.find((e) => e.event_type === 'ratehawk.attempt.supplier_confirmed').payload;
    const confirmed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    assert.equal(confirmed.schema_version, 'v1');
    assert.equal(confirmed.environment, CONTRACT_ENV);
    assert.equal(confirmed.standalone_attempt_reference, ref);
    assert.equal(confirmed.core_correlation_id, 'ATT-CORE1');
    assert.equal(confirmed.payload.state, 'supplier_confirmed');
    assert.equal(confirmed.payload.partner_order_id, partner);
  });

  test('RH03: asymmetric two-room occupancy preserved through HP, prebook and finish', async () => {
    const { pb } = await hpAndPrebook(ASYM);
    const hpBody = h.mock.calls.find((c) => c.endpoint === 'search/hp').body;
    assert.deepEqual(hpBody.guests, [{ adults: 2, children: [3] }, { adults: 2, children: [1, 5, 17] }]);
    assert.equal(hpBody.residency, 'gb');
    const offer = pb.body.offer;
    assert.deepEqual(offer.occupancy_snapshot.map((r) => r.children_ages), [[3], [1, 5, 17]]);
    // Taxes: property-payable once per instance (USD 36.40 + 29.12 for two rooms), included VAT not added.
    assert.deepEqual(offer.property_payable_totals, [{ currency: 'USD', amount_minor: 6552 }]);
    assert.ok(offer.taxes_snapshot.some((t) => t.included_by_supplier === false));

    const cm = await h.call('POST', COMMIT, commitBody(offer, 'IDEM-RH03-0001', { guest_details: guestsFor(ASYM) }));
    assert.equal(cm.status, 200, cm.text);
    const finish = h.mock.calls.find((c) => c.endpoint === 'hotel/order/booking/finish').body;
    assert.equal(finish.rooms.length, 2);
    assert.deepEqual(finish.rooms[1].guests.filter((g) => g.is_child).map((g) => g.age), [1, 5, 17]);
  });

  test('RH08: unknown_success polls to supplier_confirmed with exactly one finish; Core partner_order_id is used', async () => {
    const { pb } = await hpAndPrebook();
    const partner = 'rr-test-rh08-unknown_success';
    const cm = await h.call('POST', COMMIT, commitBody(pb.body.offer, 'IDEM-RH08-0001', { guest_details: guestsFor(ROOM1, { partner_order_id: partner }) }));
    assert.equal(cm.body.attempt.partner_order_id, partner);
    await h.settle();
    const st = await h.call('POST', STATUS, { attempt_reference: cm.body.attempt.attempt_reference });
    const a = st.body.attempt;
    assert.equal(a.state, 'supplier_confirmed');
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
    assert.ok(h.mock.count('hotel/order/booking/finish/status') >= 3);
    // Evidence sequence read by Core's CertificationProviderEvidenceValidator.
    assert.equal(a.evidence.first_status_response.error, 'unknown');
    assert.equal(a.evidence.terminal_status_response.status, 'ok');
  });

  for (const [suffix, code] of [['unknown_soldout', 'soldout'], ['unknown_book_limit', 'book_limit']]) {
    test(`RH09/10: ${suffix} ends definitively_rejected with ${code}`, async () => {
      const { pb } = await hpAndPrebook();
      const cm = await h.call('POST', COMMIT, commitBody(pb.body.offer, `IDEM-${suffix}`, { guest_details: guestsFor(ROOM1, { partner_order_id: `rr-test-${suffix}` }) }));
      await h.settle();
      const st = await h.call('POST', STATUS, { attempt_reference: cm.body.attempt.attempt_reference });
      assert.equal(st.body.attempt.state, 'definitively_rejected');
      assert.equal(st.body.attempt.last_error_code, code);
      assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
      const events = await h.db('outbox_events').where({ event_type: 'ratehawk.attempt.definitively_rejected' });
      assert.equal(events.length, 1);
    });
  }

  test('RH07: 8819557 +10% prebook increase -> Laravel failure contract (410 PROVIDER_RATE_EXPIRED); bad token -> 404', async () => {
    const { pb } = await hpAndPrebook(ROOM1, 8819557);
    assert.equal(pb.status, 410, pb.text);
    assert.ok(pb.ackValid);
    assert.equal(pb.body.status, 'prebook_failed');
    assert.equal(pb.body.error_code, 'PROVIDER_RATE_EXPIRED');
    assert.equal(pb.body.offer, null);
    const unknown = await h.call('POST', PREBOOK, { quote_token_id: '00000000-0000-4000-8000-000000000000', price_increase_percent: 0 });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error_code, 'QUOTE_NOT_FOUND');
  });

  test('B08: form timeouts retry inline with fresh partner_order_id, one logical attempt', async () => {
    const { pb } = await hpAndPrebook();
    h.mock.inject('hotel/order/booking/form', { transportError: 'timeout', httpStatus: 0, status: null });
    h.mock.inject('hotel/order/booking/form', { error: 'unknown' });
    const cm = await h.call('POST', COMMIT, commitBody(pb.body.offer, 'IDEM-B08-0001', { guest_details: guestsFor(ROOM1, { partner_order_id: 'rr-b08-core' }) }));
    assert.equal(cm.body.attempt.state, 'in_flight');
    assert.equal(cm.body.attempt.partner_order_id, 'rr-b08-core'); // Core's id stays the contract id
    await h.settle();
    const st = await h.call('POST', STATUS, { core_correlation_id: 'ATT-CORE1', partner_order_id: 'rr-b08-core' });
    assert.equal(st.body.attempt.state, 'supplier_confirmed');
    assert.equal(st.body.attempt.provider_partner_order_id, 'rr-b08-core-r3');
    const attempt = await h.db('booking_attempts').where({ attempt_reference: cm.body.attempt.attempt_reference }).first();
    const aliases = await h.db('provider_form_aliases').where({ attempt_id: attempt.id }).orderBy('sequence');
    assert.deepEqual(aliases.map((x) => x.partner_order_id), ['rr-b08-core', 'rr-b08-core-r2', 'rr-b08-core-r3']);
    assert.deepEqual(aliases.map((x) => x.form_state), ['retired', 'retired', 'chosen']);
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
  });

  test('B10/RH11: status unknown until cutoff -> reconciliation_required, never a second finish', async () => {
    const { pb } = await hpAndPrebook();
    for (let i = 0; i < 400; i += 1) h.mock.inject('hotel/order/booking/finish/status', { error: 'unknown' });
    const cm = await h.call('POST', COMMIT, commitBody(pb.body.offer, 'IDEM-B10-0001'));
    const ref = cm.body.attempt.attempt_reference;
    for (let i = 0; i < 120; i += 1) {
      await h.c.runner.drain();
      const a = await h.db('booking_attempts').where({ attempt_reference: ref }).first();
      if (a.state === 'RECONCILIATION_REQUIRED') break;
      h.clock.advance(5000);
    }
    const st = await h.call('POST', STATUS, { attempt_reference: ref });
    assert.equal(st.body.attempt.state, 'reconciliation_required');
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
    const rec = await h.call('POST', '/internal/v1/bookings/reconcile', { attempt_reference: ref });
    assert.equal(rec.status, 200, rec.text);
    assert.equal(h.mock.count('hotel/order/booking/finish'), 1);
  });

  test('I03: idempotency ledger — same key + different body -> 409 IDEMPOTENCY_PAYLOAD_CONFLICT', async () => {
    const { pb } = await hpAndPrebook();
    const body = commitBody(pb.body.offer, 'IDEM-I03-0001');
    assert.equal((await h.call('POST', COMMIT, body)).status, 200);
    const changed = await h.call('POST', COMMIT, { ...body, core_correlation_id: 'ATT-OTHER' });
    assert.equal(changed.status, 409);
    assert.ok(changed.ackValid);
    assert.equal(changed.body.status, 'error');
    assert.equal(changed.body.error_code, 'IDEMPOTENCY_PAYLOAD_CONFLICT');
  });

  test('commitment checks follow Laravel codes and happen before any supplier booking call; failures replay', async () => {
    const { pb } = await hpAndPrebook();
    const offer = pb.body.offer;
    const cases = [
      [{ authorized_amount_minor: offer.net_amount_minor + 1 }, 422, 'COMMITMENT_AMOUNT_MISMATCH'],
      [{ environment: 'production' }, 403, 'COMMITMENT_SCOPE_MISMATCH'],
      [{ supplier_account: 'other' }, 403, 'COMMITMENT_SCOPE_MISMATCH'],
      [{ quote_token_id: '11111111-1111-4111-8111-111111111111' }, 422, 'COMMITMENT_QUOTE_MISMATCH'],
      [{ expires_at: new Date(h.clock.now() - 1000).toISOString() }, 422, 'COMMITMENT_EXPIRED'],
      [{ authorization_type: 'isolated_certification' }, 403, 'CERT_COMMITMENT_UNAUTHORIZED'],
    ];
    let i = 0;
    for (const [patch, status, code] of cases) {
      i += 1;
      const body = commitBody(offer, `IDEM-CMT-000${i}`, { commitment_authorization: h.commitment(offer, patch) });
      const res = await h.call('POST', COMMIT, body);
      assert.equal(res.status, status, `${code}: ${res.text}`);
      assert.equal(res.body.error_code, code);
      const replay = await h.call('POST', COMMIT, body);
      assert.equal(replay.status, status);
      assert.equal(replay.body.error_code, code);
    }
    const invalid = await h.call('POST', COMMIT, { ...commitBody(offer, 'IDEM-CMT-BAD1'), commitment_authorization: { ...h.commitment(offer), authorization_type: 'cash' } });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.body.error_code, 'VALIDATION_ERROR');
    assert.equal(h.mock.count('hotel/order/booking/form'), 0);
  });

  test('guest composition mismatch -> 422 BOOKING_COMMIT_ERROR, commitment consumed, no supplier call', async () => {
    const { pb } = await hpAndPrebook(ASYM);
    const res = await h.call('POST', COMMIT, commitBody(pb.body.offer, 'IDEM-GUEST-001', {
      guest_details: guestsFor([{ adults: 2, children_ages: [3] }, { adults: 2, children_ages: [1, 5] }]),
    }));
    assert.equal(res.status, 422);
    assert.equal(res.body.error_code, 'BOOKING_COMMIT_ERROR');
    assert.equal(h.mock.count('hotel/order/booking/form'), 0);
    const ledger = await h.db('internal_idempotency_keys').where({ idempotency_key: 'IDEM-GUEST-001' }).first();
    assert.equal(ledger.status, 'reconciliation_required');
  });

  test('certification provenance: invalid context rejected before dispatch; recovery-evidence verifies clean', async () => {
    const { pb } = await hpAndPrebook();
    const offer = pb.body.offer;
    const partner = 'cert06-rr-0001';
    const key = `CERT-IDEM-${partner}`;
    const cmt = h.commitment(offer, { authorization_type: 'isolated_certification' });
    const res = await h.call('POST', COMMIT, commitBody(offer, key, {
      guest_details: guestsFor(ROOM1, { partner_order_id: partner }),
      commitment_authorization: cmt,
      certification_context: { is_certification: true, certification_scenario: 'CERT-06' }, // run_id missing
    }));
    assert.equal(res.status, 422, res.text);
    assert.equal(res.body.error_code, 'INVALID_CERTIFICATION_PROVENANCE');
    assert.equal(res.body.provenance_rejection_marker, true);
    assert.equal(h.mock.count('hotel/order/booking/form'), 0);

    const ev = await h.call('POST', '/internal/v1/bookings/recovery-evidence', {
      idempotency_key: key, partner_order_id: partner, core_attempt_reference: cmt.core_attempt_reference,
      started_at: new Date(h.clock.now() - 60000).toISOString(), completed_at: new Date(h.clock.now()).toISOString(),
    });
    assert.equal(ev.status, 200, ev.text);
    assert.equal(ev.body.status, 'ok');
    assert.equal(ev.body.schema_version, 'v1');
    assert.equal(ev.body.verified_clean, true);
    assert.equal(ev.body.idempotency_http_status, 422);
    assert.equal(ev.body.commitment_authorization_type, 'isolated_certification');
  });

  test('S06/S07: invalid residency / ages / rooms rejected (422 VALIDATION_ERROR) before supplier call', async () => {
    const bad = [
      { ...hpPayload(), residency: '' },
      { ...hpPayload(), residency: 'xx' },
      hpPayload([{ adults: 2, children_ages: [18] }]),
      hpPayload([{ adults: 0, children_ages: [] }]),
      { ...hpPayload(), checkout_date: SEARCH.checkin_date },
    ];
    for (const b of bad) {
      const r = await h.call('POST', HP, b);
      assert.equal(r.status, 422, JSON.stringify(b));
      assert.equal(r.body.error_code, 'VALIDATION_ERROR');
      assert.ok(r.ackValid);
    }
    for (const residency of ['uz', 'mc']) {
      const r = await h.call('POST', HP, { ...hpPayload(), residency });
      assert.equal(r.status, 200);
    }
    assert.equal(h.mock.count('search/hp'), 2);
    assert.deepEqual(h.mock.calls.filter((c) => c.endpoint === 'search/hp').map((c) => c.body.residency), ['uz', 'mc']);
  });

  test('S01: SERP search returns flat Laravel offers (preview: no quote token) for Core searchOffers', async () => {
    const serp = await h.call('POST', '/internal/v1/search/hotels', {
      core_correlation_id: null, checkin_date: SEARCH.checkin_date, checkout_date: SEARCH.checkout_date,
      residency: 'gb', currency: 'USD', hids: [10004834, 8819557], rooms: ROOM1,
    });
    assert.equal(serp.status, 200, serp.text);
    assert.ok(serp.body.offers.length >= 2);
    assert.deepEqual([...new Set(serp.body.offers.map((o) => o.hid))].sort((x, y) => x - y), [8819557, 10004834]);
    assert.ok(serp.body.offers.every((o) => Number.isInteger(o.net_amount_minor) && o.currency && o.quote_token_id === null));
  });

  test('security: Laravel HMAC rejections (no ack on rejection) and per-route scopes', async () => {
    const request = (await import('supertest')).default;
    const unsigned = await request(h.app).post('/internal/v1/search/hotels').send({});
    assert.equal(unsigned.status, 401);
    assert.equal(unsigned.body.error_code, 'MISSING_HMAC_HEADERS');
    assert.equal(unsigned.headers['x-internal-ack-signature'], undefined);

    const wrongRecipient = await h.call('GET', '/internal/v1/health', undefined, { headers: { 'X-Internal-Recipient': 'core' } });
    assert.equal(wrongRecipient.body.error_code, 'RECIPIENT_MISMATCH');
    const wrongEnv = await h.call('GET', '/internal/v1/health', undefined, { headers: { 'X-Internal-Environment': 'production' } });
    assert.equal(wrongEnv.body.error_code, 'ENVIRONMENT_MISMATCH');
    const wrongSender = await h.call('GET', '/internal/v1/health', undefined, { headers: { 'X-Internal-Sender': 'ratehawk' } });
    assert.equal(wrongSender.body.error_code, 'SENDER_IDENTITY_MISMATCH');
    const unknownKey = await h.call('GET', '/internal/v1/health', undefined, { key: { id: 'other', secret: CORE_KEY.secret } });
    assert.equal(unknownKey.body.error_code, 'UNKNOWN_KEY_ID');
    const badSig = await h.call('GET', '/internal/v1/health', undefined, { key: { id: CORE_KEY.id, secret: 'wrong' } });
    assert.equal(badSig.body.error_code, 'INVALID_SIGNATURE');

    const health = await h.call('GET', '/internal/v1/health');
    assert.equal(health.status, 200);
    assert.ok(health.ackValid);
    assert.equal(health.body.supplier_code, 'ratehawk');
    assert.equal(health.body.environment, CONTRACT_ENV);

    // Replay: identical headers + body a second time.
    const { signedHeaders } = await import('../../src/security/signing.js');
    const headers = signedHeaders({
      method: 'GET', path: '/internal/v1/capabilities', keyId: CORE_KEY.id, secret: CORE_KEY.secret,
      sender: 'core', recipient: 'ratehawk', environment: CONTRACT_ENV, now: h.clock.now(),
    });
    assert.equal((await request(h.app).get('/internal/v1/capabilities').set(headers)).status, 200);
    const replay = await request(h.app).get('/internal/v1/capabilities').set(headers);
    assert.equal(replay.status, 401);
    assert.equal(replay.body.error_code, 'REPLAYED_NONCE');

    // Scope: events.replay is not granted to Core's key.
    const scope = await h.call('POST', '/internal/v1/events/replay', { event_id: 'x' });
    assert.equal(scope.status, 403);
    assert.equal(scope.body.error_code, 'INSUFFICIENT_SCOPE');

    // Stale timestamp.
    h.clock.advance(-10 * 60 * 1000);
    const stale = signedHeaders({ method: 'GET', path: '/internal/v1/health', keyId: CORE_KEY.id, secret: CORE_KEY.secret, sender: 'core', recipient: 'ratehawk', environment: CONTRACT_ENV, now: h.clock.now() });
    h.clock.advance(10 * 60 * 1000);
    const late = await request(h.app).get('/internal/v1/health').set(stale);
    assert.equal(late.body.error_code, 'TIMESTAMP_OUT_OF_WINDOW');
  });

  test('offers/validate and hotels/details follow the Laravel shapes', async () => {
    const { offer, pb } = await hpAndPrebook();
    const hpQuote = await h.call('POST', '/internal/v1/offers/validate', { quote_token_id: offer.quote_token_id });
    assert.equal(hpQuote.body.status, 'invalid');
    assert.equal(hpQuote.body.prebook_validated, false);
    const pbQuote = await h.call('POST', '/internal/v1/offers/validate', { quote_token_id: pb.body.offer.quote_token_id });
    assert.equal(pbQuote.body.status, 'ok');
    assert.equal(pbQuote.body.valid, true);
    const missing = await h.call('POST', '/internal/v1/hotels/details', { hid: 10004834 });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error_code, 'HOTEL_NOT_FOUND');
    const dest = await h.call('POST', '/internal/v1/search/destinations', {});
    assert.equal(dest.status, 501);
    assert.equal(dest.body.error_code, 'CAPABILITY_NOT_SUPPORTED');
  });
});
