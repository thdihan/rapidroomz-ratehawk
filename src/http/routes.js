// Internal HTTP contract /internal/v1 (handover §07 "Internal HTTP contract — observed endpoints").
// Envelope: { schema_version, ok, data, meta: { correlation_id, request_id } }.
import express from 'express';
import { countryList } from '../domain/countries.js';
import { describeConfig } from '../config/index.js';
import { Errors } from '../domain/errors.js';

export function buildRoutes(c) {
  const r = express.Router();
  const ok = (req, res, data, status = 200) => res.status(status).json({
    schema_version: c.config.service.schemaVersion,
    ok: true,
    data,
    meta: { correlation_id: req.correlationId, request_id: req.requestId },
  });
  const h = (fn, status) => async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      ok(req, res, await fn(body, { correlationId: body.core_correlation_id ?? req.correlationId, req }), status);
    } catch (err) {
      next(err);
    }
  };

  // Discovery / health
  r.get('/capabilities', h(() => ({ adapters: c.registry.list().map((a) => a.capabilities()) })));
  r.get('/health/details', h(async () => ({ config: describeConfig(c.config), jobs: await c.queue.stats() })));
  r.get('/reference/countries', h(() => ({ countries: countryList() })));

  // Search & availability
  r.post('/search/hotels', h((b, o) => c.search.searchHotels(b, o)));
  r.post('/search/region', h((b, o) => c.search.searchRegion(b, o)));
  r.post('/search/geo', h((b, o) => c.search.searchGeo(b, o)));
  r.post('/hotels/availability', h((b, o) => c.search.availability(b, o)));

  // Prebook (once per selection)
  r.post('/offers/prebook', h((b, o) => c.prebook.prebook(b, o)));

  // Catalogue
  r.post('/catalogue/projection', h((b) => c.catalogue.projection(b)));
  r.post('/catalogue/sync', h((b) => c.catalogue.requestSync(b), 202));
  r.get('/catalogue/runs', h((_b, { req }) => c.catalogue.listRuns(Number(req.query.limit) || 20)));
  r.get('/catalogue/runs/:runId', h((_b, { req }) => c.catalogue.runSummary(req.params.runId)));

  // Booking lifecycle
  r.post('/bookings/commit', h(async (b, o) => {
    const res = await c.booking.commit(b, { ...o, userIp: undefined });
    if (c.config.lifecycle.processInline && c.runner) setImmediate(() => c.runner.tick().catch(() => {}));
    return res;
  }, 202));
  r.post('/bookings/status', h((b) => c.booking.status(b)));
  r.post('/bookings/retrieve', h((b, o) => c.booking.retrieve(b, o)));
  r.post('/bookings/terminal-evidence', h((b) => c.booking.terminalEvidence(b)));
  r.post('/bookings/cancel', h((b, o) => {
    if (!b.attempt_reference) throw Errors.validation('attempt_reference is required');
    return c.booking.cancel(b, o);
  }));
  r.post('/bookings/recovery-evidence', h((b, o) => c.booking.recoveryEvidence(b, o)));

  // Events (pull-mode fallback + ops replay)
  r.post('/events/pending', h((b) => c.outbox.pending(b)));
  r.post('/events/ack', h((b) => {
    if (!Array.isArray(b.event_ids) || !b.event_ids.length) throw Errors.validation('event_ids required');
    return c.outbox.ack(b.event_ids.slice(0, 500));
  }));
  r.post('/events/replay', h((b) => c.outbox.replay(b.event_id)));

  return r;
}
