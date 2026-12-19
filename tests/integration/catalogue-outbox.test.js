import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dbAvailable, SEARCH, CALLER } from '../helpers.js';
import { verifyRequest } from '../../src/security/signing.js';

const hasDb = await dbAvailable();

describe('catalogue ingestion, projection and outbox (mock provider)', { skip: !hasDb && 'MySQL test database unavailable' }, () => {
  let h;
  beforeEach(async () => {
    if (h) await h.close();
    h = await setup();
  });
  after(async () => { if (h) await h.close(); });

  test('S01: full sync stages, publishes and projects with monotonic cursor; mock data is never official', async () => {
    const r = await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'full' });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    // Overlapping run is refused (serialized per account).
    const overlap = await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'incremental' });
    assert.equal(overlap.status, 409);
    await h.settle();
    const run = await h.call('GET', `/internal/v1/catalogue/runs/${r.body.data.run_id}`);
    assert.equal(run.body.data.state, 'published');
    assert.equal(run.body.data.rows_total, 2);
    assert.equal(run.body.data.data_source, 'mock');
    assert.match(run.body.data.artifact_sha256, /^[0-9a-f]{64}$/);

    const officialOnly = await h.call('POST', '/internal/v1/catalogue/projection', { limit: 50 });
    assert.equal(officialOnly.body.data.projections.length, 0, 'mock rows must not appear as official');
    const all = await h.call('POST', '/internal/v1/catalogue/projection', { limit: 1, include_synthetic: true });
    assert.equal(all.body.data.projections.length, 1);
    assert.equal(all.body.data.pagination.has_more, true);
    const next = await h.call('POST', '/internal/v1/catalogue/projection', { limit: 50, include_synthetic: true, after_id: all.body.data.pagination.next_after_id });
    assert.equal(next.body.data.projections.length, 1);
    const conrad = [...all.body.data.projections, ...next.body.data.projections].find((p) => p.hid === 10004834);
    assert.equal(conrad.name, 'Conrad Los Angeles');
    assert.equal(conrad.check_in_time, '15:00:00');
    assert.equal(conrad.check_out_time, '12:00:00');
    assert.equal(conrad.rooms.length, 2);
    assert.match(conrad.rooms[0].signature, /^[0-9a-f]{64}$/);

    // Re-running full with identical content changes nothing (no new cursors).
    const again = await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'full' });
    await h.settle();
    const run2 = await h.call('GET', `/internal/v1/catalogue/runs/${again.body.data.run_id}`);
    assert.equal(run2.body.data.rows_unchanged, 2);
    assert.equal(run2.body.data.rows_deactivated, 0);
  });

  test('S02: incremental sync never deactivates hotels absent from the delta', async () => {
    await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'full' });
    await h.settle();
    await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'incremental' });
    await h.settle();
    const active = await h.db('supplier_hotels').where({ is_active: true }).count({ n: '*' }).first();
    assert.equal(Number(active.n), 2);
  });

  test('S03: corrupt dump is quarantined/rejected and previous generation kept', async () => {
    await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'full' });
    await h.settle();
    const { Readable } = await import('node:stream');
    h.mock.download = async () => ({ stream: Readable.from(['{"hid": 1, "name": "ok"}\n{broken\n{"name":"no hid"}\n']), compressed: false });
    const r = await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'full' });
    await h.settle();
    const run = await h.call('GET', `/internal/v1/catalogue/runs/${r.body.data.run_id}`);
    assert.equal(run.body.data.state, 'rejected');
    assert.equal(run.body.data.rows_quarantined, 2);
    const active = await h.db('supplier_hotels').where({ is_active: true }).count({ n: '*' }).first();
    assert.equal(Number(active.n), 2);
  });

  test('S04/S05: HP offers carry exact rg_ext room mapping, merged amenities and hotel policy', async () => {
    await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'hotels', hids: [10004834] });
    await h.settle();
    const hp = await h.call('POST', '/internal/v1/hotels/availability', { ...SEARCH, hid: 10004834, rooms: [{ adults: 2, children_ages: [] }] });
    assert.equal(hp.status, 200);
    assert.equal(hp.body.data.hotel.check_in_time, '15:00:00');
    const first = hp.body.data.offers[0];
    assert.equal(first.room_name, 'Deluxe King Room (child meal not included)');
    assert.equal(first.room_mapping.status, 'exact');
    assert.equal(first.room_mapping.external_room_id, '101');
    assert.ok(first.room_mapping.amenities.includes('no-window'));
    assert.ok(!first.room_mapping.amenities.includes('window'), 'no-window overrides window');
    assert.equal(first.cancellation.timezone, 'UTC');
    assert.equal(first.meal.value, 'nomeal');
    // Non-refundable rate: free deadline null means NO free cancellation.
    assert.equal(hp.body.data.offers[1].cancellation.free_cancellation_before, null);
    assert.equal(hp.body.data.offers[1].cancellation.is_refundable, false);
  });

  test('I04: outbox delivers signed events to Core inbox, retries with the same event_id', async () => {
    const received = [];
    let failFirst = true;
    h.c.outbox.fetch = async (url, init) => {
      if (failFirst) { failFirst = false; return { status: 503 }; }
      received.push({ url: String(url), headers: init.headers, body: init.body });
      return { status: 202 };
    };
    h.c.config.core.eventInboxUrl = 'https://sandbox.rapidroomz.test/internal/supplier-events';
    h.c.config.security.outboundKeys = new Map([[CALLER.id, CALLER.secret]]);
    await h.c.db('supplier_accounts').first(); // ensure account exists
    const attempt = { id: 0 };
    await h.c.db('outbox_events').insert({
      event_id: '11111111-1111-4111-8111-111111111111', attempt_id: attempt.id, event_type: 'supplier.booking.confirmed', event_version: 2,
      transition_key: 'x:2', payload: JSON.stringify({ event_id: '11111111-1111-4111-8111-111111111111', event_type: 'supplier.booking.confirmed' }),
      state: 'pending', next_attempt_at: new Date(h.clock.now()),
    });
    await h.c.outbox.deliverDue();
    let ev = await h.db('outbox_events').where({ transition_key: 'x:2' }).first();
    assert.equal(ev.state, 'pending');
    assert.equal(ev.delivery_attempts, 1);
    h.clock.advance(5000);
    await h.c.outbox.deliverDue();
    ev = await h.db('outbox_events').where({ transition_key: 'x:2' }).first();
    assert.equal(ev.state, 'delivered');
    assert.equal(received.length, 1);
    assert.equal(received[0].headers['X-RR-Event-Id'], '11111111-1111-4111-8111-111111111111');
    const v = verifyRequest({
      method: 'POST', path: '/internal/supplier-events', rawBody: received[0].body,
      headers: Object.fromEntries(Object.entries(received[0].headers).map(([k, val]) => [k.toLowerCase(), val])),
      keys: new Map([[CALLER.id, CALLER.secret]]), now: h.clock.now(),
    });
    assert.equal(v.ok, true);
  });
});
