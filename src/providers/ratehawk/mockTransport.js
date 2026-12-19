// ⚠ MOCK RateHawk simulator — LOCAL ONLY (config refuses it outside SUPPLIER_ENVIRONMENT=local).
// Deterministic approximation of ETG sandbox behaviour for unit/contract/fault tests.
// Content served here is labelled data_source="mock", is_official=false and must never be
// presented to reviewers as official catalogue data.
import { Readable } from 'node:stream';
import crypto from 'node:crypto';

const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const dec = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
const money = (minor) => (Number(minor) / 100).toFixed(2);

const RG_DELUXE = { balcony: 0, bathroom: 2, bedding: 3, bedrooms: 0, capacity: 2, class: 5, club: 0, family: 0, floor: 0, quality: 0, sex: 0, view: 0 };
const RG_SUITE = { balcony: 0, bathroom: 2, bedding: 3, bedrooms: 1, capacity: 3, class: 6, club: 0, family: 0, floor: 0, quality: 0, sex: 0, view: 1 };

export const MOCK_HOTELS = {
  10004834: {
    hid: 10004834,
    id: 'conrad_los_angeles',
    name: 'Conrad Los Angeles',
    address: '100 South Grand Avenue, Los Angeles',
    region: { id: 2011, name: 'Los Angeles', country_code: 'US' },
    star_rating: 5,
    check_in_time: '15:00:00',
    check_out_time: '12:00:00',
    latitude: 34.0553,
    longitude: -118.2497,
    metapolicy_struct: {
      deposit: [], children: [], extra_bed: [], internet: [{ inclusion: 'included', internet_type: 'wifi', work_area: 'everywhere' }],
      parking: [{ inclusion: 'not_included', price: '65.00', currency: 'USD', price_unit: 'per_room_per_night', territory_type: 'on_site' }],
      pets: [], shuttle: [], meal: [], add_fee: [], check_in_check_out: [], children_meal: [], cot: [], no_show: null, visa: null,
    },
    metapolicy_extra_info: 'Mock extra info. Replace with official dump content.',
    description_struct: [{ title: 'Location', paragraphs: ['Mock description for local testing.'] }],
    amenity_groups: [{ group_name: 'General', amenities: ['Air conditioning', 'Elevator'] }],
    images_ext: [{ url: 'https://cdn.worldota.net/t/{size}/mock/10004834-1.jpeg', category_slug: 'exterior' }],
    room_groups: [
      { room_group_id: 101, name: 'Deluxe King Room', rg_ext: RG_DELUXE, images: ['https://cdn.worldota.net/t/{size}/mock/rg101.jpeg'], room_amenities: ['non-smoking', 'private-bathroom', 'window'] },
      { room_group_id: 102, name: 'One Bedroom Suite', rg_ext: RG_SUITE, images: ['https://cdn.worldota.net/t/{size}/mock/rg102.jpeg'], room_amenities: ['private-bathroom', 'smoking', 'non-smoking'] },
    ],
  },
  8819557: {
    hid: 8819557,
    id: 'mock_hotel_8819557',
    name: 'Sandbox Hotel 8819557 (MOCK — verify official name from dump)',
    address: 'Mock address',
    region: { id: 2011, name: 'Los Angeles', country_code: 'US' },
    star_rating: 4,
    check_in_time: null,
    check_out_time: null,
    metapolicy_struct: null,
    metapolicy_extra_info: null,
    description_struct: [],
    amenity_groups: [],
    images_ext: [],
    room_groups: [{ room_group_id: 201, name: 'Standard Double', rg_ext: RG_DELUXE, images: [], room_amenities: [] }],
  },
};

// Rate templates: net per room per night in USD minor units.
const RATE_TEMPLATES = {
  10004834: [
    { key: 'dlx-ro', room_name: 'Deluxe King Room (child meal not included)', rg_ext: RG_DELUXE, meal: 'nomeal', has_breakfast: false, no_child_meal: true, nightly: 5000, refundable: true },
    { key: 'dlx-bb', room_name: 'Deluxe King Room (breakfast included)', rg_ext: RG_DELUXE, meal: 'breakfast', has_breakfast: true, no_child_meal: false, nightly: 6000, refundable: false },
    { key: 'ste-ro', room_name: 'One Bedroom Suite', rg_ext: RG_SUITE, meal: 'nomeal', has_breakfast: false, no_child_meal: false, nightly: 9000, refundable: true },
  ],
  8819557: [
    { key: 'std-ro', room_name: 'Standard Double Room', rg_ext: RG_DELUXE, meal: 'nomeal', has_breakfast: false, no_child_meal: false, nightly: 4000, refundable: true, prebookIncreasePercent: 10 },
  ],
};

