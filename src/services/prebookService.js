// Prebook exactly once per rate selection (handover §03 "Prebook and quote acceptance").
// Same price + same terms => prebook_ok (no consent UI). Changes produce a distinct result and a
// consent fingerprint that Core must echo at commit. Duplicate calls replay the stored result.
import crypto from 'node:crypto';
import { Errors } from '../domain/errors.js';
import { compareMoney } from '../domain/money.js';
import { normalizeHotels, publicOffer, rateIdentity } from '../providers/ratehawk/mapper.js';
import { providerInfo } from '../providers/ratehawk/adapter.js';
import { canonicalJson, sha256Hex } from '../security/canonical.js';
import { json } from '../store/db.js';

const UNAVAILABLE_ERRORS = new Set(['no_available_rates', 'rate_not_found', 'hotel_not_found', 'sandbox_restriction', 'soldout']);

export class PrebookService {
  constructor({ db, registry, cipher, clock, config, quotes }) {
    this.db = db;
    this.registry = registry;
    this.cipher = cipher;
    this.clock = clock;
    this.config = config;
    this.quotes = quotes;
  }

  async prebook(input, { correlationId } = {}) {
    const pip = input.price_increase_percent ?? 0;
    if (!Number.isInteger(pip) || pip < 0) throw Errors.validation('price_increase_percent must be a non-negative integer');
    if (pip > this.config.ratehawk.maxPriceIncreasePercent) {
      throw Errors.validation(`price_increase_percent exceeds RR policy maximum (${this.config.ratehawk.maxPriceIncreasePercent})`);
    }
    const quote = await this.quotes.load(input.quote_token_id);
    const adapter = this.registry.byAccountId(quote.account_id);
    this.registry.resolve({ ...input, supplier_account: input.supplier_account ?? adapter.account.alias }); // binding check
    if (quote.owner_fingerprint && input.owner_fingerprint !== quote.owner_fingerprint) {
      throw Errors.forbidden('quote is bound to a different session', { reason: 'owner_mismatch' });
    }
    if (quote.stage !== 'hp') throw Errors.validation('only hotel-page quotes can be prebooked', { reason: 'not_hp_quote' });

    const selectionKey = String(input.selection_key ?? quote.id).slice(0, 128);
    const fingerprint = sha256Hex(canonicalJson({ q: quote.id, pip }));
    const existing = await this.db('prebook_records').where({ selected_quote_id: quote.id, selection_key: selectionKey }).first();
    if (existing) {
      if (existing.request_fingerprint !== fingerprint) throw Errors.conflict('IDEMPOTENCY_CONFLICT', 'selection already prebooked with different parameters');
      return { ...json(existing.response), replayed: true };
    }
    if (new Date(quote.expires_at).getTime() <= this.clock.now()) {
      throw Errors.gone('QUOTE_EXPIRED', 'Quote expired; repeat the hotel page search with the same context');
    }

    // Claim the selection so concurrent submits cannot trigger a second provider prebook.
    const claimKey = `${quote.id}:${selectionKey}`;
    try {
      await this.db('operation_claims').insert({
        account_id: quote.account_id, operation: 'prebook', operation_key: claimKey, fingerprint, state: 'claimed',
        lease_until: new Date(this.clock.now() + 120000),
      });
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
      const claim = await this.db('operation_claims').where({ account_id: quote.account_id, operation: 'prebook', operation_key: claimKey }).first();
      if (claim.state === 'claimed' && new Date(claim.lease_until).getTime() > this.clock.now()) {
        throw Errors.conflict('PREBOOK_IN_PROGRESS', 'prebook for this selection is in progress');
      }
      // Expired claim with no record => previous process died before the provider replied: allow one retry.
      await this.db('operation_claims').where({ id: claim.id }).update({ state: 'claimed', lease_until: new Date(this.clock.now() + 120000) });
    }

    let response;
    try {
      const hash = this.cipher.decrypt(quote.book_hash_enc);
      const result = await adapter.prebook(hash, pip, { correlationId, operationKey: claimKey });
      response = await this.evaluate({ quote, result, adapter, pip, correlationId });
      if (response.result === 'error') {
        // Transient: release claim so an explicit user retry can prebook again; nothing persisted.
        await this.db('operation_claims').where({ account_id: quote.account_id, operation: 'prebook', operation_key: claimKey }).del();
        return response;
      }
      await this.db.transaction(async (trx) => {
        if (response._newQuote) await trx('offer_quotes').insert(response._newQuote);
        delete response._newQuote;
        await trx('prebook_records').insert({
          selected_quote_id: quote.id,
          new_quote_id: response.quote?.quote_token_id ?? null,
          selection_key: selectionKey,
          request_fingerprint: fingerprint,
          price_increase_percent: pip,
          result: response.result,
          original_net_minor: quote.net_amount_minor,
          new_net_minor: response.new_net_minor ?? null,
          currency: response.currency ?? quote.currency,
          changes: JSON.stringify(response.changes ?? null),
          response: JSON.stringify(response),
          provider_request_id: response.provider?.request_id ?? null,
        });
        await trx('operation_claims').where({ account_id: quote.account_id, operation: 'prebook', operation_key: claimKey })
          .update({ state: 'completed', result: JSON.stringify({ result: response.result }), updated_at: new Date(this.clock.now()) });
      });
    } catch (err) {
      await this.db('operation_claims').where({ account_id: quote.account_id, operation: 'prebook', operation_key: claimKey, state: 'claimed' }).del().catch(() => {});
      throw err;
    }
    return response;
  }

