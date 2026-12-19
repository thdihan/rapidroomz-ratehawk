// Internal HTTP contract /internal/v1 — wire-compatible with Laravel Core's StandaloneRateHawkApiAdapter
// (ePorichoy/rapidroomz-ecosystem) and the retired supplier-engine/ratehawk InternalSupplierGatewayController.
// Each route declares the Laravel scope its caller key must hold. Bodies are flat:
//   success { status:"ok", schema_version:"v1", ... }   error { status:"error", error_code, message, schema_version:"v1" }
import express from 'express';
import { countryList } from '../domain/countries.js';
import { describeConfig } from '../config/index.js';
import { Errors, GatewayError } from '../domain/errors.js';
import { json } from '../store/db.js';
import { sendJson } from './middleware.js';
import { ok, offerContract, quoteContract, SUPPLIER_CODE } from './contract.js';

const PREBOOK_SUCCESS = new Set(['prebook_ok', 'price_changed', 'conditions_changed']);
const AUTH_ERRORS = new Set(['invalid_auth', 'unauthorized', 'forbidden', 'auth_error', 'incorrect_credentials']);
const EXPIRED_ERRORS = new Set(['rate_not_found', 'not_found', 'expired', 'no_available_rates', 'sold_out', 'soldout', 'hotel_not_found', 'sandbox_restriction']);

/** Laravel RateHawkSearchAndPrebookService::classifyProviderPrebookFailure + controller HTTP mapping. */
export function prebookFailure(res) {
  const p = res.provider ?? {};
  const err = String(p.error ?? '').toLowerCase();
  if (res.error_code === 'RATE_NOT_MATCHED') return { status: 'prebook_incomplete', code: 'MALFORMED_SUCCESSFUL_RESPONSE', http: 502 };
  if (p.transport_error === 'timeout') return { status: 'prebook_failed', code: 'TRANSPORT_TIMEOUT', http: 504 };
  if (p.transport_error) return { status: 'prebook_failed', code: 'TRANSPORT_EXCEPTION', http: 502 };
  if (p.http_status === 401 || p.http_status === 403 || AUTH_ERRORS.has(err)) return { status: 'prebook_failed', code: 'AUTHENTICATION_FAILURE', http: 401 };
  if (EXPIRED_ERRORS.has(err)) return { status: 'prebook_failed', code: 'PROVIDER_RATE_EXPIRED', http: 410 };
  if (p.http_status === 400 || p.http_status === 422 || err.includes('invalid_params') || err.includes('validation')) {
    return { status: 'prebook_failed', code: 'PROVIDER_INVALID_PARAMETERS', http: 422 };
  }
  return { status: 'prebook_failed', code: 'PROVIDER_UNAVAILABLE', http: 502 };
}

