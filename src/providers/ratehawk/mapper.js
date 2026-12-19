// RateHawk (ETG) <-> canonical DTO mapping. Pure functions, no I/O.
import { parseDecimal, minorToJson, sumMinor } from '../../domain/money.js';
import { rgExtSignature } from '../../domain/rgExt.js';
import { canonicalJson, sha256Hex } from '../../security/canonical.js';

/** Internal search context -> ETG request body fragment. */
export function toEtgQuery(ctx) {
  return {
    checkin: ctx.checkin,
    checkout: ctx.checkout,
    residency: ctx.residency,
    language: ctx.language,
    currency: ctx.currency,
    guests: ctx.guests.map((g) => ({ adults: g.adults, children: [...g.children] })),
  };
}

function utcIso(value) {
  if (!value) return null;
  // ETG timestamps are UTC; preserve original string and add explicit zone when absent.
  const s = String(value);
  const withZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}Z`;
  const d = new Date(withZone);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function normalizeTaxes(taxData) {
  const taxes = (taxData?.taxes ?? []).map((t) => {
    const parsed = t.amount != null && t.currency_code ? parseDecimal(t.amount, t.currency_code, { rounding: 'half_up' }) : null;
    return {
      name: t.name ?? null,
      amount: t.amount ?? null,
      amount_minor: parsed ? minorToJson(parsed.minor) : null,
      currency: t.currency_code ? String(t.currency_code).toUpperCase() : null,
      included_by_supplier: t.included_by_supplier === true,
    };
  });
  // Property-payable totals per currency (not included by supplier). Each source instance counted once.
  const payable = {};
  for (const t of taxes) {
    if (t.included_by_supplier || t.amount_minor === null || !t.currency) continue;
    payable[t.currency] = (payable[t.currency] ?? 0n) + BigInt(t.amount_minor);
  }
  return {
    taxes,
    property_payable_totals: Object.entries(payable).map(([currency, minor]) => ({ currency, amount_minor: minorToJson(minor) })),
  };
}

export function normalizeCancellation(pen, currency, showCurrency) {
  if (!pen) return { free_cancellation_before: null, is_refundable: false, policies: [] };
  const policies = (pen.policies ?? []).map((p) => ({
    start_at: utcIso(p.start_at),
    end_at: utcIso(p.end_at),
    start_at_raw: p.start_at ?? null,
    end_at_raw: p.end_at ?? null,
    amount_charge: p.amount_charge ?? null,
    amount_charge_minor: p.amount_charge != null ? minorToJson(parseDecimal(p.amount_charge, currency).minor) : null,
    currency,
    amount_show: p.amount_show ?? null,
    amount_show_minor: p.amount_show != null && showCurrency ? minorToJson(parseDecimal(p.amount_show, showCurrency).minor) : null,
    show_currency: showCurrency ?? null,
  }));
  const free = utcIso(pen.free_cancellation_before);
  return {
    free_cancellation_before: free, // null => NO free cancellation
    free_cancellation_before_raw: pen.free_cancellation_before ?? null,
    is_refundable: free !== null,
    timezone: 'UTC',
    policies,
  };
}

/** Choose the account-supported payment type (default: deposit = RR B2B settlement route). */
export function selectPaymentType(rate, allowedTypes = ['deposit']) {
  const types = rate?.payment_options?.payment_types ?? [];
  for (const allowed of allowedTypes) {
    const pt = types.find((t) => t.type === allowed);
    if (pt) return pt;
  }
  return null;
}

/**
 * Normalize one ETG rate into the canonical offer (internal). Includes private fields
 * (book_hash) which are stored encrypted and NEVER returned to Core in clear.
 */
export function normalizeRate(rate, { hid, externalHotelId, allowedPaymentTypes } = {}) {
  const reasons = [];
  const pt = selectPaymentType(rate, allowedPaymentTypes);
  if (!pt) reasons.push('no_supported_payment_type');
  const currency = pt?.currency_code ? String(pt.currency_code).toUpperCase() : null;
  const showCurrency = pt?.show_currency_code ? String(pt.show_currency_code).toUpperCase() : null;
  const net = pt && currency ? parseDecimal(pt.amount, currency) : null;
  const show = pt && showCurrency && pt.show_amount != null ? parseDecimal(pt.show_amount, showCurrency) : null;
  if (pt && !net) reasons.push('missing_amount');
  const limits = rate.sell_price_limits ?? null;
  const limitCurrency = showCurrency ?? currency;
  const minSell = limits?.min_price != null && limitCurrency ? parseDecimal(limits.min_price, limitCurrency) : null;
  const maxSell = limits?.max_price != null && limitCurrency ? parseDecimal(limits.max_price, limitCurrency) : null;
  const rg = rgExtSignature(rate.rg_ext);
  const taxes = normalizeTaxes(pt?.tax_data);
  const cancellation = normalizeCancellation(pt?.cancellation_penalties, currency, showCurrency);
  const meal = {
    value: rate.meal_data?.value ?? rate.meal ?? null,
    has_breakfast: rate.meal_data?.has_breakfast ?? null,
    no_child_meal: rate.meal_data?.no_child_meal ?? null,
  };

  const offer = {
    hid: hid ?? null,
    external_hotel_id: externalHotelId ?? (hid != null ? String(hid) : null),
    room_name: rate.room_name ?? null,
    original_rate_name: rate.room_name_info?.original_rate_name ?? null,
    rg_ext: rate.rg_ext ?? null,
    rg_ext_signature: rg.signature,
    meal,
    meal_verification_status: meal.value ? 'provider_value' : 'unspecified',
    amenities: Array.isArray(rate.amenities_data) ? rate.amenities_data : [],
    allotment: Number.isInteger(rate.allotment) ? rate.allotment : null,
    is_package: rate.is_package === true,
    payment_type: pt?.type ?? null,
    net: net ? { amount: net.raw, amount_minor: minorToJson(net.minor), currency, rounded: net.rounded } : null,
    show: show ? { amount: show.raw, amount_minor: minorToJson(show.minor), currency: showCurrency } : null,
    sell_price_limits: limits ? {
      currency: limitCurrency,
      min_minor: minSell ? minorToJson(minSell.minor) : null,
      max_minor: maxSell ? minorToJson(maxSell.minor) : null,
    } : null,
    taxes,
    cancellation,
    // daily_prices are informational only; NEVER used as the total.
    daily_prices: Array.isArray(rate.daily_prices) ? rate.daily_prices : [],
    eligible: reasons.length === 0,
    ineligible_reasons: reasons,
    _private: { book_hash: rate.book_hash ?? null, match_hash: rate.match_hash ?? null, search_hash: rate.search_hash ?? null },
  };
  offer.terms_fingerprint = termsFingerprint(offer);
  return offer;
}

/** Fingerprint of material, non-price terms (used to detect condition changes at prebook). */
export function termsFingerprint(o) {
  return sha256Hex(canonicalJson({
    room_name: o.room_name,
    rg: o.rg_ext_signature,
    meal: o.meal?.value,
    no_child_meal: o.meal?.no_child_meal,
    payment_type: o.payment_type,
    free: o.cancellation?.free_cancellation_before,
    policies: (o.cancellation?.policies ?? []).map((p) => [p.start_at, p.end_at, p.amount_charge_minor]),
    taxes: (o.taxes?.taxes ?? []).map((t) => [t.name, t.amount_minor, t.currency, t.included_by_supplier]),
  }));
}

/** Identity of a rate independent of price and cancellation (to locate the same room at prebook). */
export function rateIdentity(o) {
  return sha256Hex(canonicalJson({ room_name: o.room_name, rg: o.rg_ext_signature, meal: o.meal?.value, payment_type: o.payment_type }));
}

export function normalizeHotels(data, opts) {
  return (data?.hotels ?? []).map((h) => {
    const offers = (h.rates ?? []).map((r) => normalizeRate(r, { ...opts, hid: h.hid, externalHotelId: h.id ?? null }));
    return {
      hid: h.hid ?? null,
      id: h.id ?? null,
      offers,
      counts: {
        provider_rates: offers.length,
        eligible: offers.filter((o) => o.eligible).length,
      },
    };
  });
}

/** Strip private fields before anything leaves the gateway. */
export function publicOffer(o) {
  const { _private, ...rest } = o;
  return rest;
}

export function totalNetMinor(offers) {
  return sumMinor(offers.map((o) => o.net?.amount_minor ?? 0));
}
