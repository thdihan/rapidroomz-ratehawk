import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dbAvailable, SEARCH, OUTBOUND_KEY, CONTRACT_ENV } from '../helpers.js';
import { canonicalRequest, signCanonical, signAck, HEADERS } from '../../src/security/signing.js';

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
    const run = await h.call('GET', `/internal/v1/catalogue/runs/${r.body.sync_run.run_id}`);
    assert.equal(run.body.sync_run.state, 'published');
    assert.equal(run.body.sync_run.rows_total, 2);
    assert.equal(run.body.sync_run.data_source, 'mock');
    assert.match(run.body.sync_run.artifact_sha256, /^[0-9a-f]{64}$/);

    const officialOnly = await h.call('POST', '/internal/v1/catalogue/projection', { limit: 50 });
    assert.equal(officialOnly.body.projections.length, 0, 'mock rows must not appear as official');
    const all = await h.call('POST', '/internal/v1/catalogue/projection', { limit: 1, include_synthetic: true });
    assert.equal(all.body.projections.length, 1);
    assert.equal(all.body.pagination.has_more, true);
    const next = await h.call('POST', '/internal/v1/catalogue/projection', { limit: 50, include_synthetic: true, after_id: all.body.pagination.next_after_id });
    assert.equal(next.body.projections.length, 1);
    const conrad = [...all.body.projections, ...next.body.projections].find((p) => p.hid === 10004834);
    assert.equal(conrad.name, 'Conrad Los Angeles');
    assert.equal(conrad.check_in_time, '15:00:00');
    assert.equal(conrad.check_out_time, '12:00:00');
    assert.equal(conrad.rooms.length, 2);
    assert.match(conrad.rooms[0].rg_ext_signature, /^[0-9a-f]{64}$/);

    // Re-running full with identical content changes nothing (no new cursors).
    const again = await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'full' });
    await h.settle();
    const run2 = await h.call('GET', `/internal/v1/catalogue/runs/${again.body.sync_run.run_id}`);
    assert.equal(run2.body.sync_run.rows_unchanged, 2);
    assert.equal(run2.body.sync_run.rows_deactivated, 0);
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
    const run = await h.call('GET', `/internal/v1/catalogue/runs/${r.body.sync_run.run_id}`);
    assert.equal(run.body.sync_run.state, 'rejected');
    assert.equal(run.body.sync_run.rows_quarantined, 2);
    const active = await h.db('supplier_hotels').where({ is_active: true }).count({ n: '*' }).first();
    assert.equal(Number(active.n), 2);
  });

  test('S04/S05: HP offers carry exact rg_ext room mapping, merged amenities and hotel policy', async () => {
    await h.call('POST', '/internal/v1/catalogue/sync', { mode: 'hotels', hids: [10004834] });
    await h.settle();
    const hp = await h.call('POST', '/internal/v1/hotels/availability', { checkin_date: SEARCH.checkin_date, checkout_date: SEARCH.checkout_date, residency: 'gb', hid: 10004834, rooms: [{ adults: 2, children_ages: [] }] });
    assert.equal(hp.status, 200);
    assert.equal(hp.body.hotel.check_in_time, '15:00:00');
    const first = hp.body.offers[0];
    assert.equal(first.room_name, 'Deluxe King Room (child meal not included)');
    assert.equal(first.room_mapping_status, 'exact');
    assert.match(first.rg_ext_signature, /^[0-9a-f]{64}$/);
    assert.ok(first.room_amenities.includes('no-window'));
    assert.ok(!first.room_amenities.includes('window'), 'no-window overrides window');
    assert.equal(first.meal_code, 'nomeal');
    assert.equal(first.meal_verification_status, 'verified');
    // Non-refundable rate: free deadline null means NO free cancellation.
    assert.equal(hp.body.offers[1].free_cancellation_before, null);
    assert.equal(hp.body.offers[1].is_refundable, false);
  });

  test('I04: outbox pushes Laravel-signed events to Core /internal/v1/events/supplier; delivered only with a valid Core ack', async () => {
    const received = [];
    const responses = ['ok-bad-ack', 503, 'ok'];
    const sender = async (url, { headers, body }) => {
      received.push({ url, headers, body });
      const mode = responses.shift();
      const status = mode === 503 ? 503 : 202;
      const resBody = JSON.stringify({ status: status === 202 ? 'accepted' : 'error' });
      const ack = mode === 'ok-bad-ack' ? 'f'.repeat(64) : signAck(OUTBOUND_KEY.secret, {
        timestamp: headers[HEADERS.timestamp], nonce: headers[HEADERS.nonce], statusCode: status, responseBody: resBody,
        sender: 'core', recipient: 'ratehawk',
      });
      return { status, headers: { [HEADERS.ack.toLowerCase()]: ack }, body: resBody };
    };
    h.c.outbox.post = sender;
    h.c.config.core.origin = 'http://127.0.0.1:8000';
    h.c.config.core.secret = OUTBOUND_KEY.secret;
    h.c.config.core.keyId = OUTBOUND_KEY.id;
    h.c.config.core.allowedOrigins = ['http://127.0.0.1:8000'];
    const eventId = '11111111-1111-4111-8111-111111111111';
    const envelope = { event_id: eventId, schema_version: 'v1', event_type: 'ratehawk.attempt.supplier_confirmed', core_correlation_id: 'ATT-X', payload: { state: 'supplier_confirmed' } };
    await h.c.db('outbox_events').insert({
      event_id: eventId, attempt_id: 0, event_type: envelope.event_type, event_version: 2,
      transition_key: 'x:2', payload: JSON.stringify(envelope), state: 'pending', next_attempt_at: new Date(h.clock.now()),
    });
    const row = () => h.db('outbox_events').where({ transition_key: 'x:2' }).first();
    await h.c.outbox.deliverDue();
    assert.equal((await row()).state, 'pending', '2xx without a valid ack is not delivery');
    assert.equal((await row()).last_error, 'invalid_ack_signature');
    for (let i = 0; i < 2; i += 1) {
      h.clock.advance(3600 * 1000);
      await h.c.outbox.deliverDue();
    }
    const ev = await row();
    assert.equal(ev.state, 'delivered');
    assert.equal(ev.delivery_attempts, 3);
    assert.equal(received.length, 3);
    const last = received[2];
    assert.equal(last.url, 'http://127.0.0.1:8000/internal/v1/events/supplier');
    assert.equal(JSON.parse(last.body).event_id, eventId);
    assert.equal(last.headers[HEADERS.sender], 'ratehawk');
    assert.equal(last.headers[HEADERS.recipient], 'core');
    assert.equal(last.headers[HEADERS.keyId], OUTBOUND_KEY.id);
    // Verify the signature exactly as Core's VerifyCoreInternalHmacMiddleware would.
    const expected = signCanonical(OUTBOUND_KEY.secret, canonicalRequest({
      method: 'POST', path: '/internal/v1/events/supplier', queryString: '', rawBody: last.body,
      timestamp: last.headers[HEADERS.timestamp], nonce: last.headers[HEADERS.nonce], keyId: OUTBOUND_KEY.id,
      sender: 'ratehawk', recipient: 'core', environment: CONTRACT_ENV, contractVersion: 'v1',
    }));
    assert.equal(last.headers[HEADERS.signature], expected);
  });

  test('I05: Core 409 EVENT_PAYLOAD_CONFLICT dead-letters the event', async () => {
    h.c.outbox.post = async (url, { headers }) => {
      const resBody = JSON.stringify({ status: 'error', error_code: 'EVENT_PAYLOAD_CONFLICT' });
      return { status: 409, body: resBody, headers: { [HEADERS.ack.toLowerCase()]: signAck(OUTBOUND_KEY.secret, {
        timestamp: headers[HEADERS.timestamp], nonce: headers[HEADERS.nonce], statusCode: 409, responseBody: resBody, sender: 'core', recipient: 'ratehawk',
      }) } };
    };
    Object.assign(h.c.config.core, { origin: 'http://127.0.0.1:8000', secret: OUTBOUND_KEY.secret, keyId: OUTBOUND_KEY.id, allowedOrigins: ['http://127.0.0.1:8000'] });
    await h.c.db('outbox_events').insert({
      event_id: '22222222-2222-4222-8222-222222222222', attempt_id: 0, event_type: 'ratehawk.attempt.prepared', event_version: 1,
      transition_key: 'y:1', payload: JSON.stringify({ event_id: '22222222-2222-4222-8222-222222222222' }), state: 'pending', next_attempt_at: new Date(h.clock.now()),
    });
    await h.c.outbox.deliverDue();
    const ev = await h.db('outbox_events').where({ transition_key: 'y:1' }).first();
    assert.equal(ev.state, 'dead');
  });
});
