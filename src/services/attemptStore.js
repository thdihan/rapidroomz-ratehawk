// Booking attempt persistence with monotonic versioned transitions. Every transition writes
// exactly one outbox event in the SAME transaction (transactional outbox).
import crypto from 'node:crypto';
import { canTransition, publicStatus } from '../domain/lifecycle.js';
import { minorToJson } from '../domain/money.js';
import { Errors } from '../domain/errors.js';
import { json } from '../store/db.js';

export class AttemptStore {
  constructor({ db, clock, environment }) {
    this.db = db;
    this.clock = clock;
    this.environment = environment;
  }

  now() {
    return new Date(this.clock.now());
  }

  async byId(id, trx = this.db) {
    return trx('booking_attempts').where({ id }).first();
  }

  async byReference(ref, trx = this.db) {
    return trx('booking_attempts').where({ attempt_reference: ref }).first();
  }

  async byPartnerOrderId(accountId, partnerOrderId) {
    const alias = await this.db('provider_form_aliases').where({ account_id: accountId, partner_order_id: partnerOrderId }).first();
    return alias ? this.byId(alias.attempt_id) : null;
  }

  /**
   * Transition with optimistic version check. Throws STATE_CONFLICT if the row moved.
   * Returns the updated row. Emits an outbox event unless `emit === false`.
   */
  async transition(attempt, to, patch = {}, { trx, emit = true, eventType } = {}) {
    const run = async (t) => {
      if (attempt.state !== to && !canTransition(attempt.state, to)) {
        throw Errors.conflict('INVALID_TRANSITION', `Cannot move attempt from ${attempt.state} to ${to}`);
      }
      const now = this.now();
      const nextVersion = attempt.version + 1;
      const n = await t('booking_attempts')
        .where({ id: attempt.id, version: attempt.version })
        .update({ ...patch, state: to, version: nextVersion, updated_at: now });
      if (n !== 1) throw Errors.conflict('STATE_CONFLICT', 'Attempt was modified concurrently');
      const updated = await t('booking_attempts').where({ id: attempt.id }).first();
      if (emit) await this.emit(updated, eventType ?? `supplier.booking.${to.toLowerCase()}`, t);
      return updated;
    };
    return trx ? run(trx) : this.db.transaction(run);
  }

  /** Update fields without a state change (still bumps version for monotonic ordering). */
  async touch(attempt, patch, { trx, emit = false, eventType } = {}) {
    const run = async (t) => {
      const n = await t('booking_attempts').where({ id: attempt.id, version: attempt.version })
        .update({ ...patch, version: attempt.version + 1, updated_at: this.now() });
      if (n !== 1) throw Errors.conflict('STATE_CONFLICT', 'Attempt was modified concurrently');
      const updated = await t('booking_attempts').where({ id: attempt.id }).first();
      if (emit) await this.emit(updated, eventType, t);
      return updated;
    };
    return trx ? run(trx) : this.db.transaction(run);
  }

  async emit(attempt, eventType, trx) {
    const account = await trx('supplier_accounts').where({ id: attempt.account_id }).first();
    const payload = {
      schema_version: '1',
      event_id: crypto.randomUUID(),
      event_type: eventType,
      event_version: attempt.version,
      occurred_at: this.now().toISOString(),
      supplier_code: account.supplier_code,
      supplier_account: account.alias,
      environment: account.environment,
      attempt: serializeAttempt(attempt, account),
    };
    await trx('outbox_events').insert({
      event_id: payload.event_id,
      attempt_id: attempt.id,
      event_type: eventType,
      event_version: attempt.version,
      transition_key: `${attempt.attempt_reference}:${attempt.version}`,
      payload: JSON.stringify(payload),
      state: 'pending',
      next_attempt_at: this.now(),
    }).onConflict('transition_key').ignore();
  }
}

const iso = (d) => (d ? new Date(d).toISOString() : null);
const minor = (v) => (v === null || v === undefined ? null : minorToJson(v));

/** Internal contract representation of an attempt (no guest PII, no provider hashes). */
export function serializeAttempt(a, account) {
  return {
    attempt_reference: a.attempt_reference,
    core_attempt_reference: a.core_attempt_reference,
    core_correlation_id: a.core_correlation_id,
    idempotency_key: a.idempotency_key,
    quote_token_id: a.quote_id,
    supplier_code: account?.supplier_code ?? 'ratehawk',
    supplier_account: account?.alias ?? null,
    environment: account?.environment ?? null,
    state: a.state,
    public_status: publicStatus(a.state),
    version: a.version,
    partner_order_id: a.partner_order_id,
    supplier_order_id: a.supplier_order_id,
    provider_status: a.provider_status,
    last_request_id: a.last_request_id,
    last_error_code: a.last_error_code,
    currency: a.currency,
    net_amount_minor: minor(a.net_amount_minor),
    verified_liability_minor: minor(a.verified_liability_minor),
    cancellation_penalty_minor: minor(a.cancellation_penalty_minor),
    liability_verification_status: a.liability_verification_status,
    form_attempts: a.form_attempts,
    poll_attempts: a.poll_attempts,
    finish_dispatched_at: iso(a.finish_dispatched_at),
    status_deadline_at: iso(a.status_deadline_at),
    confirmed_at: iso(a.confirmed_at),
    terminal_at: iso(a.terminal_at),
    created_at: iso(a.created_at),
    updated_at: iso(a.updated_at),
    evidence: json(a.evidence),
  };
}