function nightsBetween(ci, co) {
  return Math.round((Date.parse(`${co}T00:00:00Z`) - Date.parse(`${ci}T00:00:00Z`)) / 86400000);
}

export class MockTransport {
  constructor({ now = () => Date.now() } = {}) {
    this.kind = 'mock';
    this.now = now;
    this.calls = [];
    this.injected = new Map(); // endpoint -> [result overrides]
    this.forms = new Map(); // partner_order_id -> form state
    this.orders = new Map(); // partner_order_id -> order
    this.infoLagCalls = 0;
    this.seq = 1000;
  }

  /** Queue a one-shot result override for an endpoint (fault injection). */
  inject(endpoint, result) {
    if (!this.injected.has(endpoint)) this.injected.set(endpoint, []);
    this.injected.get(endpoint).push(result);
  }

  count(endpoint) {
    return this.calls.filter((c) => c.endpoint === endpoint).length;
  }

  async call(endpoint, body = {}) {
    this.calls.push({ endpoint, body: structuredClone(body) });
    const requestId = `mock-${crypto.randomUUID()}`;
    const queue = this.injected.get(endpoint);
    if (queue?.length) {
      const o = queue.shift();
      return { endpoint, httpStatus: 200, status: 'error', error: null, data: null, requestId, latencyMs: 1, ...o };
    }
    try {
      const { data, error = null, status = error ? 'error' : 'ok', httpStatus = 200 } = this.handle(endpoint, body);
      return { endpoint, httpStatus, status, error, data, requestId, latencyMs: 1, raw: { data, error, status, debug: { request_id: requestId } } };
    } catch (e) {
      return { endpoint, httpStatus: 400, status: 'error', error: e.code ?? 'invalid_params', data: null, requestId, latencyMs: 1 };
    }
  }

  buildRates(hid, q) {
    const nights = nightsBetween(q.checkin, q.checkout);
    const rooms = q.guests.length;
    return (RATE_TEMPLATES[hid] ?? []).map((t, idx) => {
      const netMinor = t.nightly * nights * rooms;
      const currency = 'USD';
      const freeBefore = t.refundable ? `${q.checkin}T00:00:00` : null;
      const policies = t.refundable
        ? [
          { start_at: null, end_at: `${q.checkin}T00:00:00`, amount_charge: '0.00', amount_show: '0.00' },
          { start_at: `${q.checkin}T00:00:00`, end_at: null, amount_charge: money(netMinor), amount_show: money(netMinor) },
        ]
        : [{ start_at: null, end_at: null, amount_charge: money(netMinor), amount_show: money(netMinor) }];
      const state = { hid, idx, nights, rooms, guests: q.guests, netMinor, residency: q.residency, ci: q.checkin, co: q.checkout };
      return {
        book_hash: `h-${enc(state)}`,
        match_hash: `m-${hid}-${t.key}`,
        search_hash: `s-${hid}-${t.key}`,
        room_name: t.room_name,
        room_name_info: { original_rate_name: t.room_name },
        rg_ext: t.rg_ext,
        meal: t.meal,
        meal_data: { value: t.meal, has_breakfast: t.has_breakfast, no_child_meal: t.no_child_meal },
        amenities_data: hid === 10004834 && idx === 0 ? ['no-window'] : [],
        allotment: 5,
        is_package: false,
        daily_prices: Array.from({ length: nights }, () => money(t.nightly * rooms)),
        sell_price_limits: null,
        payment_options: {
          payment_types: [{
            type: 'deposit',
            amount: money(netMinor),
            currency_code: currency,
            show_amount: money(netMinor),
            show_currency_code: q.currency ?? currency,
            by: null,
            is_need_credit_card_data: false,
            is_need_cvc: false,
            tax_data: {
              taxes: hid === 10004834
                ? [
                  { name: 'city_tax', amount: money(1820 * rooms), currency_code: 'USD', included_by_supplier: false },
                  { name: 'occupancy_tax', amount: money(1456 * rooms), currency_code: 'USD', included_by_supplier: false },
                  { name: 'vat', amount: '5.00', currency_code: 'USD', included_by_supplier: true },
                ]
                : [],
            },
            cancellation_penalties: { free_cancellation_before: freeBefore, policies },
          }],
        },
      };
    });
  }