export function buildRoutes(c, guard) {
  const r = express.Router();
  const env = c.config.security.contractEnvironment;
  const account = c.config.ratehawk.accountAlias;
  const route = (method, path, scope, fn) => r[method](path, guard(scope), async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const correlationId = (typeof body.core_correlation_id === 'string' && body.core_correlation_id) || req.correlationId;
      const out = await fn(body, { correlationId, req, caller: req.caller });
      if (out && out.__http) sendJson(req, res, out.__http, out.body);
      else sendJson(req, res, 200, ok(out ?? {}));
    } catch (err) {
      next(err);
    }
  });

  // ---- Discovery / health -------------------------------------------------------------------
  route('get', '/health', 'health.read', async () => {
    await c.db.raw('SELECT 1');
    return {
      supplier_code: SUPPLIER_CODE, supplier_account: account, environment: env,
      supplier_execution_enabled: c.config.ratehawk.transport === 'live' || c.config.environment === 'local',
    };
  });
  route('get', '/capabilities', 'capabilities.read', () => ({
    supplier_code: SUPPLIER_CODE,
    supplier_account: account,
    environment: env,
    capabilities: {
      products: ['hotels'],
      operations: ['search', 'live_availability', 'prebook', 'booking', 'booking_status', 'booking_retrieval', 'cancellation',
        'reconciliation', 'catalogue_sync', 'financial_evidence'],
      supports_multi_room: true,
      supports_prebook: true,
      supports_dedicated_status_polling: true,
      supports_amendment: false,
      supports_destination_search_region: false,
      provider_capabilities: c.registry.list().map((a) => a.capabilities()),
    },
  }));
  route('get', '/health/details', 'health.read', async () => ({ config: describeConfig(c.config), jobs: await c.queue.stats() }));
  route('get', '/reference/countries', 'capabilities.read', () => ({ countries: countryList() }));

  // ---- Search & availability ------------------------------------------------------------------
  const serpOffers = (out) => out.hotels.flatMap((h) => h.offers.filter((o) => o.eligible).map((o) => offerContract({
    offer: o, quoteTokenId: null, expiresAt: null, hid: h.hid, checkin: out.context.checkin_date, checkout: out.context.checkout_date,
    residency: out.context.residency, guests: out.context.rooms, environment: env, bookHash: o._hashes.book_hash, matchHash: o._hashes.match_hash,
  })));
  // SERP is a preview: offers carry no quote_token_id; Core must open the hotel page (hotels/availability) to book.
  route('post', '/search/hotels', 'search.execute', async (b, o) => ({ supplier_code: SUPPLIER_CODE, offers: serpOffers(await c.search.searchHotels(b, o)) }));
  route('post', '/search/region', 'search.execute', async (b, o) => ({ supplier_code: SUPPLIER_CODE, offers: serpOffers(await c.search.searchRegion(b, o)) }));
  route('post', '/search/geo', 'search.execute', async (b, o) => ({ supplier_code: SUPPLIER_CODE, offers: serpOffers(await c.search.searchGeo(b, o)) }));
  route('post', '/search/destinations', 'search.execute', () => {
    throw new GatewayError('CAPABILITY_NOT_SUPPORTED', 'Destination/region search is capability-gated; use search/region with an ETG region_id.', { status: 501 });
  });
  route('post', '/hotels/availability', 'search.execute', async (b, o) => {
    const out = await c.search.availability(b, o);
    return {
      supplier_code: SUPPLIER_CODE,
      offers: out.offers.filter((x) => x.eligible && x.quote_token_id).map((x) => offerContract({
        offer: x, quoteTokenId: x.quote_token_id, expiresAt: x.expires_at, hid: out.hid, checkin: out.context.checkin_date,
        checkout: out.context.checkout_date, residency: out.context.residency, guests: out.context.rooms, environment: env,
        bookHash: x._hashes.book_hash, matchHash: x._hashes.match_hash,
      })),
      hotel: out.hotel,
      diagnostics: out.diagnostics,
    };
  });
  route('post', '/hotels/details', 'hotel.read', async (b) => {
    const hid = Number(b.hid ?? 0);
    const adapter = c.registry.resolve({});
    const hotel = Number.isSafeInteger(hid) && hid > 0 ? await c.catalogue.hotelDetails(adapter.account.id, hid) : null;
    if (!hotel) throw Errors.notFound('Supplier hotel (local projection)', 'HOTEL_NOT_FOUND');
    return { hotel };
  });

  // ---- Offers ---------------------------------------------------------------------------------
  route('post', '/offers/validate', 'offer.validate', async (b) => {
    let q;
    try {
      q = await c.quotes.load(String(b.quote_token_id ?? '').trim());
    } catch {
      throw Errors.notFound('Offer quote', 'QUOTE_NOT_FOUND');
    }
    const expired = new Date(q.expires_at).getTime() <= c.clock.now();
    const consumed = q.status === 'consumed';
    const prebooked = q.stage === 'prebook';
    const valid = !expired && !consumed && prebooked && q.status === 'prebooked';
    return {
      __http: 200,
      body: {
        status: valid ? 'ok' : 'invalid', schema_version: 'v1', valid, is_expired: expired, is_consumed: consumed, prebook_validated: prebooked,
        offer: quoteContract(q, { environment: env, cipher: c.cipher }),
      },
    };
  });

  route('post', '/offers/prebook', 'prebook.execute', async (b, o) => {
    if (typeof b.quote_token_id !== 'string' || !b.quote_token_id || b.quote_token_id.length > 96) throw Errors.validation('The quote token id field is required.');
    let res;
    try {
      res = await c.prebook.prebook(b, o);
    } catch (err) {
      if (err instanceof GatewayError && err.code === 'NOT_FOUND') throw Errors.notFound('Offer quote', 'QUOTE_NOT_FOUND');
      if (err instanceof GatewayError && err.code === 'VALIDATION_ERROR' && err.details?.field === 'quote_token_id') throw Errors.notFound('Offer quote', 'QUOTE_NOT_FOUND');
      throw err;
    }
    const base = {
      schema_version: 'v1',
      core_correlation_id: o.correlationId,
      original_net_minor: res.original_net_minor ?? null,
      currency: res.currency ?? null,
      diagnostics: { request_id: res.provider?.request_id ?? null, provider: res.provider ?? null, replayed: Boolean(res.replayed) },
    };
    if (PREBOOK_SUCCESS.has(res.result)) {
      const row = await c.quotes.load(res.quote.quote_token_id);
      return {
        __http: 200,
        body: {
          status: res.result,
          error_code: res.result === 'prebook_ok' ? null : res.result.toUpperCase(),
          error: null,
          ...base,
          price_changed: Boolean(res.changes?.price_changed),
          conditions_changed: Boolean(res.changes?.conditions_changed),
          new_net_minor: res.new_net_minor ?? null,
          changes: res.changes ?? null,
          consent_fingerprint: res.consent_fingerprint ?? null,
          offer: quoteContract(row, { environment: env, cipher: c.cipher }),
        },
      };
    }
    const f = prebookFailure(res);
    return {
      __http: f.http,
      body: {
        status: f.status, error_code: f.code, error: res.provider?.error ?? res.provider?.transport_error ?? null, ...base,
        price_changed: false, conditions_changed: false, new_net_minor: null, offer: null,
      },
    };
  });

  // ---- Catalogue ------------------------------------------------------------------------------
  route('post', '/catalogue/projection', 'catalogue.sync', async (b) => ({ supplier_code: SUPPLIER_CODE, ...(await c.catalogue.projection(b)) }));
  route('post', '/catalogue/sync', 'catalogue.sync', async (b) => {
    const run = await c.catalogue.requestSync(b);
    return { __http: 202, body: ok({ sync_run: run }) };
  });
  route('get', '/catalogue/runs', 'catalogue.sync', async (_b, { req }) => ({ runs: await c.catalogue.listRuns(Number(req.query.limit) || 20) }));
  route('get', '/catalogue/runs/:runId', 'catalogue.sync', async (_b, { req }) => ({ sync_run: await c.catalogue.runSummary(req.params.runId) }));

  // ---- Booking lifecycle ----------------------------------------------------------------------
  route('post', '/bookings/commit', 'booking.commit', async (b, o) => {
    const out = await c.booking.commit(b, { caller: o.caller, correlationId: o.correlationId });
    return { __http: out.httpStatus, body: out.body };
  });
  route('post', '/bookings/status', 'booking.read', (b, o) => c.booking.status(b, { caller: o.caller }));
  route('post', '/bookings/terminal-evidence', 'booking.read', (b, o) => c.booking.terminalEvidence(b, { caller: o.caller }));
  route('post', '/bookings/retrieve', 'booking.read', async (b, o) => ({ retrieval: await c.booking.retrieve(b, o) }));
  route('post', '/bookings/cancel', 'booking.cancel', async (b, o) => {
    if (typeof b.attempt_reference !== 'string' || !b.attempt_reference) throw Errors.notFound('Booking attempt', 'ATTEMPT_NOT_FOUND');
    const out = await c.booking.cancel(b, o);
    return { attempt: out.attempt };
  });
  route('post', '/bookings/reconcile', 'reconcile.execute', (b) => c.booking.reconcile(b));
  route('post', '/bookings/recovery-evidence', 'booking.recovery_read', (b) => c.booking.recoveryEvidence(b));
  route('post', '/financial/evidence', 'financial.read', (b) => c.booking.financialEvidence(b));

  // ---- Ops: replay a dead-lettered event (scope not granted to Core by default) ---------------
  route('post', '/events/replay', 'events.replay', (b) => c.outbox.replay(String(b.event_id ?? '')));

  return r;
}

export { json };
