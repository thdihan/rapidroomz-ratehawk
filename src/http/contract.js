// Laravel internal contract serializers (schema_version "v1").
// Shapes follow supplier-engine/ratehawk InternalSupplierGatewayController::serializeQuote / serializeAttempt,
// which Core's StandaloneRateHawkApiAdapter::mapOfferToDto / createBooking / pollBookingStatus consume.
import { contractState } from '../domain/lifecycle.js';
import { minorToJson } from '../domain/money.js';
import { json } from '../store/db.js';

export const SCHEMA_VERSION = 'v1';
export const SUPPLIER_CODE = 'ratehawk';

// Laravel RateHawkSearchAndPrebookService::VERIFIED_MEAL_CODES
const VERIFIED_MEAL_CODES = new Set(['nomeal', 'ro', 'room_only', 'breakfast', 'bb', 'half_board', 'hb', 'full_board', 'fb', 'all_inclusive', 'ai']);

export function ok(body = {}) {
  return { status: 'ok', schema_version: SCHEMA_VERSION, ...body };
}

const ymd = (d) => {
  if (!d) return null;
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
};
const iso = (d) => (d ? new Date(d).toISOString() : null);
/** Integer minor units as a JSON number (Core requires is_int); BigInt beyond 2^53 stays a string. */
const minor = (v) => (v === null || v === undefined ? null : minorToJson(v));

/** [{adults, children:[ages]}] -> Laravel occupancy_snapshot rows. */
export function occupancySnapshot(guests) {
  return guests.map((g, i) => {
    const ages = [...(g.children ?? g.children_ages ?? [])].map(Number);
    return { room_index: i + 1, adults: g.adults, children: ages.length, children_ages: ages };
  });
}

