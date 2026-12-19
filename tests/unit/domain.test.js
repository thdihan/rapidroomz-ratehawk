import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDecimal, formatMinor, compareMoney, currencyExponent } from '../../src/domain/money.js';
import { normalizeResidency, countryList } from '../../src/domain/countries.js';
import { buildSearchContext, normalizeRooms } from '../../src/domain/searchCriteria.js';
import { rgExtSignature, matchRoomGroup, mergeAmenities } from '../../src/domain/rgExt.js';
import { classifyForm, classifyFinish, classifyStatus, classifyCancel, Outcome } from '../../src/domain/etgErrors.js';
import { canTransition, State } from '../../src/domain/lifecycle.js';

const NOW = new Date('2026-12-19T10:00:00Z');

test('money: exact decimal parsing, no floats', () => {
  assert.equal(parseDecimal('117.65', 'usd').minor, 11765n);
  assert.equal(parseDecimal('0.1', 'USD').minor, 10n);
  assert.equal(parseDecimal('100', 'JPY').minor, 100n);
  assert.equal(parseDecimal('1.2345', 'KWD').minor, 1235n); // ceil to fils
  assert.equal(parseDecimal('1.2341', 'USD', { rounding: 'floor' }).minor, 123n);
  assert.equal(parseDecimal('1.235', 'USD', { rounding: 'half_up' }).minor, 124n);
  assert.equal(parseDecimal('1.231', 'USD').rounded, true);
  assert.throws(() => parseDecimal('1e5', 'USD'));
  assert.throws(() => parseDecimal('1.2', 'US'));
  assert.equal(parseDecimal(null, 'USD'), null);
  assert.equal(formatMinor(11765n, 'USD'), '117.65');
  assert.equal(formatMinor(5, 'USD'), '0.05');
  assert.equal(formatMinor(-5, 'EUR'), '-0.05');
  assert.equal(currencyExponent('BHD'), 3);
  assert.equal(compareMoney({ minor: 1820n + 1456n, currency: 'USD' }, { minor: 3276n, currency: 'USD' }), 0);
  assert.throws(() => compareMoney({ minor: 1n, currency: 'USD' }, { minor: 1n, currency: 'EUR' }));
});

test('residency: required, ISO alpha-2, lowercase for ETG, UZ and MC supported', () => {
  assert.equal(normalizeResidency('GB'), 'gb');
  assert.equal(normalizeResidency('uz'), 'uz');
  assert.equal(normalizeResidency('MC'), 'mc');
  assert.throws(() => normalizeResidency(''));
  assert.throws(() => normalizeResidency(undefined));
  assert.throws(() => normalizeResidency('XX'));
  const list = countryList();
  assert.ok(list.length >= 249);
  assert.ok(list.find((c) => c.code === 'UZ' && c.name === 'Uzbekistan'));
});

test('search context: ordered per-room ages preserved, invariants enforced', () => {
  const ctx = buildSearchContext({
    checkin_date: '2026-12-31', checkout_date: '2027-01-02', residency: 'GB', currency: 'usd',
    rooms: [{ adults: 2, children_ages: [3] }, { adults: 2, children_ages: [1, 5, 17] }],
  }, { now: NOW });
  assert.deepEqual(ctx.guests, [{ adults: 2, children: [3] }, { adults: 2, children: [1, 5, 17] }]);
  assert.equal(ctx.nights, 2);
  assert.equal(ctx.currency, 'USD');
  assert.match(ctx.fingerprint, /^[0-9a-f]{64}$/);
  const base = { residency: 'GB', rooms: [{ adults: 2, children_ages: [] }] };
  assert.throws(() => buildSearchContext({ ...base, checkin_date: '2026-12-31', checkout_date: '2026-12-31' }, { now: NOW }));
  assert.throws(() => buildSearchContext({ ...base, checkin_date: '2026-12-01', checkout_date: '2026-12-03' }, { now: NOW }));
  assert.throws(() => buildSearchContext({ ...base, checkin_date: '2027-01-01', checkout_date: '2027-02-05' }, { now: NOW }));
  assert.throws(() => buildSearchContext({ ...base, checkin_date: '2029-01-01', checkout_date: '2029-01-02' }, { now: NOW }));
  assert.throws(() => buildSearchContext({ ...base, checkin_date: '2026-02-30', checkout_date: '2026-03-02' }, { now: NOW }));
  assert.throws(() => normalizeRooms([{ adults: 7, children_ages: [] }]));
  assert.throws(() => normalizeRooms([{ adults: 1, children_ages: [1, 2, 3, 4, 5] }]));
  assert.throws(() => normalizeRooms([{ adults: 1, children_ages: [18] }]));
  assert.throws(() => normalizeRooms(Array.from({ length: 10 }, () => ({ adults: 1 }))));
  assert.deepEqual(normalizeRooms([{ adults: 2, children_ages: [0, 17] }]), [{ adults: 2, children: [0, 17] }]);
});

