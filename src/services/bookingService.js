// Booking lifecycle (handover §06): commit -> form (bounded retries w/ new partner_order_id)
// -> durable finish dispatch marker -> finish ONCE -> status polling until negotiated cutoff
// -> order info after propagation delay; cancellation with uncertain-outcome reconciliation.
//
// Rules enforced here:
//  * No network I/O inside DB transactions; local state committed BEFORE each non-idempotent call.
//  * Finish is never resent; after a crash only status-based recovery is used.
//  * Same idempotency key + same body => same attempt; different body => 409.
import crypto from 'node:crypto';
import { Errors, GatewayError } from '../domain/errors.js';
import { State } from '../domain/lifecycle.js';
import { AUTHORIZATION_TYPES } from '../config/index.js';
import { attemptContract } from '../http/contract.js';
import { Outcome, classifyForm, classifyFinish, classifyStatus, classifyCancel } from '../domain/etgErrors.js';
import { parseDecimal, minorToJson } from '../domain/money.js';
import { canonicalJson, sha256Hex } from '../security/canonical.js';
import { providerInfo } from '../providers/ratehawk/adapter.js';
import { json } from '../store/db.js';

// Laravel RateHawkGuestValidator::isValidName equivalent: letters/marks, space, apostrophe, dot, hyphen; no control chars.
const NAME_RE = /^[\p{L}\p{M}' .-]{1,100}$/u;
const SANDBOX_SUFFIXES = ['unknown_success', 'unknown_soldout', 'unknown_book_limit'];
const PARTNER_ORDER_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
const COMMIT_OPERATION = 'booking.commit';

/** Laravel CertificationProvenanceException equivalent: rejected before any supplier dispatch. */
export class CertificationProvenanceError extends Error {}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const intLike = (v) => (Number.isInteger(v) ? v : typeof v === 'string' && /^-?\d+$/.test(v.trim()) ? Number(v.trim()) : null);

/**
 * Laravel InternalSupplierGatewayController::commitBooking validation rules (before the idempotency claim).
 * Throws VALIDATION_ERROR (422).
 */
export function validateCommitInput(input) {
  const fail = (m) => { throw Errors.validation(m); };
  const str = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
  if (!isObject(input)) fail('Request body must be an object.');
  if (!str(input.idempotency_key, 128)) fail('The idempotency key field is required.');
  if (!str(input.core_correlation_id, 128)) fail('The core correlation id field is required.');
  if (!str(input.quote_token_id, 96)) fail('The quote token id field is required.');
  if (!isObject(input.guest_details) && !Array.isArray(input.guest_details)) fail('The guest details field is required.');
  const c = input.commitment_authorization;
  if (!isObject(c)) fail('The commitment authorization field is required.');
  if (!str(c.commitment_id, 96)) fail('commitment_authorization.commitment_id is required.');
  if (!str(c.core_attempt_reference, 96)) fail('commitment_authorization.core_attempt_reference is required.');
  if (c.supplier_code !== 'ratehawk') fail('commitment_authorization.supplier_code must be ratehawk.');
  if (!str(c.supplier_account, 64)) fail('commitment_authorization.supplier_account is required.');
  if (!str(c.environment, 32)) fail('commitment_authorization.environment is required.');
  if (!str(c.quote_token_id, 96)) fail('commitment_authorization.quote_token_id is required.');
  if (typeof c.currency !== 'string' || c.currency.length !== 3) fail('commitment_authorization.currency must be 3 characters.');
  const amount = intLike(c.authorized_amount_minor);
  if (amount === null || amount < 1) fail('commitment_authorization.authorized_amount_minor must be an integer of at least 1.');
  if (!AUTHORIZATION_TYPES.includes(c.authorization_type)) fail('commitment_authorization.authorization_type is invalid.');
  if (!str(c.authorization_reference, 128)) fail('commitment_authorization.authorization_reference is required.');
  if (typeof c.expires_at !== 'string' || Number.isNaN(Date.parse(c.expires_at))) fail('commitment_authorization.expires_at must be a date.');
  if (input.certification_context !== undefined && input.certification_context !== null
    && !isObject(input.certification_context) && !Array.isArray(input.certification_context)) {
    fail('certification_context must be an array.');
  }
}

/**
 * Normalizes Core's guest_details (Core merges booking context into it: idempotency_key, commitment, counts...).
 * Only the fields the supplier booking needs are kept; everything else is ignored, never forwarded.
 */
export function normalizeGuestDetails(gd) {
  const src = isObject(gd) ? gd : {};
  const bad = (m) => { throw Errors.validation(m); };
  const name = (v, field) => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string' || !NAME_RE.test(v.trim())) bad(`${field} is invalid.`);
    return v.trim();
  };
  const guest = (g, field) => {
    if (!isObject(g)) bad(`${field} must be an object.`);
    const isChild = Boolean(g.is_child) || (g.age !== undefined && g.age !== null);
    const out = { first_name: name(g.first_name, `${field}.first_name`), last_name: name(g.last_name, `${field}.last_name`), is_child: isChild };
    if (isChild) {
      const age = intLike(g.age);
      if (age === null || age < 0 || age > 17) bad(`${field}.age must be an integer between 0 and 17 for child guests.`);
      out.age = age;
    }
    if (g.gender === 'male' || g.gender === 'female') out.gender = g.gender;
    return out;
  };
  let rooms;
  let leadOnly = false;
  if (Array.isArray(src.rooms) && src.rooms.length) {
    rooms = src.rooms.map((r, i) => {
      if (!isObject(r) || !Array.isArray(r.guests) || r.guests.length === 0) bad(`rooms[${i}].guests must contain at least one guest.`);
      return { guests: r.guests.map((g, j) => guest(g, `rooms[${i}].guests[${j}]`)) };
    });
  } else {
    const lead = guest({ first_name: src.first_name, last_name: src.last_name }, 'guest');
    if (!lead.first_name || !lead.last_name) bad('first_name and last_name (or rooms[].guests[]) are required.');
    rooms = [{ guests: [lead] }];
    leadOnly = true;
  }
  const comment = String(src.special_requests ?? src.comment ?? '').trim().slice(0, 500);
  const partnerOrderId = src.partner_order_id === undefined || src.partner_order_id === null ? null : String(src.partner_order_id).trim();
  if (partnerOrderId !== null && !PARTNER_ORDER_ID_RE.test(partnerOrderId)) bad('partner_order_id must be 1-100 characters of [A-Za-z0-9._-].');
  return {
    rooms,
    leadOnly,
    comment: comment || undefined,
    arrival_datetime: typeof src.arrival_datetime === 'string' ? src.arrival_datetime.slice(0, 32) : undefined,
    language: typeof src.language === 'string' && /^[a-z]{2}(-[a-z]{2})?$/i.test(src.language) ? src.language.toLowerCase() : undefined,
    user_ip: typeof src.user_ip === 'string' && src.user_ip.trim() ? src.user_ip.trim().slice(0, 64) : undefined,
    partner_order_id: partnerOrderId,
  };
}