  async evaluate({ quote, result, pip }) {
    const base = {
      schema_version: '1',
      original_quote_id: quote.id,
      price_increase_percent: pip,
      provider: providerInfo(result),
    };
    if (result.transportError || result.httpStatus >= 500 || result.httpStatus === 429) {
      return { ...base, result: 'error', retryable: true, error_code: result.transportError ? 'SUPPLIER_TIMEOUT' : 'SUPPLIER_UNAVAILABLE' };
    }
    if (result.status !== 'ok' || result.error) {
      const unavailable = UNAVAILABLE_ERRORS.has(result.error);
      return { ...base, result: 'unavailable', retryable: false, error_code: unavailable ? 'RATE_UNAVAILABLE' : 'PREBOOK_REJECTED' };
    }

    const original = json(quote.offer);
    const [hotel] = normalizeHotels(result.data, { allowedPaymentTypes: [original.payment_type ?? 'deposit'] });
    const candidates = hotel?.offers ?? [];
    let match = candidates.find((o) => rateIdentity(o) === quote.rate_identity);
    if (!match && candidates.length === 1) match = candidates[0];
    if (!match || !match.eligible || !match._private.book_hash) {
      return { ...base, result: 'unavailable', retryable: false, error_code: 'RATE_NOT_MATCHED' };
    }

    const sameCurrency = match.net.currency === quote.currency;
    const cmp = sameCurrency ? compareMoney(
      { minor: match.net.amount_minor, currency: match.net.currency },
      { minor: quote.net_amount_minor, currency: quote.currency },
    ) : null;
    const changedFields = diffTerms(original, match);
    if (!sameCurrency) changedFields.push('currency');
    const priceChanged = cmp !== 0;
    const conditionsChanged = changedFields.length > 0;
    const resultCode = !priceChanged && !conditionsChanged ? 'prebook_ok' : priceChanged ? 'price_changed' : 'conditions_changed';

    const id = crypto.randomUUID();
    const expiresAt = new Date(this.clock.now() + this.config.lifecycle.prebookTtlSeconds * 1000);
    const consentFingerprint = resultCode === 'prebook_ok' ? null
      : sha256Hex(canonicalJson({ id, net: match.net.amount_minor, currency: match.net.currency, terms: match.terms_fingerprint }));
    const offer = { ...publicOffer(match), room_mapping: original.room_mapping ?? null, match_hash: match._private.match_hash ?? null };
    const deltaMinor = sameCurrency ? (BigInt(match.net.amount_minor) - BigInt(quote.net_amount_minor)).toString() : null;

    return {
      ...base,
      result: resultCode,
      retryable: false,
      consent_required: resultCode !== 'prebook_ok',
      consent_fingerprint: consentFingerprint,
      original_net_minor: Number(quote.net_amount_minor),
      new_net_minor: match.net.amount_minor,
      currency: match.net.currency,
      changes: {
        price_changed: priceChanged,
        price_direction: cmp === null ? 'currency_changed' : cmp > 0 ? 'increased' : cmp < 0 ? 'decreased' : 'unchanged',
        price_delta_minor: deltaMinor === null ? null : Number(deltaMinor),
        conditions_changed: conditionsChanged,
        changed_fields: changedFields,
        provider_price_changed_flag: result.data?.changes?.price_changed ?? null,
      },
      quote: {
        quote_token_id: id,
        stage: 'prebook',
        status: 'prebooked',
        hid: Number(quote.hid),
        expires_at: expiresAt.toISOString(),
        occupancy: json(quote.occupancy).map((g) => ({ adults: g.adults, children_ages: g.children })),
        ...offer,
      },
      _newQuote: {
        id,
        account_id: quote.account_id,
        parent_quote_id: quote.id,
        stage: 'prebook',
        status: 'prebooked',
        version: quote.version + 1,
        owner_fingerprint: quote.owner_fingerprint,
        query_fingerprint: quote.query_fingerprint,
        core_correlation_id: quote.core_correlation_id,
        hid: quote.hid,
        checkin: quote.checkin,
        checkout: quote.checkout,
        residency: quote.residency,
        language: quote.language,
        occupancy: JSON.stringify(json(quote.occupancy)),
        offer: JSON.stringify(offer),
        book_hash_enc: this.cipher.encrypt(match._private.book_hash),
        rate_identity: rateIdentity(match),
        terms_fingerprint: match.terms_fingerprint,
        net_amount_minor: match.net.amount_minor,
        currency: match.net.currency,
        selling_min_minor: match.sell_price_limits?.min_minor ?? null,
        selling_max_minor: match.sell_price_limits?.max_minor ?? null,
        limits_currency: match.sell_price_limits?.currency ?? null,
        consent_fingerprint: consentFingerprint,
        expires_at: expiresAt,
      },
    };
  }
}

function diffTerms(a, b) {
  const fields = [];
  const same = (x, y) => canonicalJson(x ?? null) === canonicalJson(y ?? null);
  if (a.room_name !== b.room_name) fields.push('room_name');
  if (a.rg_ext_signature !== b.rg_ext_signature) fields.push('room_group');
  if (!same(a.meal?.value, b.meal?.value) || !same(a.meal?.no_child_meal, b.meal?.no_child_meal)) fields.push('meal');
  if (a.payment_type !== b.payment_type) fields.push('payment_type');
  const pol = (o) => ({ free: o.cancellation?.free_cancellation_before, p: (o.cancellation?.policies ?? []).map((p) => [p.start_at, p.end_at, p.amount_charge_minor]) });
  if (!same(pol(a), pol(b))) fields.push('cancellation');
  const tax = (o) => (o.taxes?.taxes ?? []).map((t) => [t.name, t.amount_minor, t.currency, t.included_by_supplier]);
  if (!same(tax(a), tax(b))) fields.push('taxes');
  return fields;
}