  handle(endpoint, b) {
    switch (endpoint) {
      case 'overview':
        return { data: { endpoints: Object.entries({ 'search/serp/hotels': 150, 'search/hp': 10, 'hotel/prebook': 30 }).map(([e, n]) => ({ endpoint: `api/b2b/v3/${e}/`, is_active: true, is_limited: true, requests_number: n, seconds_number: 60 })) } };
      case 'search/serp/hotels': {
        if (b.ids && b.hids) return { error: 'invalid_params' };
        const hotels = (b.hids ?? []).filter((h) => MOCK_HOTELS[h]).map((hid) => ({ hid, id: MOCK_HOTELS[hid].id, rates: this.buildRates(hid, b) }));
        return { data: { hotels, total_hotels: hotels.length } };
      }
      case 'search/serp/region': {
        const hotels = Object.values(MOCK_HOTELS).filter((h) => h.region.id === b.region_id).map((h) => ({ hid: h.hid, id: h.id, rates: this.buildRates(h.hid, b) }));
        return { data: { hotels, total_hotels: hotels.length } };
      }
      case 'search/serp/geo':
        return { data: { hotels: [], total_hotels: 0 } };
      case 'search/hp': {
        if (!MOCK_HOTELS[b.hid]) return { data: { hotels: [] } };
        return { data: { hotels: [{ hid: b.hid, id: MOCK_HOTELS[b.hid].id, rates: this.buildRates(b.hid, b) }] } };
      }
      case 'hotel/prebook': {
        if (typeof b.hash !== 'string' || !b.hash.startsWith('h-')) return { error: 'invalid_params' };
        const st = dec(b.hash.slice(2));
        const tpl = RATE_TEMPLATES[st.hid][st.idx];
        const q = { checkin: st.ci, checkout: st.co, guests: st.guests, residency: st.residency, currency: 'USD' };
        const [rate] = this.buildRates(st.hid, q).slice(st.idx, st.idx + 1);
        let changed = false;
        if (tpl.prebookIncreasePercent) {
          if ((b.price_increase_percent ?? 0) < tpl.prebookIncreasePercent) return { error: 'no_available_rates' }; // simulator approximation
          const newMinor = Math.round(st.netMinor * (100 + tpl.prebookIncreasePercent) / 100);
          rate.payment_options.payment_types[0].amount = money(newMinor);
          rate.payment_options.payment_types[0].show_amount = money(newMinor);
          st.netMinor = newMinor;
          changed = true;
        }
        rate.book_hash = `p-${enc(st)}`;
        return { data: { hotels: [{ hid: st.hid, id: MOCK_HOTELS[st.hid].id, rates: [rate] }], changes: { price_changed: changed }, total_hotels: 1 } };
      }
      case 'hotel/order/booking/form': {
        if (!b.book_hash?.startsWith('p-')) return { error: 'rate_not_found' };
        if (!b.partner_order_id || !b.user_ip) return { error: 'invalid_params' };
        if (this.forms.has(b.partner_order_id)) return { error: 'double_booking_form' };
        const st = dec(b.book_hash.slice(2));
        const orderId = ++this.seq;
        this.forms.set(b.partner_order_id, { st, orderId, finished: false, polls: 0 });
        return {
          data: {
            order_id: orderId, item_id: orderId + 500000, partner_order_id: b.partner_order_id, is_gender_specification_required: false,
            payment_types: [{ type: 'deposit', amount: money(st.netMinor), currency_code: 'USD', is_need_credit_card_data: false, is_need_cvc: false }],
            upsell_data: [],
          },
        };
      }
      case 'hotel/order/booking/finish': {
        const f = this.forms.get(b.partner?.partner_order_id);
        if (!f) return { error: 'order_not_found' };
        if (f.finished) return { error: 'duplicate_reservation' };
        if (b.rooms?.length !== f.st.rooms) return { error: 'invalid_params' };
        f.finished = true;
        f.finishBody = structuredClone(b);
        return { data: null };
      }
      case 'hotel/order/booking/finish/status': {
        const id = b.partner_order_id;
        const f = this.forms.get(id);
        if (!f || !f.finished) return { error: 'order_not_found' };
        f.polls += 1;
        const outcome = (suffix, final) => (f.polls <= 2 ? { error: 'unknown', data: { partner_order_id: id } } : final);
        if (id.endsWith('unknown_success')) return outcome('s', this.confirm(id, f));
        if (id.endsWith('unknown_soldout')) return outcome('s', { error: 'soldout', data: { partner_order_id: id } });
        if (id.endsWith('unknown_book_limit')) return outcome('s', { error: 'book_limit', data: { partner_order_id: id } });
        if (f.polls === 1) return { status: 'processing', data: { partner_order_id: id, percent: 50 } };
        return this.confirm(id, f);
      }
      case 'hotel/order/info': {
        if (this.infoLagCalls > 0) { this.infoLagCalls -= 1; return { data: { orders: [], total_orders: 0 } }; }
        const ids = b.search?.partner_order_ids ?? [];
        const orders = ids.map((id) => this.orders.get(id)).filter(Boolean);
        return { data: { orders, total_orders: orders.length, current_page_number: 1, total_pages: 1 } };
      }
      case 'hotel/order/cancel': {
        const o = this.orders.get(b.partner_order_id);
        if (!o) return { error: 'order_not_found' };
        if (o.status === 'cancelled') return { error: 'order_not_found' };
        o.status = 'cancelled';
        o.cancelled_at = new Date(this.now()).toISOString();
        return { data: { amount_payable: { amount: '0.00', currency_code: 'USD' }, amount_refunded: { amount: o.amount_sell.amount, currency_code: 'USD' }, amount_sell: o.amount_sell } };
      }
      case 'hotel/info': {
        const h = MOCK_HOTELS[b.hid];
        return h ? { data: structuredClone(h) } : { error: 'hotel_not_found' };
      }
      case 'hotel/info/dump':
        return { data: { url: 'mock://dump/hotels.jsonl', last_update: '2026-09-08T00:00:00Z' } };
      case 'hotel/info/incremental_dump':
        return { data: { url: 'mock://dump/incremental.jsonl', last_update: '2026-12-18T00:00:00Z' } };
      case 'hotel/region/dump':
        return { data: { url: 'mock://dump/regions.jsonl', last_update: '2024-08-30T00:00:00Z' } };
      default:
        return { error: 'endpoint_not_found', httpStatus: 404 };
    }
  }

