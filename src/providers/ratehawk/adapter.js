// RateHawk (ETG B2B API v3) adapter. Owns transport, rate limiting and evidence recording.
// Business decisions (state machine, classification, pricing) live in services, not here.
import { SupplierAdapter } from '../adapter.js';
import { Errors } from '../../domain/errors.js';
import { toEtgQuery } from './mapper.js';

export class RateHawkAdapter extends SupplierAdapter {
  constructor({ account, environment, capabilities, transport, limiter, evidence, logger, config }) {
    super({ supplierCode: 'ratehawk', account, environment, capabilities });
    this.transport = transport;
    this.limiter = limiter;
    this.evidence = evidence;
    this.logger = logger;
    this.config = config; // ratehawk config section
  }

  get isMock() {
    return this.transport.kind === 'mock';
  }

  /**
   * Execute one provider call with rate limiting and redacted, encrypted evidence.
   * Returns normalized result (never throws for provider-level errors).
   */
  async exec(endpoint, body, { mode = 'fail', attemptId = null, correlationId = null, operationKey = null, method = 'POST' } = {}) {
    await this.limiter.acquire(endpoint, { mode });
    const result = await this.transport.call(endpoint, body, { method });
    if (result.httpStatus === 429) this.limiter.penalize(endpoint, result.rateLimit?.retryAfter);
    try {
      await this.evidence?.recordTransaction({
        accountId: this.account.id, attemptId, operation: endpoint, operationKey, correlationId, request: body, result,
      });
    } catch (err) {
      this.logger?.error({ err, endpoint }, 'failed to record supplier transaction evidence');
    }
    this.logger?.info({
      provider: 'ratehawk', endpoint, account: this.account.alias, correlation_id: correlationId,
      http_status: result.httpStatus, provider_status: result.status, provider_error: result.error,
      transport_error: result.transportError, request_id: result.requestId, latency_ms: result.latencyMs,
    }, 'provider call');
    return result;
  }

  /** Search/HP style calls: provider errors become typed GatewayErrors with provider context. */
  ensureOk(result, code) {
    if (result.transportError) {
      throw Errors.provider(`${code}_TIMEOUT`, `Supplier ${result.transportError}`, providerInfo(result), 504);
    }
    if (result.httpStatus === 429) throw Errors.provider('SUPPLIER_RATE_LIMITED', 'Supplier rate limit', providerInfo(result), 429);
    if (result.httpStatus === 401 || result.httpStatus === 403 || result.error === 'incorrect_credentials') {
      throw Errors.provider('SUPPLIER_AUTH_FAILED', 'Supplier authentication failed', providerInfo(result), 502);
    }
    if (result.status !== 'ok' || result.error) {
      throw Errors.provider(`${code}_FAILED`, `Supplier error: ${result.error ?? result.status ?? 'unknown'}`, providerInfo(result), 502);
    }
    return result;
  }

  // ---- Search ----
  async searchByHotels(ctx, hids, opts = {}) {
    this.require('SearchByHotels');
    const r = await this.exec('search/serp/hotels', { ...toEtgQuery(ctx), hids }, opts);
    return this.ensureOk(r, 'SEARCH');
  }

  async searchByRegion(ctx, regionId, hotelsLimit, opts = {}) {
    this.require('SearchByRegion');
    const body = { ...toEtgQuery(ctx), region_id: regionId };
    if (hotelsLimit) body.hotels_limit = hotelsLimit;
    return this.ensureOk(await this.exec('search/serp/region', body, opts), 'SEARCH');
  }

  async searchByGeo(ctx, { latitude, longitude, radius, hotelsLimit }, opts = {}) {
    this.require('SearchByGeo');
    const body = { ...toEtgQuery(ctx), latitude, longitude, radius };
    if (hotelsLimit) body.hotels_limit = hotelsLimit;
    return this.ensureOk(await this.exec('search/serp/geo', body, opts), 'SEARCH');
  }

  async hotelAvailability(ctx, hid, opts = {}) {
    this.require('HotelAvailability');
    return this.ensureOk(await this.exec('search/hp', { ...toEtgQuery(ctx), hid }, opts), 'HOTEL_PAGE');
  }

  // ---- Prebook / booking (raw results; services classify) ----
  async prebook(hash, priceIncreasePercent, opts = {}) {
    this.require('Prebook');
    return this.exec('hotel/prebook', { hash, price_increase_percent: priceIncreasePercent }, opts);
  }

  async prepareBooking({ bookHash, partnerOrderId, language, userIp }, opts = {}) {
    this.require('PrepareBooking');
    return this.exec('hotel/order/booking/form', { book_hash: bookHash, partner_order_id: partnerOrderId, language, user_ip: userIp }, { mode: 'wait', ...opts });
  }

  async commitBooking(body, opts = {}) {
    this.require('CommitBooking');
    return this.exec('hotel/order/booking/finish', body, { mode: 'wait', ...opts });
  }

  async getStatus(partnerOrderId, opts = {}) {
    this.require('GetStatus');
    return this.exec('hotel/order/booking/finish/status', { partner_order_id: partnerOrderId }, { mode: 'wait', ...opts });
  }

  async retrieveOrders(partnerOrderIds, { language = this.config.language, pageSize = 10, page = 1, ...opts } = {}) {
    this.require('RetrieveOrder');
    return this.exec('hotel/order/info', {
      ordering: { ordering_type: 'desc', ordering_by: 'created_at' },
      pagination: { page_number: page, page_size: Math.min(pageSize, 50) },
      search: { partner_order_ids: partnerOrderIds },
      language,
    }, { mode: 'wait', ...opts });
  }

  async cancel(partnerOrderId, opts = {}) {
    this.require('Cancel');
    return this.exec('hotel/order/cancel', { partner_order_id: partnerOrderId }, { mode: 'wait', ...opts });
  }

  // ---- Catalogue ----
  async regionDump(opts = {}) {
    this.require('SyncCatalogue');
    return this.ensureOk(await this.exec('hotel/region/dump', {}, { mode: 'wait', ...opts }), 'DUMP');
  }

  async hotelDump({ language, inventory }, opts = {}) {
    this.require('SyncCatalogue');
    return this.ensureOk(await this.exec('hotel/info/dump', { language, inventory }, { mode: 'wait', ...opts }), 'DUMP');
  }

  async incrementalDump({ language, inventory }, opts = {}) {
    this.require('SyncCatalogue');
    return this.ensureOk(await this.exec('hotel/info/incremental_dump', { language, inventory }, { mode: 'wait', ...opts }), 'DUMP');
  }

  async hotelInfo(hid, language, opts = {}) {
    this.require('SyncCatalogue');
    return this.ensureOk(await this.exec('hotel/info', { hid, language }, { mode: 'wait', ...opts }), 'HOTEL_INFO');
  }

  async download(url) {
    return this.transport.download(url);
  }

  async overview(opts = {}) {
    return this.ensureOk(await this.exec('overview', undefined, { method: 'GET', ...opts }), 'OVERVIEW');
  }
}

export function providerInfo(r) {
  return {
    http_status: r.httpStatus ?? null,
    status: r.status ?? null,
    error: r.error ?? null,
    transport_error: r.transportError ?? null,
    request_id: r.requestId ?? null,
  };
}