test('rg_ext: exact 12-key signature; incomplete never matches; ambiguity detected', () => {
  const rg = { balcony: 0, bathroom: 2, bedding: 3, bedrooms: 0, capacity: 2, class: 5, club: 0, family: 0, floor: 0, quality: 0, sex: 0, view: 0 };
  const sig = rgExtSignature(rg).signature;
  assert.equal(rgExtSignature({ ...rg }).signature, sig);
  assert.equal(rgExtSignature(Object.fromEntries(Object.entries(rg).reverse())).signature, sig);
  const { view, ...missing } = rg;
  void view;
  assert.equal(rgExtSignature(missing).complete, false);
  assert.equal(matchRoomGroup(rg, [{ external_room_id: 'a', rg_ext_signature: sig }]).status, 'exact');
  assert.equal(matchRoomGroup(rg, [{ rg_ext_signature: sig }, { rg_ext_signature: sig }]).status, 'ambiguous');
  assert.equal(matchRoomGroup({ ...rg, view: 1 }, [{ rg_ext_signature: sig }]).status, 'unmatched');
  assert.equal(matchRoomGroup(missing, [{ rg_ext_signature: sig }]).status, 'incomplete');
  assert.deepEqual(mergeAmenities(['no-window'], ['window', 'private-bathroom', 'shared-bathroom', 'smoking', 'non-smoking']).sort(),
    ['no-window', 'non-smoking', 'shared-bathroom'].sort());
});

test('ETG classification per stage', () => {
  assert.equal(classifyForm({ status: 'ok', httpStatus: 200 }), Outcome.OK);
  assert.equal(classifyForm({ transportError: 'timeout' }), Outcome.RETRY_NEW_FORM);
  assert.equal(classifyForm({ status: 'error', error: 'double_booking_form', httpStatus: 200 }), Outcome.RETRY_NEW_FORM);
  assert.equal(classifyForm({ status: 'error', httpStatus: 502 }), Outcome.RETRY_NEW_FORM);
  assert.equal(classifyForm({ status: 'error', error: 'insufficient_b2b_balance', httpStatus: 200 }), Outcome.FORM_FAILED);
  assert.equal(classifyFinish({ status: 'ok', httpStatus: 200 }), Outcome.POLL);
  assert.equal(classifyFinish({ transportError: 'timeout' }), Outcome.POLL);
  assert.equal(classifyFinish({ status: 'error', error: 'unknown', httpStatus: 200 }), Outcome.POLL);
  assert.equal(classifyFinish({ status: 'error', error: 'booking_form_expired', httpStatus: 200 }), Outcome.FINISH_FAILED);
  assert.equal(classifyStatus({ status: 'ok', httpStatus: 200 }), Outcome.CONFIRMED);
  assert.equal(classifyStatus({ status: 'processing', httpStatus: 200 }), Outcome.POLL);
  assert.equal(classifyStatus({ status: 'error', error: 'soldout', httpStatus: 200 }), Outcome.FINAL_FAILURE);
  assert.equal(classifyStatus({ status: 'error', error: 'book_limit', httpStatus: 200 }), Outcome.FINAL_FAILURE);
  assert.equal(classifyStatus({ status: 'error', error: 'order_not_found', httpStatus: 200 }), Outcome.UNKNOWN);
  assert.equal(classifyStatus({ status: 'error', error: 'some_new_code', httpStatus: 200 }), Outcome.UNKNOWN);
  assert.equal(classifyCancel({ transportError: 'network' }), Outcome.UNKNOWN);
});

test('lifecycle: no confirm without dispatch, no cancel before confirm', () => {
  assert.equal(canTransition(State.COMMIT_ACCEPTED, State.CONFIRMED), false);
  assert.equal(canTransition(State.FORM_READY, State.FINISH_DISPATCHED), true);
  assert.equal(canTransition(State.PROCESSING, State.CANCELLATION_REQUESTED), false);
  assert.equal(canTransition(State.CANCELLED, State.CONFIRMED), false);
  assert.equal(canTransition(State.RECONCILIATION_REQUIRED, State.CONFIRMED), true);
});
