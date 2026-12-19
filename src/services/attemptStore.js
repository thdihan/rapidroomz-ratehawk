// Booking attempt persistence with monotonic versioned transitions. Every transition writes
// exactly one outbox event in the SAME transaction (transactional outbox).
import crypto from 'node:crypto';
import { canTransition, contractState } from '../domain/lifecycle.js';
import { eventEnvelope } from '../http/contract.js';
import { Errors } from '../domain/errors.js';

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
      // One event per change of the Laravel contract state (ratehawk.attempt.<state>); internal sub-steps that keep
      // the same contract state (e.g. FINISH_DISPATCHED -> PROCESSING, both in_flight) are not re-announced.
      const announce = Boolean(eventType) || contractState(attempt.state) !== contractState(to);
      if (emit && announce) await this.emit(updated, eventType ?? `ratehawk.attempt.${contractState(to)}`, t);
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
    const payload = eventEnvelope({
      eventId: crypto.randomUUID(),
      eventType,
      attempt,
      account,
      environment: this.environment,
      occurredAt: this.now().toISOString(),
    });
    await trx('outbox_events').insert({
      event_id: payload.event_id,
      attempt_id: attempt.id,
      idempotency_key: attempt.idempotency_key,
      event_type: eventType,
      event_version: attempt.version,
      transition_key: `${attempt.attempt_reference}:${attempt.version}`,
      payload: JSON.stringify(payload),
      state: 'pending',
      next_attempt_at: this.now(),
    }).onConflict('transition_key').ignore();
  }
}
