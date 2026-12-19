// Canonical search context and validation invariants (handover §03 "Validation invariants").
// Rooms are ordered; children ages are kept per room and never flattened or redistributed.
import { Errors } from './errors.js';
import { normalizeResidency } from './countries.js';
import { normalizeCurrency } from './money.js';
import { sha256Hex, canonicalJson } from '../security/canonical.js';

export const LIMITS = {
  maxRooms: 9,
  minAdults: 1,
  maxAdults: 6,
  maxChildren: 4,
  minChildAge: 0,
  maxChildAge: 17,
  minNights: 1,
  maxNights: 30,
  maxDaysAhead: 730,
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseDate(value, field) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) throw Errors.validation(`${field} must be YYYY-MM-DD`, { field });
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw Errors.validation(`${field} is not a valid date`, { field });
  }
  return d;
}

/**
 * Validate dates. Hotel-local "today" is unknown here, so one day of tolerance is allowed
 * behind UTC today (the provider enforces the exact local rule).
 */
export function validateStay(checkin, checkout, now = new Date()) {
  const ci = parseDate(checkin, 'checkin');
  const co = parseDate(checkout, 'checkout');
  const day = 86400000;
  const nights = Math.round((co - ci) / day);
  if (nights < LIMITS.minNights) throw Errors.validation('checkout must be strictly after checkin', { field: 'checkout' });
  if (nights > LIMITS.maxNights) throw Errors.validation(`stay must be at most ${LIMITS.maxNights} nights`, { field: 'checkout' });
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (ci.getTime() < todayUtc - day) throw Errors.validation('checkin is in the past', { field: 'checkin' });
  if (ci.getTime() > todayUtc + LIMITS.maxDaysAhead * day) {
    throw Errors.validation(`checkin must be within ${LIMITS.maxDaysAhead} days`, { field: 'checkin' });
  }
  return { checkin, checkout, nights };
}

/** Accepts internal shape rooms[{adults, children_ages}] (or ETG shape {adults, children}). */
export function normalizeRooms(rooms) {
  if (!Array.isArray(rooms) || rooms.length === 0) throw Errors.validation('rooms must contain at least one room', { field: 'rooms' });
  if (rooms.length > LIMITS.maxRooms) throw Errors.validation(`at most ${LIMITS.maxRooms} rooms are allowed`, { field: 'rooms' });
  return rooms.map((room, i) => {
    const adults = room?.adults;
    const children = room?.children_ages ?? room?.children ?? [];
    if (!Number.isInteger(adults) || adults < LIMITS.minAdults || adults > LIMITS.maxAdults) {
      throw Errors.validation(`rooms[${i}].adults must be ${LIMITS.minAdults}-${LIMITS.maxAdults}`, { field: `rooms[${i}].adults` });
    }
    if (!Array.isArray(children) || children.length > LIMITS.maxChildren) {
      throw Errors.validation(`rooms[${i}] allows at most ${LIMITS.maxChildren} children`, { field: `rooms[${i}].children_ages` });
    }
    children.forEach((age, j) => {
      if (!Number.isInteger(age) || age < LIMITS.minChildAge || age > LIMITS.maxChildAge) {
        throw Errors.validation(`rooms[${i}].children_ages[${j}] must be an integer ${LIMITS.minChildAge}-${LIMITS.maxChildAge}`, {
          field: `rooms[${i}].children_ages[${j}]`,
        });
      }
    });
    return { adults, children: [...children] };
  });
}

/**
 * Build the canonical query used for every provider call in a context.
 * Returns { checkin, checkout, nights, residency, language, currency, guests, fingerprint }.
 */
export function buildSearchContext(input, { defaultLanguage = 'en', defaultCurrency = 'USD', now } = {}) {
  const stay = validateStay(input.checkin_date ?? input.checkin, input.checkout_date ?? input.checkout, now);
  const residency = normalizeResidency(input.residency ?? input.passport);
  const guests = normalizeRooms(input.rooms ?? input.guests);
  const language = (input.language ?? defaultLanguage).toLowerCase();
  if (!/^[a-z]{2}(-[a-z]{2})?$/.test(language)) throw Errors.validation('language is invalid', { field: 'language' });
  const currency = normalizeCurrency(input.currency ?? defaultCurrency);
  const ctx = { checkin: stay.checkin, checkout: stay.checkout, nights: stay.nights, residency, language, currency, guests };
  ctx.fingerprint = sha256Hex(canonicalJson({ ...ctx, nights: undefined }));
  return ctx;
}

/** Occupancy totals for a guests array. */
export function occupancyTotals(guests) {
  return {
    rooms: guests.length,
    adults: guests.reduce((a, r) => a + r.adults, 0),
    children: guests.reduce((a, r) => a + r.children.length, 0),
  };
}
