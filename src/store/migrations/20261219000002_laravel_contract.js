// Laravel internal-contract parity (ePorichoy/rapidroomz-ecosystem, supplier-engine/ratehawk):
//  * internal_idempotency_keys   <-> internal_api_idempotency_keys (per caller/account/env/operation/key)
//  * commitment_authorizations   <-> internal_commitment_authorizations (consumed at commit)
//  * booking_attempts.requested_partner_order_id: Core-supplied partner_order_id (first form alias)
//  * outbox_events.idempotency_key: ledger lookups for /bookings/recovery-evidence
// Forward-only, like the initial schema.

export async function up(knex) {
  await knex.schema.createTable('internal_idempotency_keys', (t) => {
    t.bigIncrements('id');
    t.string('caller', 32).notNullable();
    t.string('supplier_code', 32).notNullable();
    t.string('supplier_account', 64).notNullable();
    t.string('environment', 32).notNullable();
    t.string('operation', 64).notNullable();
    t.string('idempotency_key', 128).notNullable();
    t.string('request_fingerprint', 64).notNullable();
    t.string('status', 32).notNullable(); // in_progress | completed | reconciliation_required
    t.integer('http_status').nullable();
    t.json('response_payload').nullable();
    t.bigInteger('attempt_id').unsigned().nullable();
    t.datetime('expires_at', { precision: 3 }).notNullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.datetime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.unique(['caller', 'supplier_code', 'supplier_account', 'environment', 'operation', 'idempotency_key'], { indexName: 'internal_idem_unique' });
    t.index(['operation', 'idempotency_key']);
  });

  await knex.schema.createTable('commitment_authorizations', (t) => {
    t.bigIncrements('id');
    t.string('commitment_id', 96).notNullable().unique();
    t.string('core_attempt_reference', 96).notNullable();
    t.string('supplier_code', 32).notNullable();
    t.string('supplier_account', 64).notNullable();
    t.string('environment', 32).notNullable();
    t.string('quote_token_id', 96).notNullable();
    t.string('currency', 3).notNullable();
    t.bigInteger('authorized_amount_minor').notNullable();
    t.string('authorization_type', 32).notNullable();
    t.string('authorization_reference', 128).notNullable();
    t.datetime('expires_at', { precision: 3 }).notNullable();
    t.datetime('consumed_at', { precision: 3 }).nullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.index(['core_attempt_reference']);
  });

  await knex.schema.alterTable('booking_attempts', (t) => {
    t.string('requested_partner_order_id', 128).nullable();
    t.string('language', 8).nullable();
    t.string('certification_scenario', 64).nullable();
    t.string('certification_run_id', 96).nullable();
    t.index(['requested_partner_order_id']);
  });

  await knex.schema.alterTable('outbox_events', (t) => {
    t.string('idempotency_key', 128).nullable();
    t.index(['idempotency_key']);
  });
}

export async function down() {
  throw new Error('Forward-only migration: restore from backup instead of rolling back.');
}
