// Initial supplier gateway schema (handover §08). Forward-only, non-destructive.
// Conventions: UTC DATETIME(3), BIGINT minor amounts + explicit currency, unique keys scoped by account.

export async function up(knex) {
  await knex.schema.createTable('supplier_accounts', (t) => {
    t.bigIncrements('id');
    t.string('supplier_code', 32).notNullable();
    t.string('environment', 16).notNullable();
    t.string('alias', 64).notNullable();
    t.string('secret_ref', 128).notNullable(); // reference only, e.g. env:RATEHAWK_API_KEY — never raw keys
    t.json('capabilities').notNullable();
    t.json('limits').nullable();
    t.string('status', 16).notNullable().defaultTo('active');
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.datetime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.unique(['supplier_code', 'environment', 'alias']);
  });

  await knex.schema.createTable('catalogue_runs', (t) => {
    t.bigIncrements('id');
    t.uuid('run_uuid').notNullable().unique();
    t.bigInteger('account_id').unsigned().notNullable().references('supplier_accounts.id');
    t.string('mode', 16).notNullable(); // region | full | incremental | hotels
    t.string('language', 8).notNullable();
    t.string('inventory', 32).nullable();
    t.string('state', 24).notNullable(); // claimed | downloading | staging | published | failed | rejected
    t.string('data_source', 16).notNullable(); // official | mock
    t.string('source_last_update', 40).nullable();
    t.string('artifact_sha256', 64).nullable();
    t.bigInteger('bytes').nullable();
    t.integer('rows_total').notNullable().defaultTo(0);
    t.integer('rows_upserted').notNullable().defaultTo(0);
    t.integer('rows_unchanged').notNullable().defaultTo(0);
    t.integer('rows_quarantined').notNullable().defaultTo(0);
    t.integer('rows_deactivated').notNullable().defaultTo(0);
    t.text('error').nullable();
    t.string('lease_owner', 64).nullable();
    t.datetime('lease_until', { precision: 3 }).nullable();
    t.datetime('started_at', { precision: 3 }).notNullable();
    t.datetime('completed_at', { precision: 3 }).nullable();
    t.index(['account_id', 'mode', 'state']);
  });

  await knex.schema.createTable('supplier_regions', (t) => {
    t.bigIncrements('id');
    t.bigInteger('account_id').unsigned().notNullable().references('supplier_accounts.id');
    t.bigInteger('external_region_id').notNullable();
    t.string('name', 255).nullable();
    t.string('type', 32).nullable();
    t.string('country_code', 2).nullable();
    t.string('iata', 8).nullable();
    t.json('raw').nullable();
    t.bigInteger('run_id').unsigned().nullable();
    t.datetime('updated_at', { precision: 3 }).notNullable();
    t.unique(['account_id', 'external_region_id']);
    t.index(['country_code']);
  });

  await knex.schema.createTable('catalogue_projection_log', (t) => {
    t.bigIncrements('id'); // monotonic projection cursor
    t.bigInteger('hotel_id').unsigned().notNullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
  });

  await knex.schema.createTable('supplier_hotels', (t) => {
    t.bigIncrements('id');
    t.bigInteger('account_id').unsigned().notNullable().references('supplier_accounts.id');
    t.bigInteger('hid').notNullable();
    t.string('external_hotel_id', 191).nullable();
    t.string('language', 8).notNullable();
    t.string('data_source', 16).notNullable(); // official | mock
    t.boolean('is_official').notNullable().defaultTo(false);
    t.boolean('is_active').notNullable().defaultTo(true);
    t.string('name', 512).nullable();
    t.string('country_code', 2).nullable();
    t.string('city', 255).nullable();
    t.bigInteger('region_id').nullable();
    t.string('address', 1024).nullable();
    t.tinyint('star_rating').nullable();
    t.string('check_in_time', 16).nullable();
    t.string('check_out_time', 16).nullable();
    t.decimal('latitude', 10, 7).nullable();
    t.decimal('longitude', 10, 7).nullable();
    t.json('metapolicy_struct').nullable();
    t.text('metapolicy_extra_info').nullable();
    t.json('description_struct').nullable();
    t.json('amenities').nullable();
    t.json('images').nullable();
    t.json('content').nullable(); // full normalized official row
    t.string('content_hash', 64).notNullable();
    t.bigInteger('last_run_id').unsigned().nullable();
    t.string('source_last_update', 40).nullable();
    t.bigInteger('projection_cursor').unsigned().nullable();
    t.string('core_property_ref', 191).nullable(); // stable Core mapping reference (set by Core)
    t.datetime('last_synced_at', { precision: 3 }).notNullable();
    t.unique(['account_id', 'hid', 'language']);
    t.index(['projection_cursor']);
    t.index(['region_id']);
    t.index(['city']);
  });

  await knex.schema.createTable('supplier_rooms', (t) => {
    t.bigIncrements('id');
    t.bigInteger('hotel_id').unsigned().notNullable().references('supplier_hotels.id');
    t.string('external_room_id', 64).notNullable(); // room_group_id
    t.string('room_name', 512).nullable();
    t.json('rg_ext').nullable();
    t.string('rg_ext_signature', 64).nullable();
    t.json('images').nullable();
    t.json('room_amenities').nullable();
    t.json('content').nullable();
    t.bigInteger('last_run_id').unsigned().nullable();
    t.datetime('updated_at', { precision: 3 }).notNullable();
    t.unique(['hotel_id', 'external_room_id']);
    t.index(['hotel_id', 'rg_ext_signature']);
  });

  await knex.schema.createTable('catalogue_quarantine', (t) => {
    t.bigIncrements('id');
    t.bigInteger('run_id').unsigned().notNullable();
    t.integer('line_number').notNullable();
    t.string('reason', 255).notNullable();
    t.text('sample').nullable(); // truncated row sample
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.index(['run_id']);
  });

  // Staged generation rows: validated first, published only after integrity thresholds pass.
  await knex.schema.createTable('catalogue_staging', (t) => {
    t.bigIncrements('id');
    t.bigInteger('run_id').unsigned().notNullable();
    t.bigInteger('external_id').notNullable(); // hid or region id
    t.json('payload').notNullable();
    t.index(['run_id', 'id']);
  });

  await knex.schema.createTable('evidence_blobs', (t) => {
    t.bigIncrements('id');
    t.string('kind', 32).notNullable(); // provider_request | provider_response | guest_details | ...
    t.string('sha256', 64).notNullable();
    t.string('redaction_class', 16).notNullable().defaultTo('restricted');
    t.specificType('ciphertext', 'MEDIUMTEXT').notNullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
  });

  await knex.schema.createTable('offer_quotes', (t) => {
    t.uuid('id').primary();
    t.bigInteger('account_id').unsigned().notNullable().references('supplier_accounts.id');
    t.uuid('parent_quote_id').nullable();
    t.string('stage', 16).notNullable(); // hp | prebook
    t.string('status', 16).notNullable(); // available | superseded | prebooked | consumed | expired
    t.integer('version').notNullable().defaultTo(1);
    t.string('owner_fingerprint', 128).nullable();
    t.string('query_fingerprint', 64).notNullable();
    t.string('core_correlation_id', 128).nullable();
    t.bigInteger('hid').notNullable();
    t.date('checkin').notNullable();
    t.date('checkout').notNullable();
    t.string('residency', 2).notNullable();
    t.string('language', 8).notNullable();
    t.json('occupancy').notNullable();
    t.json('offer').notNullable(); // normalized public offer snapshot (no hashes)
    t.text('book_hash_enc').notNullable(); // encrypted provider hash
    t.string('rate_identity', 64).notNullable();
    t.string('terms_fingerprint', 64).notNullable();
    t.bigInteger('net_amount_minor').nullable();
    t.string('currency', 3).nullable();
    t.bigInteger('selling_min_minor').nullable();
    t.bigInteger('selling_max_minor').nullable();
    t.string('limits_currency', 3).nullable();
    t.string('consent_fingerprint', 64).nullable(); // set when prebook changed price/terms
    t.bigInteger('provider_evidence_id').unsigned().nullable();
    t.datetime('expires_at', { precision: 3 }).notNullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.datetime('consumed_at', { precision: 3 }).nullable();
    t.index(['expires_at']);
    t.index(['parent_quote_id']);
  });

  await knex.schema.createTable('prebook_records', (t) => {
    t.bigIncrements('id');
    t.uuid('selected_quote_id').notNullable();
    t.uuid('new_quote_id').nullable();
    t.string('selection_key', 128).notNullable(); // stable per selection
    t.string('request_fingerprint', 64).notNullable();
    t.integer('price_increase_percent').notNullable();
    t.string('result', 24).notNullable(); // prebook_ok | price_changed | conditions_changed | unavailable | error
    t.bigInteger('original_net_minor').nullable();
    t.bigInteger('new_net_minor').nullable();
    t.string('currency', 3).nullable();
    t.json('changes').nullable();
    t.json('response').notNullable(); // serialized response returned to Core (idempotent replay)
    t.string('provider_request_id', 128).nullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.unique(['selected_quote_id', 'selection_key']);
  });

  await knex.schema.createTable('booking_attempts', (t) => {
    t.bigIncrements('id');
    t.uuid('attempt_reference').notNullable().unique();
    t.bigInteger('account_id').unsigned().notNullable().references('supplier_accounts.id');
    t.string('core_attempt_reference', 128).nullable();
    t.string('core_correlation_id', 128).notNullable();
    t.string('idempotency_key', 128).notNullable();
    t.string('body_fingerprint', 64).notNullable();
    t.uuid('quote_id').notNullable();
    t.string('commitment_id', 128).notNullable();
    t.string('authorization_type', 32).notNullable();
    t.string('authorization_reference', 191).notNullable();
    t.string('state', 32).notNullable();
    t.integer('version').notNullable().defaultTo(1);
    t.string('partner_order_id', 256).nullable(); // chosen (finished) form id
    t.string('supplier_order_id', 64).nullable();
    t.string('provider_status', 64).nullable();
    t.string('last_request_id', 128).nullable();
    t.string('last_error_code', 64).nullable();
    t.string('currency', 3).notNullable();
    t.bigInteger('net_amount_minor').notNullable();
    t.bigInteger('verified_liability_minor').nullable();
    t.bigInteger('cancellation_penalty_minor').nullable();
    t.string('liability_verification_status', 24).notNullable().defaultTo('unverified');
    t.integer('form_attempts').notNullable().defaultTo(0);
    t.integer('poll_attempts').notNullable().defaultTo(0);
    t.text('guest_details_enc').notNullable();
    t.string('user_ip', 64).nullable();
    t.string('certification_suffix', 64).nullable();
    t.datetime('finish_dispatched_at', { precision: 3 }).nullable();
    t.datetime('status_deadline_at', { precision: 3 }).nullable();
    t.datetime('confirmed_at', { precision: 3 }).nullable();
    t.datetime('terminal_at', { precision: 3 }).nullable();
    t.json('evidence').nullable(); // summary pointers (no PII)
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.datetime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.unique(['account_id', 'idempotency_key']);
    t.unique(['quote_id']); // one attempt per prebooked quote
    t.index(['core_correlation_id']);
    t.index(['state']);
  });

  await knex.schema.createTable('provider_form_aliases', (t) => {
    t.bigIncrements('id');
    t.bigInteger('attempt_id').unsigned().notNullable().references('booking_attempts.id');
    t.bigInteger('account_id').unsigned().notNullable();
    t.integer('sequence').notNullable();
    t.string('partner_order_id', 256).notNullable();
    t.string('supplier_order_id', 64).nullable();
    t.string('form_state', 24).notNullable(); // requested | ready | retired | failed | chosen
    t.json('payment_types').nullable();
    t.string('form_amount', 32).nullable();
    t.string('form_currency', 3).nullable();
    t.datetime('finish_dispatched_at', { precision: 3 }).nullable();
    t.string('provider_request_id', 128).nullable();
    t.string('last_error_code', 64).nullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.unique(['account_id', 'partner_order_id']);
    t.unique(['attempt_id', 'sequence']);
  });

  await knex.schema.createTable('supplier_transactions', (t) => {
    t.bigIncrements('id');
    t.bigInteger('account_id').unsigned().notNullable();
    t.bigInteger('attempt_id').unsigned().nullable();
    t.string('operation', 48).notNullable(); // endpoint name
    t.string('operation_key', 191).nullable();
    t.string('correlation_id', 128).nullable();
    t.integer('http_status').nullable();
    t.string('provider_status', 32).nullable();
    t.string('provider_error', 64).nullable();
    t.string('transport_error', 32).nullable();
    t.string('provider_request_id', 128).nullable();
    t.integer('duration_ms').nullable();
    t.bigInteger('request_evidence_id').unsigned().nullable();
    t.bigInteger('response_evidence_id').unsigned().nullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.index(['attempt_id']);
    t.index(['operation', 'created_at']);
    t.index(['correlation_id']);
  });

  await knex.schema.createTable('supplier_liabilities', (t) => {
    t.bigIncrements('id');
    t.bigInteger('attempt_id').unsigned().notNullable().references('booking_attempts.id');
    t.string('supplier_order_id', 64).nullable();
    t.bigInteger('net_minor').notNullable();
    t.string('currency', 3).notNullable();
    t.bigInteger('verified_minor').nullable();
    t.bigInteger('cancellation_penalty_minor').nullable();
    t.string('status', 24).notNullable();
    t.integer('version').notNullable();
    t.bigInteger('evidence_id').unsigned().nullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.unique(['attempt_id', 'version']);
  });

  await knex.schema.createTable('operation_claims', (t) => {
    t.bigIncrements('id');
    t.bigInteger('account_id').unsigned().notNullable();
    t.string('operation', 48).notNullable();
    t.string('operation_key', 191).notNullable();
    t.string('fingerprint', 64).notNullable();
    t.string('state', 16).notNullable(); // claimed | dispatched | completed | failed
    t.string('lease_owner', 64).nullable();
    t.datetime('lease_until', { precision: 3 }).nullable();
    t.json('result').nullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.datetime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.unique(['account_id', 'operation', 'operation_key']);
  });

  await knex.schema.createTable('jobs', (t) => {
    t.bigIncrements('id');
    t.string('type', 48).notNullable();
    t.string('dedupe_key', 191).nullable().unique();
    t.json('payload').notNullable();
    t.string('state', 16).notNullable(); // pending | running | done | failed | dead
    t.integer('attempts').notNullable().defaultTo(0);
    t.integer('max_attempts').notNullable().defaultTo(25);
    t.datetime('run_at', { precision: 3 }).notNullable();
    t.datetime('deadline_at', { precision: 3 }).nullable();
    t.string('lease_owner', 64).nullable();
    t.datetime('lease_until', { precision: 3 }).nullable();
    t.text('last_error').nullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.datetime('updated_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.index(['state', 'run_at']);
  });

  await knex.schema.createTable('outbox_events', (t) => {
    t.bigIncrements('id');
    t.uuid('event_id').notNullable().unique();
    t.bigInteger('attempt_id').unsigned().nullable();
    t.string('event_type', 64).notNullable();
    t.integer('event_version').notNullable();
    t.string('transition_key', 191).notNullable().unique(); // one event per logical transition
    t.json('payload').notNullable();
    t.string('state', 16).notNullable(); // pending | delivered | dead
    t.integer('delivery_attempts').notNullable().defaultTo(0);
    t.datetime('next_attempt_at', { precision: 3 }).notNullable();
    t.datetime('acked_at', { precision: 3 }).nullable();
    t.text('last_error').nullable();
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.index(['state', 'next_attempt_at']);
  });

  await knex.schema.createTable('request_nonces', (t) => {
    t.string('key_id', 64).notNullable();
    t.string('nonce', 128).notNullable();
    t.datetime('expires_at', { precision: 3 }).notNullable();
    t.primary(['key_id', 'nonce']);
    t.index(['expires_at']);
  });

  await knex.schema.createTable('rate_limit_buckets', (t) => {
    t.string('bucket_key', 191).notNullable();
    t.bigInteger('window_start').notNullable(); // epoch seconds
    t.integer('count').notNullable().defaultTo(0);
    t.primary(['bucket_key', 'window_start']);
  });

  await knex.schema.createTable('audit_log', (t) => {
    t.bigIncrements('id');
    t.string('actor', 64).notNullable();
    t.string('action', 64).notNullable();
    t.string('environment', 16).notNullable();
    t.string('account_alias', 64).nullable();
    t.string('correlation_id', 128).nullable();
    t.string('request_id', 128).nullable();
    t.string('subject', 191).nullable();
    t.string('outcome', 32).notNullable();
    t.json('details').nullable(); // redacted
    t.datetime('created_at', { precision: 3 }).notNullable().defaultTo(knex.raw('CURRENT_TIMESTAMP(3)'));
    t.index(['action', 'created_at']);
    t.index(['correlation_id']);
  });
}

export async function down() {
  // Forward-only: destructive rollback of the supplier schema is intentionally not provided.
  throw new Error('Irreversible migration: restore from backup instead of rolling back.');
}
