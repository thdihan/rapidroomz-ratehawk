// Booking lifecycle (handover §06): commit -> form (bounded retries w/ new partner_order_id)
// -> durable finish dispatch marker -> finish ONCE -> status polling until negotiated cutoff
// -> order info after propagation delay; cancellation with uncertain-outcome reconciliation.
//
// Rules enforced here:
//  * No network I/O inside DB transactions; local state committed BEFORE each non-idempotent call.
//  * Finish is never resent; after a crash only status-based recovery is used.
//  * Same idempotency key + same body => same attempt; different body => 409.
import crypto from 'node:crypto';
import { z } from 'zod';
import { Errors } from '../domain/errors.js';
import { State, TERMINAL } from '../domain/lifecycle.js';
import { Outcome, classifyForm, classifyFinish, classifyStatus, classifyCancel } from '../domain/etgErrors.js';
import { parseDecimal, minorToJson } from '../domain/money.js';
import { verifyCommitment } from '../security/commitment.js';
import { canonicalJson, sha256Hex } from '../security/canonical.js';
import { providerInfo } from '../providers/ratehawk/adapter.js';
import { serializeAttempt } from './attemptStore.js';
import { json } from '../store/db.js';

const NAME_RE = /^[\p{L}\p{M}' .-]{1,64}$/u;
const SANDBOX_SUFFIXES = ['unknown_success', 'unknown_soldout', 'unknown_book_limit'];

const guestSchema = z.object({
  first_name: z.string().trim().min(1).max(64).regex(NAME_RE).optional(),
  last_name: z.string().trim().min(1).max(64).regex(NAME_RE).optional(),
  is_child: z.boolean().default(false),
  age: z.number().int().min(0).max(17).optional(),
  gender: z.enum(['male', 'female']).optional(),
}).strict();

export const guestDetailsSchema = z.object({
  rooms: z.array(z.object({ guests: z.array(guestSchema).min(1).max(10) }).strict()).min(1).max(9),
  comment: z.string().max(500).optional(),
  arrival_datetime: z.string().max(32).optional(),
}).strict();

export class BookingService {
  constructor({ db, registry, cipher, clock, config, quotes, attempts, queue, logger }) {
    Object.assign(this, { db, registry, cipher, clock, config, quotes, attempts, queue, logger });
  }

  now() {
    return new Date(this.clock.now());
  }

  async serialize(attempt) {
    const account = await this.db('supplier_accounts').where({ id: attempt.account_id }).first();
    return serializeAttempt(attempt, account);
  }

  // ------------------------------------------------------------------ commit
  async commit(input, { correlationId, userIp } = {}) {
    const key = input.idempotency_key;
    if (typeof key !== 'string' || key.length < 8 || key.length > 128) throw Errors.validation('idempotency_key must be 8-128 chars');
    if (!input.core_correlation_id) throw Errors.validation('core_correlation_id is required');
    const adapter = this.registry.resolve(input);
    const bodyFingerprint = sha256Hex(canonicalJson({ ...input, certification_context: input.certification_context ?? null }));

    const existing = await this.db('booking_attempts').where({ account_id: adapter.account.id, idempotency_key: key }).first();
    if (existing) {
      if (existing.body_fingerprint !== bodyFingerprint) {
        throw Errors.conflict('IDEMPOTENCY_CONFLICT', 'idempotency_key was used with a different request body');
      }
      return { attempt: await this.serialize(existing), replayed: true };
    }

    const guests = guestDetailsSchema.safeParse(input.guest_details);
    if (!guests.success) throw Errors.validation('guest_details invalid', guests.error.issues);
    const quote = await this.quotes.load(input.quote_token_id);
    if (String(quote.account_id) !== String(adapter.account.id)) throw Errors.forbidden('quote belongs to another account', { reason: 'account_mismatch' });
    if (quote.stage !== 'prebook') throw Errors.validation('quote must be prebooked before commit', { reason: 'not_prebooked' });
    if (quote.status !== 'prebooked') throw Errors.conflict('QUOTE_NOT_AVAILABLE', `quote is ${quote.status}`);
    if (new Date(quote.expires_at).getTime() <= this.clock.now()) throw Errors.gone('QUOTE_EXPIRED', 'Prebooked quote expired; reselect the rate');
    if (quote.consent_fingerprint && input.consent_fingerprint !== quote.consent_fingerprint) {
      throw Errors.forbidden('price/condition change consent missing or stale', { reason: 'consent_required' });
    }

    verifyCommitment(input.commitment_authorization, {
      keys: this.config.security.commitmentKeys,
      environment: this.config.environment,
      supplierCode: adapter.supplierCode,
      supplierAccount: adapter.account.alias,
      quote: { id: quote.id, net_amount_minor: quote.net_amount_minor, currency: quote.currency },
      allowedTypes: this.config.security.allowedAuthorizationTypes,
      now: this.clock.now(),
    });

    validateGuestComposition(guests.data.rooms, json(quote.occupancy));

    let suffix = null;
    if (input.certification_context) {
      if (!['local', 'sandbox'].includes(this.config.environment)) throw Errors.forbidden('certification_context is not allowed in this environment');
      suffix = input.certification_context.partner_order_id_suffix ?? null;
      if (suffix && !SANDBOX_SUFFIXES.includes(suffix)) throw Errors.validation(`unsupported certification suffix ${suffix}`);
    }
    const ip = input.user_ip ?? userIp;
    if (!ip) throw Errors.validation('user_ip (actual trusted client IP) is required');

    const c = input.commitment_authorization;
    const attemptRef = crypto.randomUUID();
    let attempt;
    try {
      attempt = await this.db.transaction(async (trx) => {
        if (!(await this.quotes.consume(quote.id, trx))) throw Errors.conflict('QUOTE_NOT_AVAILABLE', 'quote already consumed');
        const [id] = await trx('booking_attempts').insert({
          attempt_reference: attemptRef,
          account_id: adapter.account.id,
          core_attempt_reference: c.core_attempt_reference ?? null,
          core_correlation_id: input.core_correlation_id,
          idempotency_key: key,
          body_fingerprint: bodyFingerprint,
          quote_id: quote.id,
          commitment_id: c.commitment_id,
          authorization_type: c.authorization_type,
          authorization_reference: c.authorization_reference,
          state: State.COMMIT_ACCEPTED,
          currency: quote.currency,
          net_amount_minor: quote.net_amount_minor,
          guest_details_enc: this.cipher.encrypt(guests.data),
          user_ip: ip,
          certification_suffix: suffix,
          evidence: JSON.stringify({ correlation_id: correlationId ?? null }),
        });
        const row = await trx('booking_attempts').where({ id }).first();
        await this.attempts.emit(row, 'supplier.booking.commit_accepted', trx);
        await this.queue.enqueue('booking.form', { attempt_id: id }, { dedupeKey: `form:${id}` }, trx);
        return row;
      });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        const again = await this.db('booking_attempts').where({ account_id: adapter.account.id, idempotency_key: key }).first();
        if (again && again.body_fingerprint === bodyFingerprint) return { attempt: await this.serialize(again), replayed: true };
        throw Errors.conflict('IDEMPOTENCY_CONFLICT', 'concurrent commit with the same idempotency key or quote');
      }
      throw err;
    }
    return { attempt: await this.serialize(attempt), replayed: false };
  }

  partnerOrderId(attempt, seq) {
    const base = `${this.config.ratehawk.partnerOrderPrefix}-${attempt.attempt_reference.replace(/-/g, '').slice(0, 20)}-${seq}`;
    return attempt.certification_suffix ? `${base}-${attempt.certification_suffix}` : base;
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
      language: quote.language,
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
      partner: { partner_order_id: attempt.partner_order_id },
      language: quote.language,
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
        await this.attempts.touch(attempt, { liability_verification_status: 'order_info_unavailable' }, { emit: true, eventType: 'supplier.booking.order_info_unavailable' });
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
        updated = await this.attempts.touch(fresh, patch, { trx, emit: true, eventType: 'supplier.booking.order_info' });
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
    if (!attempt) throw Errors.notFound('Attempt');
    const adapter = this.registry.byAccountId(attempt.account_id);
    this.registry.resolve({ ...input, supplier_account: input.supplier_account ?? adapter.account.alias });
    if ([State.CANCELLED, State.CANCELLATION_REQUESTED, State.CANCELLATION_UNKNOWN].includes(attempt.state)) {
      return { attempt: await this.serialize(attempt), replayed: true };
    }
    if (attempt.state !== State.CONFIRMED) throw Errors.conflict('NOT_CANCELLABLE', `attempt is ${attempt.state}`);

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
    throw Errors.conflict('CANCEL_REJECTED', `Supplier rejected cancellation: ${result.error}`, { attempt: await this.serialize(back), provider: providerInfo(result) });
  }

  // ------------------------------------------------------------------ queries
  async status(input) {
    let attempt;
    if (input.attempt_reference) attempt = await this.attempts.byReference(input.attempt_reference);
    else if (input.partner_order_id) {
      const adapter = this.registry.resolve(input);
      attempt = await this.attempts.byPartnerOrderId(adapter.account.id, input.partner_order_id);
      if (attempt && input.core_correlation_id && attempt.core_correlation_id !== input.core_correlation_id) attempt = null;
    } else throw Errors.validation('attempt_reference or partner_order_id is required');
    if (!attempt) throw Errors.notFound('Attempt');
    const aliases = await this.db('provider_form_aliases').where({ attempt_id: attempt.id }).orderBy('sequence')
      .select('sequence', 'partner_order_id', 'form_state', 'finish_dispatched_at', 'provider_request_id', 'last_error_code');
    return { attempt: await this.serialize(attempt), form_aliases: aliases };
  }

  async terminalEvidence(input) {
    const { attempt } = await this.status(input);
    if (!TERMINAL.has(attempt.state) && attempt.state !== State.CONFIRMED) {
      return { attempt, terminal: false, evidence: null };
    }
    const tx = await this.db('supplier_transactions').where({ attempt_id: (await this.attempts.byReference(attempt.attempt_reference)).id })
      .orderBy('id').select('operation', 'http_status', 'provider_status', 'provider_error', 'transport_error', 'provider_request_id', 'created_at');
    return { attempt, terminal: true, evidence: { transactions: tx } };
  }

  /** Read-only order info by exact partner_order_id (after propagation). */
  async retrieve(input, { correlationId } = {}) {
    if (!input.partner_order_id) throw Errors.validation('partner_order_id is required');
    const adapter = this.registry.resolve(input);
    const attempt = await this.attempts.byPartnerOrderId(adapter.account.id, input.partner_order_id);
    if (!attempt) throw Errors.forbidden('partner_order_id does not belong to this account/environment', { reason: 'unknown_order' });
    const result = await adapter.retrieveOrders([input.partner_order_id], { correlationId, attemptId: attempt.id });
    adapter.ensureOk(result, 'ORDER_INFO');
    const orders = (result.data?.orders ?? []).filter((o) => (o.partner_data?.order_id ?? input.partner_order_id) === input.partner_order_id);
    return {
      partner_order_id: input.partner_order_id,
      found: orders.length > 0,
      propagation_note: orders.length ? null : 'Empty during expected propagation is not a failure; retry after 60-120s.',
      orders: orders.map(sanitizeOrder),
      provider: providerInfo(result),
    };
  }

  /** Core-supplied recovery evidence: recorded and triggers status reconciliation; never marks success. */
  async recoveryEvidence(input, { correlationId } = {}) {
    if (!input.idempotency_key || !input.partner_order_id) throw Errors.validation('idempotency_key and partner_order_id are required');
    const adapter = this.registry.resolve(input);
    const attempt = await this.attempts.byPartnerOrderId(adapter.account.id, input.partner_order_id);
    if (!attempt || attempt.idempotency_key !== input.idempotency_key) throw Errors.notFound('Attempt');
    await this.db('audit_log').insert({
      actor: 'core', action: 'recovery_evidence', environment: this.config.environment, account_alias: adapter.account.alias,
      correlation_id: correlationId ?? null, subject: attempt.attempt_reference, outcome: 'recorded',
      details: JSON.stringify({ started_at: input.started_at ?? null, completed_at: input.completed_at ?? null, core_attempt_reference: input.core_attempt_reference ?? null }),
    });
    if ([State.FINISH_DISPATCHED, State.PROCESSING].includes(attempt.state)) {
      await this.queue.enqueue('booking.status', { attempt_id: attempt.id }, { dedupeKey: `status:${attempt.id}` });
    } else if (attempt.state === State.RECONCILIATION_REQUIRED) {
      await this.queue.enqueue('booking.reconcile', { attempt_id: attempt.id, tries: 0 }, { dedupeKey: `reconcile:${attempt.id}` });
    }
    return { attempt: await this.serialize(attempt), recorded: true, automatic_success: false };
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
export function validateGuestComposition(rooms, occupancy) {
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