  confirm(id, f) {
    if (!this.orders.has(id)) {
      this.orders.set(id, {
        order_id: f.orderId,
        partner_data: { order_id: id },
        status: 'completed',
        checkin_at: f.st.ci,
        checkout_at: f.st.co,
        created_at: new Date(this.now()).toISOString(),
        amount_sell: { amount: money(f.st.netMinor), currency_code: 'USD' },
        amount_payable: { amount: money(f.st.netMinor), currency_code: 'USD' },
        rooms_data: f.finishBody.rooms.map((r) => ({ guest_data: { guests: r.guests.map((g) => ({ is_child: g.is_child, age: g.age ?? null })) } })),
        cancellation_info: { free_cancellation_before: null, policies: [] },
        is_cancellable: true,
        hotel_data: { hid: f.st.hid },
      });
    }
    return { data: { partner_order_id: id, percent: 100 } };
  }

  async download(url) {
    let rows;
    if (url === 'mock://dump/hotels.jsonl' || url === 'mock://dump/incremental.jsonl') {
      rows = Object.values(MOCK_HOTELS).map((h) => JSON.stringify(h));
      if (url.includes('incremental')) rows = rows.slice(0, 1);
    } else if (url === 'mock://dump/regions.jsonl') {
      rows = [JSON.stringify({ id: 2011, name: { en: 'Los Angeles' }, type: 'City', country_code: 'US', iata: 'LAX' })];
    } else {
      throw new Error('Unknown mock dump');
    }
    return { stream: Readable.from([`${rows.join('\n')}\n`]), contentType: 'application/x-ndjson', contentLength: null, compressed: false };
  }
}
