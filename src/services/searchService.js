// SERP (preview) and HP (live offers) orchestration. One HP per hotel open with the complete
// ordered occupancy; HP offers become private quotes referenced by opaque quote_token_id.
import crypto from 'node:crypto';
import { buildSearchContext, occupancyTotals } from '../domain/searchCriteria.js';
import { Errors } from '../domain/errors.js';
import { matchRoomGroup, mergeAmenities } from '../domain/rgExt.js';
import { normalizeHotels, publicOffer, rateIdentity } from '../providers/ratehawk/mapper.js';
import { json } from '../store/db.js';

const MAX_HIDS = 300;

function validateHids(hids) {
  if (!Array.isArray(hids) || hids.length === 0) throw Errors.validation('hids must be a non-empty array', { field: 'hids' });
  if (hids.length > MAX_HIDS) throw Errors.validation(`at most ${MAX_HIDS} hids per request`, { field: 'hids' });
  const out = hids.map((h) => (typeof h === 'string' && /^\d+$/.test(h) ? Number(h) : h));
  if (!out.every((h) => Number.isSafeInteger(h) && h > 0)) throw Errors.validation('hids must be positive integers', { field: 'hids' });
  return [...new Set(out)];
}

export class SearchService {
  constructor({ db, registry, cipher, clock, config }) {
    this.db = db;
    this.registry = registry;
    this.cipher = cipher;
    this.clock = clock;
    this.config = config;
  }

  context(input, adapter) {
    return buildSearchContext(input, {
      defaultLanguage: adapter.config.language,
      defaultCurrency: adapter.config.currency,
      now: new Date(this.clock.now()),
    });
  }

  serializeContext(ctx) {
    return {
      checkin_date: ctx.checkin,
      checkout_date: ctx.checkout,
      nights: ctx.nights,
      residency: ctx.residency,
      language: ctx.language,
      currency: ctx.currency,
      rooms: ctx.guests.map((g) => ({ adults: g.adults, children_ages: g.children })),
      occupancy: occupancyTotals(ctx.guests),
      query_fingerprint: ctx.fingerprint,
    };
  }

  serpResponse(ctx, result, adapter) {
    const hotels = normalizeHotels(result.data, { allowedPaymentTypes: ['deposit'] });
    return {
      preview: true, // SERP is a preview; HP is the source of live sellable offers
      context: this.serializeContext(ctx),
      hotels: hotels.map((h) => ({
        hid: h.hid,
        offers: h.offers.map((o) => ({ ...publicOffer(o), _hashes: { book_hash: o._private.book_hash ?? null, match_hash: o._private.match_hash ?? null } })),
        counts: h.counts,
      })),
      diagnostics: {
        provider_request_id: result.requestId,
        provider_hotels: result.data?.hotels?.length ?? 0,
        normalized_hotels: hotels.length,
        supplier_account: adapter.account.alias,
      },
    };
  }

  async searchHotels(input, { correlationId } = {}) {
    const adapter = this.registry.resolve(input);
    const ctx = this.context(input, adapter);
    const hids = validateHids(input.hids);
    const result = await adapter.searchByHotels(ctx, hids, { correlationId });
    return this.serpResponse(ctx, result, adapter);
  }

