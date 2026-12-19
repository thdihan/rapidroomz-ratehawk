// Exact money handling: integer minor units (BigInt) + ISO 4217 currency.
// Provider decimal strings are parsed textually; binary floating point is never used for money.
import { Errors } from './errors.js';

const EXPONENT_OVERRIDES = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0,
  VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

export function currencyExponent(currency) {
  const c = normalizeCurrency(currency);
  return EXPONENT_OVERRIDES[c] ?? 2;
}

export function normalizeCurrency(currency) {
  if (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) {
    throw Errors.validation(`Invalid currency code: ${currency}`);
  }
  return currency.toUpperCase();
}

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

/**
 * Parse a decimal string (e.g. "117.65") into minor units.
 * If the provider sends more precision than the currency exponent, the value is rounded
 * according to `rounding` ('ceil' | 'floor' | 'half_up' | 'exact') and `rounded` is reported.
 * Returns { minor: BigInt, currency, raw, rounded }.
 */
export function parseDecimal(raw, currency, { rounding = 'ceil' } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  const s = typeof raw === 'number' ? numberToPlainString(raw) : String(raw).trim();
  if (!DECIMAL_RE.test(s)) throw Errors.validation(`Invalid decimal amount: ${raw}`);
  const cur = normalizeCurrency(currency);
  const exp = currencyExponent(cur);
  const negative = s.startsWith('-');
  const [intPart, fracPart = ''] = (negative ? s.slice(1) : s).split('.');
  const kept = fracPart.slice(0, exp).padEnd(exp, '0');
  const dropped = fracPart.slice(exp);
  let minor = BigInt(intPart + kept);
  let rounded = false;
  if (dropped && /[1-9]/.test(dropped)) {
    rounded = true;
    if (rounding === 'exact') throw Errors.validation(`Amount ${raw} exceeds ${cur} precision`);
    const up = rounding === 'ceil' ? !negative
      : rounding === 'floor' ? negative
        : Number(dropped[0]) >= 5; // half_up (away from zero)
    if (up) minor += 1n;
  }
  if (negative) minor = -minor;
  return { minor, currency: cur, raw: s, rounded };
}

/** Avoid exponent notation when a provider (or test) passes a JS number. */
function numberToPlainString(n) {
  if (!Number.isFinite(n)) throw Errors.validation('Non-finite amount');
  return n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
}

export function formatMinor(minor, currency) {
  if (minor === null || minor === undefined) return null;
  const exp = currencyExponent(currency);
  const b = BigInt(minor);
  const neg = b < 0n;
  const abs = (neg ? -b : b).toString().padStart(exp + 1, '0');
  const out = exp === 0 ? abs : `${abs.slice(0, -exp)}.${abs.slice(-exp)}`;
  return neg ? `-${out}` : out;
}

/** JSON-safe representation of a minor amount (number when safe, string otherwise). null stays null. */
export function minorToJson(minor) {
  if (minor === null || minor === undefined) return null;
  const b = BigInt(minor);
  return b <= BigInt(Number.MAX_SAFE_INTEGER) && b >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(b) : b.toString();
}

export function sumMinor(values) {
  return values.reduce((acc, v) => acc + BigInt(v), 0n);
}

/** Integer comparison of two money values in the same currency. Throws on currency mismatch. */
export function compareMoney(a, b) {
  if (normalizeCurrency(a.currency) !== normalizeCurrency(b.currency)) {
    throw Errors.validation(`Currency mismatch: ${a.currency} vs ${b.currency}`);
  }
  const x = BigInt(a.minor);
  const y = BigInt(b.minor);
  return x === y ? 0 : x > y ? 1 : -1;
}