export class BookingService {
  constructor({ db, registry, cipher, clock, config, quotes, attempts, queue, logger, sleep }) {
    Object.assign(this, { db, registry, cipher, clock, config, quotes, attempts, queue, logger });
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  now() {
    return new Date(this.clock.now());
  }

  get contractEnvironment() {
    return this.config.security.contractEnvironment;
  }

  async transactionsFor(attemptId) {
    return this.db('supplier_transactions').where({ attempt_id: attemptId }).orderBy('id')
      .select('operation', 'http_status', 'provider_status', 'provider_error', 'transport_error', 'provider_request_id', 'created_at');
  }

  /** Laravel serializeAttempt() shape, with provider evidence. */
  async serialize(attempt) {
    return attemptContract(attempt, { transactions: await this.transactionsFor(attempt.id) });
  }

  // ------------------------------------------------------------------ commit (Laravel contract)
  /**
   * Returns { httpStatus, body, attemptId }. Mirrors Laravel commitBooking: validation (not recorded) ->
   * durable idempotency claim -> quote/commitment checks (recorded) -> commitment consumed -> attempt created.
   * Booking Form + Finish then run synchronously within COMMIT_INLINE_BUDGET_MS (see driveAttempt).
   */
  async commit(input, { caller = 'core', correlationId } = {}) {
    validateCommitInput(input);
    const adapter = this.registry.resolve({});
    const account = adapter.account.alias;
    const env = this.contractEnvironment;
    const key = input.idempotency_key;
    const fingerprint = sha256Hex(canonicalJson(input));

    const idem = await this.beginIdempotency({ caller, account, env, key, fingerprint });
    if (idem.action !== 'proceed') return idem.response;
    const done = async (httpStatus, body, status = 'completed', attemptId = null) => {
      await this.db('internal_idempotency_keys').where({ id: idem.id }).update({
        status, http_status: httpStatus, response_payload: JSON.stringify(body), attempt_id: attemptId, updated_at: this.now(),
      });
      return { httpStatus, body, attemptId };
    };
    const err = (httpStatus, code, message, extra = {}, status = 'completed') => done(httpStatus, {
      status: 'error', error_code: code, message, ...extra, schema_version: 'v1',
    }, status);

    let quote;
    try {
      quote = await this.quotes.load(input.quote_token_id);
    } catch {
      quote = null;
    }
    if (!quote || String(quote.account_id) !== String(adapter.account.id)) return err(404, 'QUOTE_NOT_FOUND', 'Offer quote not found.');

    const auth = input.commitment_authorization;
    const amount = intLike(auth.authorized_amount_minor);
    if (auth.quote_token_id !== quote.id) return err(422, 'COMMITMENT_QUOTE_MISMATCH', 'Commitment quote mismatch.');
    if (auth.supplier_account !== account || String(auth.environment).toLowerCase() !== env) {
      return err(403, 'COMMITMENT_SCOPE_MISMATCH', 'Commitment account or environment mismatch.');
    }
    if (Date.parse(auth.expires_at) <= this.clock.now()) return err(422, 'COMMITMENT_EXPIRED', 'Commitment authorization expired.');
    if (String(auth.currency).toUpperCase() !== String(quote.currency).toUpperCase() || String(amount) !== String(quote.net_amount_minor)) {
      return err(422, 'COMMITMENT_AMOUNT_MISMATCH', 'Commitment currency or amount does not match immutable quote.');
    }
    if (!quote.net_amount_minor || BigInt(quote.net_amount_minor) <= 0n) {
      return err(422, 'UNSUPPORTED_COMMERCIAL_CURRENCY_OR_AMOUNT', 'Quote amount is non-positive.');
    }
    if (!this.config.security.allowedAuthorizationTypes.includes(auth.authorization_type)) {
      return err(403, 'COMMITMENT_TYPE_NOT_ALLOWED', `Authorization type ${auth.authorization_type} is not enabled for this environment.`);
    }
    if (auth.authorization_type === 'isolated_certification'
      && (this.config.environment === 'production' || env !== 'sandbox' || !key.startsWith('CERT-IDEM-'))) {
      return err(403, 'CERT_COMMITMENT_UNAUTHORIZED', 'isolated_certification commitment is restricted to sandbox with CERT-IDEM provenance.');
    }

    try {
      await this.db('commitment_authorizations').insert({
        commitment_id: auth.commitment_id,
        core_attempt_reference: auth.core_attempt_reference,
        supplier_code: 'ratehawk',
        supplier_account: account,
        environment: env,
        quote_token_id: quote.id,
        currency: String(auth.currency).toUpperCase(),
        authorized_amount_minor: String(amount),
        authorization_type: auth.authorization_type,
        authorization_reference: auth.authorization_reference,
        expires_at: new Date(auth.expires_at),
        consumed_at: this.now(),
      });
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') return err(409, 'COMMITMENT_ALREADY_CONSUMED', 'Commitment authorization was already consumed.');
      throw e;
    }

    let attempt;
    try {
      attempt = await this.initiate({ input, quote, adapter, correlationId });
    } catch (e) {
      if (e instanceof CertificationProvenanceError) {
        return err(422, 'INVALID_CERTIFICATION_PROVENANCE', 'Certification booking provenance validation failed before supplier dispatch.',
          { provenance_rejection_marker: true }, 'reconciliation_required');
      }
      this.logger.warn({ err: e.message, code: e.code, idempotency_key: key }, 'booking commit failed safely');
      return err(422, 'BOOKING_COMMIT_ERROR', 'Booking commit failed safely.', e instanceof GatewayError ? { reason: e.message } : {}, 'reconciliation_required');
    }
    const accepted = await done(200, { status: 'ok', schema_version: 'v1', attempt: await this.serialize(attempt) }, 'completed', attempt.id);

    await this.driveAttempt(attempt.id);
    const fresh = await this.attempts.byId(attempt.id);
    return { ...accepted, body: { status: 'ok', schema_version: 'v1', attempt: await this.serialize(fresh) } };
  }

  async beginIdempotency({ caller, account, env, key, fingerprint }) {
    const where = { caller, supplier_code: 'ratehawk', supplier_account: account, environment: env, operation: COMMIT_OPERATION, idempotency_key: key };
    try {
      const [id] = await this.db('internal_idempotency_keys').insert({
        ...where, request_fingerprint: fingerprint, status: 'in_progress', expires_at: new Date(this.clock.now() + 24 * 3600 * 1000),
      });
      return { action: 'proceed', id };
    } catch (e) {
      if (e.code !== 'ER_DUP_ENTRY') throw e;
    }
    const existing = await this.db('internal_idempotency_keys').where(where).first();
    if (!existing || existing.request_fingerprint !== fingerprint) {
      return { action: 'conflict', response: { httpStatus: 409, body: { status: 'error', error_code: 'IDEMPOTENCY_PAYLOAD_CONFLICT', message: 'Idempotency key reused with a different request payload.', schema_version: 'v1' } } };
    }
    if (existing.status === 'in_progress') {
      return { action: 'in_progress', response: { httpStatus: 409, body: { status: 'in_progress', error_code: 'OPERATION_IN_PROGRESS', message: 'Operation is currently in progress.', schema_version: 'v1' } } };
    }
    if (existing.attempt_id) {
      // Successful commit replay: same attempt, current state (no second booking).
      const a = await this.attempts.byId(existing.attempt_id);
      return { action: 'replay', response: { httpStatus: existing.http_status ?? 200, body: { status: 'ok', schema_version: 'v1', attempt: await this.serialize(a), replayed: true }, attemptId: a.id } };
    }
    return { action: 'replay', response: { httpStatus: existing.http_status ?? 422, body: json(existing.response_payload) ?? {} } };
  }

  /** Laravel RateHawkBookingLifecycleService::initiateBooking pre-dispatch checks + attempt creation. */
  async initiate({ input, quote, adapter, correlationId }) {
    const gd = normalizeGuestDetails(input.guest_details);
    const occupancy = json(quote.occupancy);
    validateGuestComposition(gd.rooms, occupancy, { leadOnly: gd.leadOnly });

    const certContext = isObject(input.certification_context) ? input.certification_context : {};
    const requested = gd.partner_order_id ?? `${this.config.ratehawk.partnerOrderPrefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    let scenario = null;
    let runId = null;
    if (Object.keys(certContext).length > 0 || requested.toLowerCase().startsWith('cert')) {
      if (this.config.environment === 'production') throw new CertificationProvenanceError('CERTIFICATION_PROHIBITED_IN_PRODUCTION');
      if (certContext.is_certification !== true || !certContext.certification_scenario || !certContext.certification_run_id) {
        throw new CertificationProvenanceError('INVALID_CERTIFICATION_PROVENANCE');
      }
      scenario = String(certContext.certification_scenario).slice(0, 64);
      runId = String(certContext.certification_run_id).slice(0, 96);
    }
    const suffix = SANDBOX_SUFFIXES.find((x) => requested.endsWith(x)) ?? null;
    if (suffix && !['local', 'sandbox'].includes(this.config.environment)) throw Errors.forbidden('sandbox test suffixes are not allowed in this environment');

    if (quote.stage !== 'prebook') throw Errors.validation('PREBOOK_REQUIRED: quote must pass prebook before booking');
    if (quote.status !== 'prebooked') throw Errors.conflict('QUOTE_CONSUMED', `quote is ${quote.status}`);
    if (new Date(quote.expires_at).getTime() <= this.clock.now()) throw Errors.gone('QUOTE_EXPIRED', 'Prebooked quote expired; reselect the rate');
    if (quote.consent_fingerprint && input.consent_fingerprint !== undefined && input.consent_fingerprint !== quote.consent_fingerprint) {
      throw Errors.forbidden('stale price/condition consent', { reason: 'consent_mismatch' });
    }

    const ip = gd.user_ip ?? input.user_ip ?? this.config.security.defaultUserIp;
    if (!gd.user_ip && !input.user_ip) this.logger.warn({ correlation_id: input.core_correlation_id }, 'guest_details.user_ip missing; using RATEHAWK_DEFAULT_USER_IP');

    const c = input.commitment_authorization;
    const attemptRef = crypto.randomUUID();
    const formDelayMs = this.config.lifecycle.commitInlineBudgetMs > 0 ? this.config.lifecycle.commitInlineBudgetMs + 30000 : 0;
    return this.db.transaction(async (trx) => {
      if (!(await this.quotes.consume(quote.id, trx))) throw Errors.conflict('QUOTE_CONSUMED', 'quote already consumed');
      const [id] = await trx('booking_attempts').insert({
        attempt_reference: attemptRef,
        account_id: adapter.account.id,
        core_attempt_reference: c.core_attempt_reference,
        core_correlation_id: input.core_correlation_id,
        idempotency_key: input.idempotency_key,
        body_fingerprint: sha256Hex(canonicalJson(input)),
        quote_id: quote.id,
        commitment_id: c.commitment_id,
        authorization_type: c.authorization_type,
        authorization_reference: c.authorization_reference,
        state: State.COMMIT_ACCEPTED,
        currency: quote.currency,
        net_amount_minor: quote.net_amount_minor,
        guest_details_enc: this.cipher.encrypt({ rooms: gd.rooms, comment: gd.comment, arrival_datetime: gd.arrival_datetime }),
        user_ip: ip,
        language: gd.language ?? quote.language,
        requested_partner_order_id: requested,
        certification_suffix: suffix,
        certification_scenario: scenario,
        certification_run_id: runId,
        evidence: JSON.stringify({ correlation_id: correlationId ?? null }),
      });
      const row = await trx('booking_attempts').where({ id }).first();
      await this.attempts.emit(row, 'ratehawk.attempt.prepared', trx);
      // Safety net: if the synchronous drive is interrupted (crash/timeout) the worker resumes the form step.
      await this.queue.enqueue('booking.form', { attempt_id: id }, { dedupeKey: `form:${id}`, runAt: new Date(this.clock.now() + formDelayMs) }, trx);
      return row;
    });
  }

  /**
   * Synchronous Booking Form + Finish inside Core's commit request (Laravel semantics: commit returns in_flight).
   * Never blocks past COMMIT_INLINE_BUDGET_MS; whatever is left continues in the durable job queue.
   * Safe against a concurrent worker: form aliases are unique and Finish is claimed with a versioned transition.
   */
  async driveAttempt(id) {
    const budget = this.config.lifecycle.commitInlineBudgetMs;
    if (!budget || budget <= 0) return;
    const deadline = Date.now() + budget;
    const finishBudget = (this.config.ratehawk.timeoutsMs.booking ?? 30000) + 5000;
    try {
      for (let i = 0; i < 50; i += 1) {
        const a = await this.attempts.byId(id);
        if ([State.COMMIT_ACCEPTED, State.FORM_REQUESTED].includes(a.state)) {
          const r = await this.runForm({ attempt_id: id });
          if (r?.retryAt) {
            const wait = Math.max(0, r.retryAt.getTime() - this.clock.now());
            if (wait > this.config.lifecycle.commitInlineMaxSleepMs || Date.now() + wait + finishBudget > deadline) {
              await this.queue.bringForward(`form:${id}`, r.retryAt);
              return;
            }
            await this.sleep(wait);
          }
          continue;
        }
        if (a.state === State.FORM_READY) {
          if (Date.now() + finishBudget > deadline) return; // booking.finish job (already queued) takes over
          await this.runFinish({ attempt_id: id });
          continue;
        }
        return;
      }
    } catch (e) {
      this.logger.warn({ err: e.message, code: e.code, attempt_id: id }, 'inline commit drive interrupted; queue continues');
    }
  }

  partnerOrderId(attempt, seq) {
    const requested = attempt.requested_partner_order_id
      ?? `${this.config.ratehawk.partnerOrderPrefix}-${attempt.attempt_reference.replace(/-/g, '').slice(0, 20)}`;
    if (seq === 1) return requested;
    // Retry after a retryable form error needs a NEW partner_order_id; keep a sandbox test suffix at the end.
    const sfx = attempt.certification_suffix;
    if (sfx && requested.endsWith(sfx)) return `${requested.slice(0, -sfx.length).replace(/-+$/, '')}-r${seq}-${sfx}`;
    return `${requested}-r${seq}`;
  }

  // ------------------------------------------------------------------ form (job)
  async runForm({ attempt_id: id }) {
    let attempt = await this.attempts.byId(id);
    if (!attempt || ![State.COMMIT_ACCEPTED, State.FORM_REQUESTED].includes(attempt.state)) return;
    const adapter = this.registry.byAccountId(attempt.account_id);
    const quote = await this.quotes.load(attempt.quote_id);

    if (attempt.form_attempts >= this.config.lifecycle.maxFormAttempts) {
      await this.attempts.transition(attempt, State.REJECTED, { last_error_code: 'form_retry_exhausted', terminal_at: this.now() });
      return;
    }
    const seq = attempt.form_attempts + 1;
    const partnerOrderId = this.partnerOrderId(attempt, seq);
    // Durable alias + attempt counter BEFORE the HTTP call.
    attempt = await this.db.transaction(async (trx) => {
      await trx('provider_form_aliases').insert({
        attempt_id: attempt.id, account_id: attempt.account_id, sequence: seq, partner_order_id: partnerOrderId, form_state: 'requested',
      });
      return this.attempts.transition(attempt, State.FORM_REQUESTED, { form_attempts: seq }, { trx, emit: attempt.state !== State.FORM_REQUESTED });
    });

    const result = await adapter.prepareBooking({
      bookHash: this.cipher.decrypt(quote.book_hash_enc),
      partnerOrderId,
      language: attempt.language ?? quote.language,
      userIp: attempt.user_ip,
    }, { attemptId: attempt.id, correlationId: attempt.core_correlation_id, operationKey: partnerOrderId });

    const outcome = classifyForm(result);
    const aliasWhere = { account_id: attempt.account_id, partner_order_id: partnerOrderId };
    if (outcome === Outcome.OK) {
      const offer = json(quote.offer);
      const pt = (result.data?.payment_types ?? []).find((p) => p.type === (offer.payment_type ?? 'deposit'));
      const formMoney = pt?.amount != null && pt?.currency_code ? parseDecimal(pt.amount, pt.currency_code) : null;
      const matches = formMoney && formMoney.currency === attempt.currency && String(formMoney.minor) === String(attempt.net_amount_minor);
      if (!matches) {
        await this.db.transaction(async (trx) => {
          await trx('provider_form_aliases').where(aliasWhere).update({ form_state: 'failed', last_error_code: 'form_amount_mismatch', provider_request_id: result.requestId, payment_types: JSON.stringify(result.data?.payment_types ?? []) });
          await this.attempts.transition(attempt, State.REJECTED, { last_error_code: 'form_amount_mismatch', last_request_id: result.requestId, terminal_at: this.now() }, { trx });
        });
        return;
      }
      await this.db.transaction(async (trx) => {
        await trx('provider_form_aliases').where(aliasWhere).update({
          form_state: 'ready', supplier_order_id: result.data?.order_id != null ? String(result.data.order_id) : null,
          payment_types: JSON.stringify(result.data.payment_types), form_amount: pt.amount, form_currency: formMoney.currency,
          provider_request_id: result.requestId,
        });
        await this.attempts.transition(attempt, State.FORM_READY, {
          partner_order_id: partnerOrderId, last_request_id: result.requestId,
          supplier_order_id: result.data?.order_id != null ? String(result.data.order_id) : null,
        }, { trx });
        await this.queue.enqueue('booking.finish', { attempt_id: attempt.id }, { dedupeKey: `finish:${attempt.id}` }, trx);
      });
      return;
    }

    if (outcome === Outcome.RETRY_NEW_FORM) {
      await this.db('provider_form_aliases').where(aliasWhere).update({ form_state: 'retired', last_error_code: result.error ?? result.transportError ?? `http_${result.httpStatus}`, provider_request_id: result.requestId });
      await this.attempts.touch(attempt, { last_error_code: result.error ?? result.transportError ?? 'form_retryable', last_request_id: result.requestId });
      const delay = Math.min(500 * 2 ** (seq - 1), 10000);
      return { retryAt: new Date(this.clock.now() + delay), note: `form retry ${seq}` };
    }

    // Definitive form failure: no finish was sent, so no supplier booking can exist from this attempt.
    await this.db.transaction(async (trx) => {
      await trx('provider_form_aliases').where(aliasWhere).update({ form_state: 'failed', last_error_code: result.error, provider_request_id: result.requestId });
      await this.attempts.transition(attempt, State.REJECTED, { last_error_code: result.error ?? 'form_failed', last_request_id: result.requestId, terminal_at: this.now() }, { trx });
    });
    if (['contract_mismatch', 'insufficient_b2b_balance', 'incorrect_credentials'].includes(result.error)) {
      this.logger.error({ attempt: attempt.attempt_reference, error: result.error }, 'ALERT: account/contract issue at booking form');
    }
  }

  // ------------------------------------------------------------------ finish (job)
  async runFinish({ attempt_id: id }) {
    let attempt = await this.attempts.byId(id);
    if (!attempt) return;
    if ([State.FINISH_DISPATCHED, State.PROCESSING].includes(attempt.state)) {
      // Crash after dispatch marker: NEVER resend finish — ensure status polling exists.
      await this.queue.enqueue('booking.status', { attempt_id: id }, { dedupeKey: `status:${id}` });
      return;
    }
    if (attempt.state !== State.FORM_READY) return;
    const adapter = this.registry.byAccountId(attempt.account_id);
    const quote = await this.quotes.load(attempt.quote_id);
    const alias = await this.db('provider_form_aliases').where({ account_id: attempt.account_id, partner_order_id: attempt.partner_order_id }).first();
    const now = this.now();
    const deadline = new Date(now.getTime() + this.config.lifecycle.bookingCutoffSeconds * 1000);

    // Durable dispatch marker + status job committed BEFORE the non-idempotent finish call.
    attempt = await this.db.transaction(async (trx) => {
      await trx('provider_form_aliases').where({ id: alias.id }).update({ form_state: 'chosen', finish_dispatched_at: now });
      const a = await this.attempts.transition(attempt, State.FINISH_DISPATCHED, { finish_dispatched_at: now, status_deadline_at: deadline }, { trx });
      await this.queue.enqueue('booking.status', { attempt_id: id }, {
        dedupeKey: `status:${id}`, runAt: new Date(now.getTime() + this.config.lifecycle.pollProcessingMs), maxAttempts: 1000,
      }, trx);
      return a;
    });

    const guests = this.cipher.decryptJson(attempt.guest_details_enc);
    const body = {
      partner: { partner_order_id: attempt.partner_order_id, ...(guests.comment ? { comment: guests.comment } : {}) },
      language: attempt.language ?? quote.language,
      rooms: guests.rooms.map((r) => ({
        guests: r.guests.map((g) => {
          const out = { is_child: g.is_child === true };
          if (g.first_name) out.first_name = g.first_name;
          if (g.last_name) out.last_name = g.last_name;
          if (g.is_child && Number.isInteger(g.age)) out.age = g.age;
          if (g.gender) out.gender = g.gender;
          return out;
        }),
      })),
      user: {
        email: this.config.ratehawk.corporateEmail,
        phone: this.config.ratehawk.corporatePhone,
        ...(guests.comment ? { comment: guests.comment } : {}),
      },
      payment_type: { type: json(quote.offer).payment_type ?? 'deposit', amount: alias.form_amount, currency_code: alias.form_currency },
    };
    if (guests.arrival_datetime) body.arrival_datetime = guests.arrival_datetime;

    const result = await adapter.commitBooking(body, { attemptId: attempt.id, correlationId: attempt.core_correlation_id, operationKey: attempt.partner_order_id });
    if (classifyFinish(result) === Outcome.FINISH_FAILED) {
      const fresh = await this.attempts.byId(id);
      if (fresh.state === State.FINISH_DISPATCHED) {
        await this.attempts.transition(fresh, State.REJECTED, { last_error_code: result.error, last_request_id: result.requestId, provider_status: 'finish_failed', terminal_at: this.now() });
      }
      return;
    }
    const fresh = await this.attempts.byId(id);
    if (fresh.state === State.FINISH_DISPATCHED) {
      await this.attempts.touch(fresh, { last_request_id: result.requestId, provider_status: result.status ?? result.transportError ?? 'dispatched' });
    }
  }

  // ------------------------------------------------------------------ status (job)
  async runStatus({ attempt_id: id, reconcile = false }) {
    const attempt = await this.attempts.byId(id);
    if (!attempt) return;
    const pollable = [State.FINISH_DISPATCHED, State.PROCESSING];
    if (reconcile) pollable.push(State.RECONCILIATION_REQUIRED);
    if (!pollable.includes(attempt.state)) return;
    const adapter = this.registry.byAccountId(attempt.account_id);

    const result = await adapter.getStatus(attempt.partner_order_id, { attemptId: attempt.id, correlationId: attempt.core_correlation_id, operationKey: attempt.partner_order_id });
    const outcome = classifyStatus(result);
    const base = { last_request_id: result.requestId, poll_attempts: attempt.poll_attempts + 1 };

    if (outcome === Outcome.CONFIRMED) {
      await this.db.transaction(async (trx) => {
        await this.attempts.transition(attempt, State.CONFIRMED, { ...base, provider_status: 'ok', last_error_code: null, confirmed_at: this.now() }, { trx });
        await this.queue.enqueue('booking.order_info', { attempt_id: id, purpose: 'confirm', tries: 0 }, {
          dedupeKey: `info:${id}`, runAt: new Date(this.clock.now() + this.config.lifecycle.orderInfoDelaySeconds * 1000),
        }, trx);
      });
      return;
    }
    if (outcome === Outcome.FINAL_FAILURE) {
      await this.attempts.transition(attempt, State.REJECTED, { ...base, provider_status: result.error, last_error_code: result.error, terminal_at: this.now() });
      return;
    }

    // Pending / unknown: keep polling until the negotiated cutoff, then require reconciliation.
    const code = result.error ?? result.status ?? result.transportError ?? `http_${result.httpStatus}`;
    const deadline = attempt.status_deadline_at ? new Date(attempt.status_deadline_at).getTime() : Infinity;
    if (!reconcile && this.clock.now() >= deadline) {
      await this.db.transaction(async (trx) => {
        await this.attempts.transition(attempt, State.RECONCILIATION_REQUIRED, { ...base, provider_status: code, last_error_code: 'status_cutoff_reached' }, { trx });
        await this.queue.enqueue('booking.reconcile', { attempt_id: id, tries: 0 }, { dedupeKey: `reconcile:${id}`, runAt: new Date(this.clock.now() + 60000) }, trx);
      });
      this.logger.warn({ attempt: attempt.attempt_reference }, 'ALERT: booking status unresolved at cutoff; reconciliation required');
      return;
    }
    if (reconcile) {
      await this.attempts.touch(attempt, { ...base, provider_status: code });
      return { pending: true };
    }
    if (attempt.state === State.FINISH_DISPATCHED) {
      await this.attempts.transition(attempt, State.PROCESSING, { ...base, provider_status: code });
    } else {
      await this.attempts.touch(attempt, { ...base, provider_status: code });
    }
    const delay = result.status === 'processing' ? this.config.lifecycle.pollProcessingMs : this.config.lifecycle.pollDefaultMs;
    return { retryAt: new Date(this.clock.now() + delay), note: `status ${code}` };
  }

  /** Bounded reconciliation after cutoff: status re-check + order info; never a new booking. */
  async runReconcile({ attempt_id: id, tries = 0 }) {
    const attempt = await this.attempts.byId(id);
    if (!attempt || attempt.state !== State.RECONCILIATION_REQUIRED) return;
    const res = await this.runStatus({ attempt_id: id, reconcile: true });
    if (res?.pending && tries < 12) {
      await this.queue.enqueue('booking.reconcile', { attempt_id: id, tries: tries + 1 }, { runAt: new Date(this.clock.now() + 10 * 60000) });
    } else if (res?.pending) {
      this.logger.error({ attempt: attempt.attempt_reference }, 'ALERT: reconciliation exhausted; escalate to ETG partner support');
    }
  }

  // ------------------------------------------------------------------ order info (job)
  async runOrderInfo({ attempt_id: id, purpose = 'confirm', tries = 0 }) {
    const attempt = await this.attempts.byId(id);
    if (!attempt || !attempt.partner_order_id) return;
    const adapter = this.registry.byAccountId(attempt.account_id);
    const result = await adapter.retrieveOrders([attempt.partner_order_id], { attemptId: id, correlationId: attempt.core_correlation_id });
    const orders = result.status === 'ok' ? (result.data?.orders ?? []) : [];
    const order = orders.find((o) => (o.partner_data?.order_id ?? null) === attempt.partner_order_id) ?? (orders.length === 1 ? orders[0] : null);
    if (!order) {
      // Empty during propagation is not a failure.
      if (tries + 1 >= this.config.lifecycle.orderInfoMaxAttempts) {
        await this.attempts.touch(attempt, { liability_verification_status: 'order_info_unavailable' }, { emit: true, eventType: 'ratehawk.booking.order_info_unavailable' });
        return;
      }
      await this.queue.enqueue('booking.order_info', { attempt_id: id, purpose, tries: tries + 1 }, { runAt: new Date(this.clock.now() + 60000) });
      return;
    }

    const sell = order.amount_sell;
    const verified = sell?.amount != null && sell?.currency_code ? parseDecimal(sell.amount, sell.currency_code) : null;
    const status = verified
      ? (verified.currency === attempt.currency && String(verified.minor) === String(attempt.net_amount_minor) ? 'verified' : 'mismatch')
      : 'unverified';
    const evidenceSummary = {
      ...(json(attempt.evidence) ?? {}),
      order_info: {
        supplier_order_id: order.order_id != null ? String(order.order_id) : null,
        status: order.status ?? null,
        checkin_at: order.checkin_at ?? null,
        checkout_at: order.checkout_at ?? null,
        rooms: Array.isArray(order.rooms_data) ? order.rooms_data.length : null,
        is_cancellable: order.is_cancellable ?? null,
        request_id: result.requestId,
        retrieved_at: this.now().toISOString(),
      },
    };
    await this.db.transaction(async (trx) => {
      const fresh = await this.attempts.byId(id, trx);
      const patch = {
        supplier_order_id: order.order_id != null ? String(order.order_id) : fresh.supplier_order_id,
        verified_liability_minor: verified ? verified.minor.toString() : null,
        liability_verification_status: status,
        evidence: JSON.stringify(evidenceSummary),
      };
      let updated;
      if (order.status === 'cancelled' && [State.CANCELLATION_UNKNOWN, State.CANCELLATION_REQUESTED].includes(fresh.state)) {
        updated = await this.attempts.transition(fresh, State.CANCELLED, { ...patch, terminal_at: this.now() }, { trx });
      } else {
        updated = await this.attempts.touch(fresh, patch, { trx, emit: true, eventType: 'ratehawk.booking.order_info' });
      }
      await trx('supplier_liabilities').insert({
        attempt_id: id, supplier_order_id: updated.supplier_order_id, net_minor: attempt.net_amount_minor, currency: attempt.currency,
        verified_minor: verified ? verified.minor.toString() : null, cancellation_penalty_minor: updated.cancellation_penalty_minor,
        status, version: updated.version,
      });
    });
    if (status === 'mismatch') this.logger.error({ attempt: attempt.attempt_reference }, 'ALERT: supplier liability mismatch vs accepted net');
    if (purpose === 'cancel_reconcile' && order.status !== 'cancelled' && tries + 1 < this.config.lifecycle.orderInfoMaxAttempts) {
      const a = await this.attempts.byId(id);
      if (a.state === State.CANCELLATION_UNKNOWN) {
        await this.queue.enqueue('booking.order_info', { attempt_id: id, purpose, tries: tries + 1 }, { runAt: new Date(this.clock.now() + 120000) });
      }
    }
  }

  // ------------------------------------------------------------------ cancel (sync)
  async cancel(input, { correlationId } = {}) {
    const attempt = await this.attempts.byReference(input.attempt_reference);
    if (!attempt) throw Errors.notFound('Booking attempt', 'ATTEMPT_NOT_FOUND');
    const adapter = this.registry.byAccountId(attempt.account_id);
    if ([State.CANCELLED, State.CANCELLATION_REQUESTED, State.CANCELLATION_UNKNOWN].includes(attempt.state)) {
      return { attempt: await this.serialize(attempt), replayed: true };
    }
    if (attempt.state !== State.CONFIRMED) throw Errors.rejected('SUPPLIER_OPERATION_REJECTED', `NOT_CANCELLABLE: attempt is ${attempt.state}`);

    const requested = await this.attempts.transition(attempt, State.CANCELLATION_REQUESTED, {
      evidence: JSON.stringify({ ...(json(attempt.evidence) ?? {}), cancel_reason: String(input.reason ?? '').slice(0, 255), cancel_correlation_id: correlationId ?? null }),
    });
    const result = await adapter.cancel(attempt.partner_order_id, { attemptId: attempt.id, correlationId: attempt.core_correlation_id, operationKey: `cancel:${attempt.attempt_reference}` });
    const outcome = classifyCancel(result);
    if (outcome === Outcome.OK) {
      const payable = result.data?.amount_payable;
      const penalty = payable?.amount != null && payable?.currency_code ? parseDecimal(payable.amount, payable.currency_code) : null;
      const done = await this.attempts.transition(requested, State.CANCELLED, {
        provider_status: 'cancelled', last_request_id: result.requestId, terminal_at: this.now(),
        cancellation_penalty_minor: penalty ? penalty.minor.toString() : null,
      });
      return { attempt: await this.serialize(done), replayed: false };
    }
    if (outcome === Outcome.UNKNOWN) {
      const unk = await this.db.transaction(async (trx) => {
        const u = await this.attempts.transition(requested, State.CANCELLATION_UNKNOWN, { last_request_id: result.requestId, last_error_code: result.error ?? result.transportError ?? 'cancel_unknown' }, { trx });
        await this.queue.enqueue('booking.order_info', { attempt_id: attempt.id, purpose: 'cancel_reconcile', tries: 0 }, { runAt: new Date(this.clock.now() + 60000) }, trx);
        return u;
      });
      return { attempt: await this.serialize(unk), replayed: false };
    }
    const back = await this.attempts.transition(requested, State.CONFIRMED, { last_request_id: result.requestId, last_error_code: result.error ?? 'cancel_rejected' });
    throw Errors.rejected('SUPPLIER_OPERATION_REJECTED', `CANCEL_REJECTED: supplier rejected cancellation (${result.error})`, 422,
      { extra: { attempt: await this.serialize(back), provider: providerInfo(result) } });
  }

  // ------------------------------------------------------------------ queries (Laravel contract)
  async findAttempt(input, { caller } = {}) {
    if (input.attempt_reference !== undefined && (input.core_correlation_id !== undefined || input.partner_order_id !== undefined)) {
      throw Errors.validation('Invalid booking correlation lookup.');
    }
    if (input.attempt_reference !== undefined) {
      if (typeof input.attempt_reference !== 'string') throw Errors.validation('attempt_reference must be a string.');
      return this.attempts.byReference(input.attempt_reference);
    }
    if (input.partner_order_id !== undefined || input.core_correlation_id !== undefined) {
      if (caller && caller !== 'core') throw Errors.validation('Invalid booking correlation lookup.');
      if (typeof input.partner_order_id !== 'string' || !input.partner_order_id.trim() || typeof input.core_correlation_id !== 'string') {
        throw Errors.validation('Invalid booking correlation lookup.');
      }
      const adapter = this.registry.resolve({});
      const attempt = await this.attempts.byPartnerOrderId(adapter.account.id, input.partner_order_id.trim());
      return attempt && attempt.core_correlation_id === input.core_correlation_id ? attempt : null;
    }
    throw Errors.validation('attempt_reference or (core_correlation_id and partner_order_id) is required.');
  }

  /** Laravel bookingStatus: lookup + one bounded status poll (pollStatusOnce) when the booking is in flight. */
  async status(input, { caller } = {}) {
    let attempt = await this.findAttempt(input, { caller });
    if (!attempt) throw Errors.notFound('Booking attempt', 'ATTEMPT_NOT_FOUND');
    if ([State.FINISH_DISPATCHED, State.PROCESSING].includes(attempt.state) && attempt.finish_dispatched_at) {
      try {
        await this.runStatus({ attempt_id: attempt.id });
      } catch (e) {
        if (!['STATE_CONFLICT', 'INVALID_TRANSITION'].includes(e.code)) this.logger.warn({ err: e.message }, 'inline status poll failed');
      }
      attempt = await this.attempts.byId(attempt.id);
    }
    return { attempt: await this.serialize(attempt) };
  }

  /** Strictly read-only; never calls the supplier. Laravel terminalEvidence semantics. */
  async terminalEvidence(input, { caller } = {}) {
    if (caller && caller !== 'core') throw Errors.rejected('UNAUTHORIZED_SENDER', 'Terminal evidence retrieval is restricted to core sender.', 403);
    if (typeof input.core_correlation_id !== 'string' || !input.core_correlation_id.trim()
      || typeof input.partner_order_id !== 'string' || !input.partner_order_id.trim() || input.partner_order_id.length > 128) {
      throw Errors.validation('core_correlation_id and partner_order_id are required.');
    }
    const attempt = await this.findAttempt({ core_correlation_id: input.core_correlation_id, partner_order_id: input.partner_order_id }, { caller });
    if (!attempt) throw Errors.notFound('Booking attempt', 'ATTEMPT_NOT_FOUND');
    if (![State.CONFIRMED, State.REJECTED].includes(attempt.state)) {
      throw Errors.conflict('ATTEMPT_NOT_TERMINAL', 'Booking attempt has not reached a terminal supplier state.');
    }
    return { attempt: await this.serialize(attempt) };
  }

  /**
   * Read-only order info by partner_order_id (Laravel retrieveByPartnerOrderId result shape).
   * Unknown partner ids are still looked up (bookings made by the retired Laravel service share the ETG account).
   */
  async retrieve(input, { correlationId } = {}) {
    if (input.mode !== undefined || input.partner_order_ids !== undefined) {
      throw Errors.validation('Unsupported retrieval mode.');
    }
    const partnerOrderId = typeof input.partner_order_id === 'string' ? input.partner_order_id.trim() : '';
    if (!partnerOrderId) throw Errors.validation('partner_order_id is required.');
    const adapter = this.registry.resolve({});
    const attempt = await this.attempts.byPartnerOrderId(adapter.account.id, partnerOrderId);
    const providerId = attempt?.partner_order_id ?? partnerOrderId;
    const result = await adapter.retrieveOrders([providerId], { correlationId, attemptId: attempt?.id ?? null });
    const requestIds = result.requestId ? [result.requestId] : [];
    if (result.transportError || result.status !== 'ok' || result.error) {
      return { status: 'incomplete_retrieval', partner_order_id: partnerOrderId, order: null, error: result.error ?? result.transportError ?? 'provider_error', request_id: result.requestId ?? null, request_ids: requestIds };
    }
    const orders = (result.data?.orders ?? []).filter((o) => (o.partner_data?.order_id ?? providerId) === providerId);
    if (orders.length === 0) {
      return {
        status: 'incomplete_retrieval', partner_order_id: partnerOrderId, order: null, error: 'not_found_yet',
        propagation_note: 'Empty during expected propagation is not a failure; retry after 60-120s.',
        request_id: result.requestId ?? null, request_ids: requestIds,
      };
    }
    if (orders.length > 1) {
      return { status: 'invalid_or_contradictory', partner_order_id: partnerOrderId, error: 'multiple_orders', order: null, request_id: result.requestId ?? null, request_ids: requestIds };
    }
    const order = sanitizeOrder(orders[0]);
    const s = String(orders[0].status ?? '').toLowerCase();
    const mapped = ['completed', 'confirmed', 'ok'].includes(s) ? 'confirmed'
      : ['failed', 'rejected', 'cancelled'].includes(s) ? 'definitively_rejected'
        : ['processing', 'pending'].includes(s) ? 'in_flight' : 'incomplete_retrieval';
    const sid = order.order_id != null && /^\d+$/.test(String(order.order_id)) && Number(order.order_id) > 0 ? String(order.order_id) : null;
    return {
      status: mapped, partner_order_id: partnerOrderId, provider_partner_order_id: providerId, supplier_order_id: sid,
      order: { ...order, partner_data: { order_id: providerId } }, request_id: result.requestId ?? null, request_ids: requestIds,
    };
  }

  /** Laravel reconcileBooking: one status re-check for an unresolved attempt; never a new booking. */
  async reconcile(input) {
    const attempt = typeof input.attempt_reference === 'string' ? await this.attempts.byReference(input.attempt_reference) : null;
    if (!attempt) throw Errors.notFound('Booking attempt', 'ATTEMPT_NOT_FOUND');
    if ([State.FINISH_DISPATCHED, State.PROCESSING, State.RECONCILIATION_REQUIRED].includes(attempt.state)) {
      try {
        await this.runStatus({ attempt_id: attempt.id, reconcile: attempt.state === State.RECONCILIATION_REQUIRED });
      } catch (e) {
        if (!['STATE_CONFLICT', 'INVALID_TRANSITION'].includes(e.code)) throw e;
      }
    } else if (attempt.state === State.CANCELLATION_UNKNOWN) {
      await this.queue.enqueue('booking.order_info', { attempt_id: attempt.id, purpose: 'cancel_reconcile', tries: 0 }, { dedupeKey: `info:${attempt.id}` });
    }
    return { attempt: await this.serialize(await this.attempts.byId(attempt.id)) };
  }

  async financialEvidence(input) {
    const attempt = typeof input.attempt_reference === 'string' ? await this.attempts.byReference(input.attempt_reference) : null;
    if (!attempt) throw Errors.notFound('Booking attempt', 'ATTEMPT_NOT_FOUND');
    const m = (v) => (v === null || v === undefined ? null : minorToJson(v));
    return {
      financial_evidence: {
        supplier_code: 'ratehawk',
        supplier_account: this.registry.byAccountId(attempt.account_id).account.alias,
        environment: this.contractEnvironment,
        supplier_booking_reference: attempt.supplier_order_id,
        partner_order_id: attempt.requested_partner_order_id ?? attempt.partner_order_id,
        supplier_booking_status: attemptContract(attempt).state,
        quoted_supplier_cost_minor: m(attempt.net_amount_minor),
        confirmed_supplier_payable_minor: m(attempt.verified_liability_minor),
        cancellation_penalty_minor: m(attempt.cancellation_penalty_minor),
        currency: attempt.currency,
        verification_status: attempt.liability_verification_status,
        evidence_timestamp: attempt.updated_at ? new Date(attempt.updated_at).toISOString() : null,
      },
    };
  }

  /**
   * Laravel recoveryEvidence: proves that a rejected certification commit created no supplier attempt and no event,
   * that exactly one idempotency record failed with 422, and that exactly one commitment was consumed.
   */
  async recoveryEvidence(input) {
    const str = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
    if (!str(input.idempotency_key, 128) || !str(input.partner_order_id, 128)) throw Errors.validation('idempotency_key and partner_order_id are required.');
    if (!input.started_at || Number.isNaN(Date.parse(input.started_at)) || !input.completed_at || Number.isNaN(Date.parse(input.completed_at))
      || Date.parse(input.completed_at) < Date.parse(input.started_at)) {
      throw Errors.validation('started_at and completed_at must be dates (completed_at >= started_at).');
    }
    if (!str(input.core_attempt_reference, 128)) throw Errors.validation('core_attempt_reference is required for exact commitment authorization correlation.');

    const [{ n: attempts }] = await this.db('booking_attempts').where({ idempotency_key: input.idempotency_key })
      .orWhere({ requested_partner_order_id: input.partner_order_id }).orWhere({ partner_order_id: input.partner_order_id }).count({ n: '*' });
    const [{ n: events }] = await this.db('outbox_events').where({ idempotency_key: input.idempotency_key }).count({ n: '*' });
    const idemRows = await this.db('internal_idempotency_keys').where({ operation: COMMIT_OPERATION, idempotency_key: input.idempotency_key });
    const idem = idemRows.length === 1 ? idemRows[0] : null;
    const idemPayload = idem ? (json(idem.response_payload) ?? {}) : {};
    const commitments = await this.db('commitment_authorizations').where({ core_attempt_reference: input.core_attempt_reference });
    const commitment = commitments.length === 1 ? commitments[0] : null;

    const result = {
      standalone_attempts: Number(attempts),
      standalone_outbox_events: Number(events),
      idempotency_count: idemRows.length,
      idempotency_status: idem?.status ?? null,
      idempotency_http_status: idem ? Number(idem.http_status ?? 0) : null,
      idempotency_error_code: idemPayload.error_code ?? null,
      provenance_rejection_marker: idemPayload.provenance_rejection_marker === true || idemPayload.error_code === 'INVALID_CERTIFICATION_PROVENANCE',
      commitment_authorizations: commitments.length,
      commitment_id: commitment?.commitment_id ?? null,
      commitment_authorization_type: commitment?.authorization_type ?? null,
      commitment_consumed: Boolean(commitment?.consumed_at),
    };
    result.verified_clean = result.standalone_attempts === 0 && result.standalone_outbox_events === 0 && result.idempotency_count === 1
      && result.idempotency_status === 'reconciliation_required' && result.idempotency_http_status === 422
      && ['BOOKING_COMMIT_ERROR', 'INVALID_CERTIFICATION_PROVENANCE'].includes(result.idempotency_error_code)
      && result.commitment_authorizations === 1 && result.commitment_authorization_type === 'isolated_certification' && result.commitment_consumed;
    return result;
  }

  /** Crash recovery: dispatched attempts without an active status job get one (never re-finish). */
  async recoverOrphans() {
    const rows = await this.db('booking_attempts').whereIn('state', [State.FINISH_DISPATCHED, State.PROCESSING]).select('id');
    for (const r of rows) await this.queue.enqueue('booking.status', { attempt_id: r.id }, { dedupeKey: `status:${r.id}` });
    const forms = await this.db('booking_attempts').whereIn('state', [State.COMMIT_ACCEPTED, State.FORM_REQUESTED]).select('id');
    for (const r of forms) await this.queue.enqueue('booking.form', { attempt_id: r.id }, { dedupeKey: `form:${r.id}` });
    const ready = await this.db('booking_attempts').where({ state: State.FORM_READY }).select('id');
    for (const r of ready) await this.queue.enqueue('booking.finish', { attempt_id: r.id }, { dedupeKey: `finish:${r.id}` });
    return rows.length + forms.length + ready.length;
  }
}

/** Guest rooms must match the quoted ordered occupancy exactly (adults/children/ages per room). */
export function validateGuestComposition(rooms, occupancy, { leadOnly = false } = {}) {
  if (leadOnly) {
    // Laravel parity: a single lead guest (first_name/last_name, no rooms[]) is accepted for one room without children.
    if (occupancy.length !== 1 || occupancy[0].children.length > 0) {
      throw Errors.validation('Explicit rooms[] payload with child ages is required when quote includes children or several rooms.');
    }
    return;
  }
  if (rooms.length !== occupancy.length) throw Errors.validation(`guest_details must contain ${occupancy.length} rooms`);
  rooms.forEach((room, i) => {
    const adults = room.guests.filter((g) => !g.is_child);
    const children = room.guests.filter((g) => g.is_child);
    if (adults.length !== occupancy[i].adults) throw Errors.validation(`room ${i + 1}: expected ${occupancy[i].adults} adults`);
    if (!adults.some((g) => g.first_name && g.last_name)) throw Errors.validation(`room ${i + 1}: at least one named adult is required`);
    const ages = children.map((g) => g.age).sort((a, b) => a - b);
    const expected = [...occupancy[i].children].sort((a, b) => a - b);
    if (canonicalJson(ages) !== canonicalJson(expected)) throw Errors.validation(`room ${i + 1}: children ages must be ${expected.join(',') || 'none'}`);
  });
}

function sanitizeOrder(o) {
  return {
    order_id: o.order_id ?? null,
    status: o.status ?? null,
    checkin_at: o.checkin_at ?? null,
    checkout_at: o.checkout_at ?? null,
    created_at: o.created_at ?? null,
    cancelled_at: o.cancelled_at ?? null,
    is_cancellable: o.is_cancellable ?? null,
    amount_sell: o.amount_sell ?? null,
    amount_payable: o.amount_payable ?? null,
    amount_refunded: o.amount_refunded ?? null,
    cancellation_info: o.cancellation_info ?? null,
    rooms_count: Array.isArray(o.rooms_data) ? o.rooms_data.length : null,
    hotel_hid: o.hotel_data?.hid ?? null,
  };
}

export { minorToJson };