  async searchRegion(input, { correlationId } = {}) {
    const adapter = this.registry.resolve(input);
    const ctx = this.context(input, adapter);
    if (!Number.isSafeInteger(input.region_id) || input.region_id <= 0) {
      throw Errors.validation('region_id must be a numeric ETG region id (not a city name)', { field: 'region_id' });
    }
    const limit = input.hotels_limit ?? undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) throw Errors.validation('hotels_limit must be 1-500');
    const result = await adapter.searchByRegion(ctx, input.region_id, limit, { correlationId });
    return this.serpResponse(ctx, result, adapter);
  }

  async searchGeo(input, { correlationId } = {}) {
    const adapter = this.registry.resolve(input);
    const ctx = this.context(input, adapter);
    const { latitude, longitude, radius } = input;
    if (typeof latitude !== 'number' || latitude < -90 || latitude > 90) throw Errors.validation('latitude invalid');
    if (typeof longitude !== 'number' || longitude < -180 || longitude > 180) throw Errors.validation('longitude invalid');
    if (!Number.isInteger(radius) || radius < 1 || radius > 70000) throw Errors.validation('radius must be 1-70000 metres');
    const result = await adapter.searchByGeo(ctx, { latitude, longitude, radius, hotelsLimit: input.hotels_limit }, { correlationId });
    return this.serpResponse(ctx, result, adapter);
  }

  /** Exactly ONE provider HP call for the selected hotel and full occupancy. */
  async availability(input, { correlationId } = {}) {
    const adapter = this.registry.resolve(input);
    const ctx = this.context(input, adapter);
    const hid = typeof input.hid === 'string' && /^\d+$/.test(input.hid) ? Number(input.hid) : input.hid;
    if (!Number.isSafeInteger(hid) || hid <= 0) throw Errors.validation('hid must be a positive integer', { field: 'hid' });

    const result = await adapter.hotelAvailability(ctx, hid, { correlationId });
    const [hotel] = normalizeHotels(result.data, { allowedPaymentTypes: ['deposit'] });
    const catalogue = await this.catalogueFor(adapter.account.id, hid, ctx.language);
    const expiresAt = new Date(this.clock.now() + this.config.lifecycle.quoteTtlSeconds * 1000);
    const offers = [];

    if (hotel) {
      const rows = [];
      for (const offer of hotel.offers) {
        const mapping = this.mapRoom(offer, catalogue?.rooms ?? []);
        const enriched = { ...offer, room_mapping: mapping };
        const id = crypto.randomUUID();
        if (offer.eligible && offer._private.book_hash) {
          rows.push({
            id,
            account_id: adapter.account.id,
            stage: 'hp',
            status: 'available',
            owner_fingerprint: input.owner_fingerprint ?? null,
            query_fingerprint: ctx.fingerprint,
            core_correlation_id: correlationId ?? null,
            hid,
            checkin: ctx.checkin,
            checkout: ctx.checkout,
            residency: ctx.residency,
            language: ctx.language,
            occupancy: JSON.stringify(ctx.guests),
            offer: JSON.stringify({ ...publicOffer(enriched), match_hash: offer._private.match_hash ?? null }),
            book_hash_enc: this.cipher.encrypt(offer._private.book_hash),
            rate_identity: rateIdentity(offer),
            terms_fingerprint: offer.terms_fingerprint,
            net_amount_minor: offer.net?.amount_minor ?? null,
            currency: offer.net?.currency ?? null,
            selling_min_minor: offer.sell_price_limits?.min_minor ?? null,
            selling_max_minor: offer.sell_price_limits?.max_minor ?? null,
            limits_currency: offer.sell_price_limits?.currency ?? null,
            expires_at: expiresAt,
          });
        }
        offers.push({
          quote_token_id: offer.eligible ? id : null, ...publicOffer(enriched), expires_at: offer.eligible ? expiresAt.toISOString() : null,
          _hashes: { book_hash: offer._private.book_hash ?? null, match_hash: offer._private.match_hash ?? null },
        });
      }
      if (rows.length) await this.db.batchInsert('offer_quotes', rows, 100);
    }

    return {
      context: this.serializeContext(ctx),
      hid,
      hotel: catalogue?.hotel ?? null,
      offers,
      diagnostics: {
        provider_request_id: result.requestId,
        provider_rates: hotel?.counts.provider_rates ?? 0,
        eligible_rates: hotel?.counts.eligible ?? 0,
        ineligible: offers.filter((o) => !o.eligible).map((o) => ({ room_name: o.room_name, reasons: o.ineligible_reasons })),
        supplier_account: adapter.account.alias,
      },
    };
  }

  mapRoom(offer, rooms) {
    const m = matchRoomGroup(offer.rg_ext, rooms);
    if (m.status !== 'exact') {
      // Honest fallback: rate room_name only, no borrowed images/amenities.
      return { status: m.status, external_room_id: null, room_group_name: null, images: [], amenities: offer.amenities };
    }
    return {
      status: 'exact',
      external_room_id: m.room.external_room_id,
      room_group_name: m.room.room_name,
      images: m.room.images ?? [],
      amenities: mergeAmenities(offer.amenities, m.room.room_amenities ?? []),
    };
  }

  async catalogueFor(accountId, hid, language) {
    const h = await this.db('supplier_hotels').where({ account_id: accountId, hid, language }).first()
      ?? await this.db('supplier_hotels').where({ account_id: accountId, hid }).first();
    if (!h) return null;
    const rooms = await this.db('supplier_rooms').where({ hotel_id: h.id });
    return {
      hotel: {
        hid: Number(h.hid),
        name: h.name,
        address: h.address,
        city: h.city,
        country_code: h.country_code,
        star_rating: h.star_rating,
        check_in_time: h.check_in_time, // null => "see property"; never invented
        check_out_time: h.check_out_time,
        metapolicy_struct: json(h.metapolicy_struct),
        metapolicy_extra_info: h.metapolicy_extra_info,
        data_source: h.data_source,
        is_official: Boolean(h.is_official),
        generation_id: h.last_run_id ? Number(h.last_run_id) : null,
      },
      rooms: rooms.map((r) => ({
        external_room_id: r.external_room_id,
        room_name: r.room_name,
        rg_ext_signature: r.rg_ext_signature,
        images: json(r.images),
        room_amenities: json(r.room_amenities),
      })),
    };
  }
}