function ratePlanName(offer, mealCode) {
  const meal = mealCode ? mealCode.replace(/[_-]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : null;
  const free = offer.cancellation?.free_cancellation_before;
  const cancel = free ? `Free Cancellation until ${String(free).slice(0, 10)}` : 'Non-Refundable';
  const pay = offer.payment_type === 'hotel' ? 'Pay at Property' : offer.payment_type ? 'Online Prepayment' : null;
  const parts = [...new Set([meal, cancel, pay].filter(Boolean))];
  return parts.length ? parts.join(' · ') : 'Partner Rate';
}

/**
 * One offer in Laravel serializeQuote() shape. `offer` is the gateway's normalized offer (mapper.normalizeRate).
 * Hashes are included under `extensions` because Core's adapter requires `extensions.book_hash` (and checks the
 * "p-" prefix after prebook). Core never calls ETG directly; the hash has no use without the gateway's API key.
 */
export function offerContract({ offer, quoteTokenId, expiresAt, hid, checkin, checkout, residency, guests, environment, bookHash, matchHash }) {
  const currency = offer.net?.currency ?? null;
  const limits = offer.sell_price_limits;
  const limitsUsable = limits && limits.currency === currency;
  const mealCode = offer.meal?.value ? String(offer.meal.value).toLowerCase() : null;
  const snapshot = occupancySnapshot(guests);
  const mapping = offer.room_mapping ?? {};
  return {
    quote_token_id: quoteTokenId ?? null,
    supplier_code: SUPPLIER_CODE,
    environment,
    hid: hid === null || hid === undefined ? null : Number(hid),
    external_hotel_id: offer.external_hotel_id ?? (hid === null || hid === undefined ? null : String(hid)),
    checkin_date: ymd(checkin),
    checkout_date: ymd(checkout),
    residency: residency ? String(residency).toLowerCase() : null,
    currency,
    rooms_count: snapshot.length,
    adults: snapshot.reduce((n, r) => n + r.adults, 0),
    children: snapshot.reduce((n, r) => n + r.children, 0),
    occupancy_snapshot: snapshot,
    allotment: offer.allotment ?? null,
    room_name: offer.room_name ?? 'Room',
    rg_ext: offer.rg_ext ?? null,
    rg_ext_signature: offer.rg_ext_signature ?? null,
    room_mapping_status: mapping.status ?? null,
    room_images: mapping.images ?? [],
    room_amenities: mapping.amenities ?? offer.amenities ?? [],
    rate_plan_name: ratePlanName(offer, mealCode),
    meal_code: mealCode,
    meal_verification_status: mealCode && VERIFIED_MEAL_CODES.has(mealCode) ? 'verified' : 'unverified',
    net_amount_minor: offer.net ? minor(offer.net.amount_minor) : null,
    selling_min_minor: limitsUsable ? minor(limits.min_minor) : null,
    selling_max_minor: limitsUsable ? minor(limits.max_minor) : null,
    taxes_snapshot: (offer.taxes?.taxes ?? []).map((t) => ({
      name: t.name, amount: t.amount, amount_minor: t.amount_minor, currency_code: t.currency, included_by_supplier: t.included_by_supplier,
    })),
    property_payable_totals: offer.taxes?.property_payable_totals ?? [],
    cancellation_policies: (offer.cancellation?.policies ?? []).map((p) => ({
      start_at: p.start_at, end_at: p.end_at, amount_charge: p.amount_charge, amount_charge_minor: p.amount_charge_minor,
      amount_show: p.amount_show, currency: p.currency,
    })),
    free_cancellation_before: offer.cancellation?.free_cancellation_before ?? null,
    is_refundable: offer.cancellation ? Boolean(offer.cancellation.is_refundable) : null,
    payment_type: offer.payment_type ?? 'deposit',
    expires_at: expiresAt ? iso(expiresAt) : null,
    extensions: { book_hash: bookHash ?? null, match_hash: matchHash ?? null },
  };
}

/** Offer contract for a stored offer_quotes row. */
export function quoteContract(row, { environment, cipher }) {
  const offer = json(row.offer);
  return offerContract({
    offer,
    quoteTokenId: row.id,
    expiresAt: row.expires_at,
    hid: row.hid,
    checkin: row.checkin,
    checkout: row.checkout,
    residency: row.residency,
    guests: json(row.occupancy),
    environment,
    bookHash: cipher.decrypt(row.book_hash_enc),
    matchHash: offer.match_hash ?? null,
  });
}

function providerResponse(tx) {
  if (!tx) return null;
  return {
    status: tx.provider_status ?? (tx.transport_error ? 'transport_error' : null),
    error: tx.provider_error ?? null,
    debug: { request_id: tx.provider_request_id ?? null },
  };
}

/**
 * Laravel serializeAttempt() shape. `transactions` are this attempt's supplier_transactions rows (ordered by id);
 * they provide the sanitized provider evidence Core's certification validators read.
 */
export function attemptContract(a, { transactions = [] } = {}) {
  const finish = transactions.filter((t) => t.operation === 'hotel/order/booking/finish').at(-1);
  const statuses = transactions.filter((t) => t.operation === 'hotel/order/booking/finish/status');
  const terminalState = ['CONFIRMED', 'REJECTED', 'CANCELLATION_REQUESTED', 'CANCELLED', 'CANCELLATION_UNKNOWN'].includes(a.state);
  const confirmed = ['CONFIRMED', 'CANCELLATION_REQUESTED', 'CANCELLED', 'CANCELLATION_UNKNOWN'].includes(a.state);
  let terminal = null;
  if (terminalState && statuses.length) {
    terminal = confirmed ? [...statuses].reverse().find((t) => t.provider_status === 'ok') : statuses.at(-1);
  }
  const evidence = json(a.evidence) ?? {};
  return {
    attempt_reference: a.attempt_reference,
    partner_order_id: a.requested_partner_order_id ?? a.partner_order_id,
    provider_partner_order_id: a.partner_order_id,
    supplier_order_id: a.supplier_order_id,
    core_correlation_id: a.core_correlation_id,
    core_attempt_reference: a.core_attempt_reference,
    state: contractState(a.state),
    gateway_state: a.state,
    version: a.version,
    poll_attempts: Number(a.poll_attempts ?? 0),
    form_attempts: Number(a.form_attempts ?? 0),
    provider_status: terminal?.provider_status ?? a.provider_status ?? null,
    last_request_id: terminal?.provider_request_id ?? a.last_request_id ?? null,
    currency: a.currency,
    net_amount_minor: minor(a.net_amount_minor),
    verified_liability_minor: minor(a.verified_liability_minor),
    cancellation_penalty_minor: minor(a.cancellation_penalty_minor),
    liability_verification_status: a.liability_verification_status,
    last_error_code: a.last_error_code,
    finish_dispatched_at: iso(a.finish_dispatched_at),
    polling_deadline_at: iso(a.status_deadline_at),
    confirmed_at: iso(a.confirmed_at),
    created_at: iso(a.created_at),
    updated_at: iso(a.updated_at),
    order_info: evidence.order_info ?? null,
    evidence: {
      first_status_response: providerResponse(statuses[0]),
      terminal_status_response: providerResponse(terminal),
      latest_status_response: providerResponse(statuses.at(-1)),
      finish_response: providerResponse(finish),
      finish_status_response: providerResponse(statuses.at(-1)),
    },
  };
}

/** Laravel event envelope for POST /internal/v1/events/supplier (OutboxDeliveryService). */
export function eventEnvelope({ eventId, eventType, attempt, account, environment, occurredAt }) {
  return {
    event_id: eventId,
    schema_version: SCHEMA_VERSION,
    event_type: eventType,
    supplier_code: account.supplier_code ?? SUPPLIER_CODE,
    supplier_account: account.alias,
    environment,
    standalone_attempt_reference: attempt.attempt_reference,
    core_correlation_id: attempt.core_correlation_id ?? null,
    state_version: attempt.version,
    occurred_at: occurredAt,
    payload: {
      attempt_reference: attempt.attempt_reference,
      partner_order_id: attempt.requested_partner_order_id ?? attempt.partner_order_id,
      provider_partner_order_id: attempt.partner_order_id,
      supplier_order_id: attempt.supplier_order_id,
      core_correlation_id: attempt.core_correlation_id,
      state: contractState(attempt.state),
      error_code: attempt.last_error_code ?? null,
      currency: attempt.currency,
      net_amount_minor: minor(attempt.net_amount_minor),
      verified_liability_minor: minor(attempt.verified_liability_minor),
      cancellation_penalty_minor: minor(attempt.cancellation_penalty_minor),
      liability_verification_status: attempt.liability_verification_status,
    },
  };
}
