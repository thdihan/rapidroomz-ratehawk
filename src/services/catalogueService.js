// Official content ingestion (handover §04): dump URL -> bounded streaming download ->
// (zstd) decompress -> JSON-lines validation into a staged generation -> integrity thresholds ->
// publication (upsert, projection cursor) -> full-generation deactivation only when safe.
// Live prices/availability are NEVER imported as static content.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { Transform } from 'node:stream';
import { Errors } from '../domain/errors.js';
import { rgExtSignature } from '../domain/rgExt.js';
import { canonicalJson, sha256Hex } from '../security/canonical.js';
import { json } from '../store/db.js';

const ACTIVE_STATES = ['claimed', 'downloading', 'staging', 'publishing'];

export class CatalogueService {
  constructor({ db, registry, clock, config, queue, logger }) {
    Object.assign(this, { db, registry, clock, config, queue, logger });
  }

  now() {
    return new Date(this.clock.now());
  }

  /** Request a sync run; serialized per account (no overlapping region/full/incremental). */
  async requestSync(input, { actor = 'core' } = {}) {
    const adapter = this.registry.resolve(input);
    const mode = input.mode;
    if (!['region', 'full', 'incremental', 'hotels'].includes(mode)) throw Errors.validation('mode must be region|full|incremental|hotels');
    let hids = null;
    if (mode === 'hotels') {
      hids = (input.hids ?? []).map(Number);
      if (!hids.length || hids.length > 100 || !hids.every((h) => Number.isSafeInteger(h) && h > 0)) throw Errors.validation('hids must be 1-100 integers');
    }
    const language = input.language ?? this.config.catalogue.language;
    const runUuid = crypto.randomUUID();
    await this.db.transaction(async (trx) => {
      const active = await trx('catalogue_runs').where({ account_id: adapter.account.id }).whereIn('state', ACTIVE_STATES)
        .andWhere('lease_until', '>', this.now()).forUpdate().first();
      if (active) throw Errors.conflict('CATALOGUE_SYNC_IN_PROGRESS', `run ${active.run_uuid} (${active.mode}) is active`);
      await trx('catalogue_runs').insert({
        run_uuid: runUuid, account_id: adapter.account.id, mode, language, inventory: this.config.catalogue.inventory,
        state: 'claimed', data_source: adapter.isMock ? 'mock' : 'official', started_at: this.now(),
        lease_until: new Date(this.clock.now() + 6 * 3600 * 1000),
      });
      await this.queue.enqueue('catalogue.sync', { run_uuid: runUuid, hids }, { dedupeKey: `catalogue:${runUuid}`, maxAttempts: 1 }, trx);
    });
    await this.db('audit_log').insert({
      actor, action: 'catalogue_sync_requested', environment: this.config.environment, account_alias: adapter.account.alias,
      subject: runUuid, outcome: 'queued', details: JSON.stringify({ mode, language, hids }),
    });
    return this.runSummary(runUuid);
  }

  async runSummary(runUuid) {
    const r = await this.db('catalogue_runs').where({ run_uuid: runUuid }).first();
    if (!r) throw Errors.notFound('Catalogue run');
    return {
      run_id: r.run_uuid, generation_id: Number(r.id), mode: r.mode, language: r.language, state: r.state, data_source: r.data_source,
      source_last_update: r.source_last_update, artifact_sha256: r.artifact_sha256, bytes: r.bytes ? Number(r.bytes) : null,
      rows_total: r.rows_total, rows_upserted: r.rows_upserted, rows_unchanged: r.rows_unchanged, rows_quarantined: r.rows_quarantined,
      rows_deactivated: r.rows_deactivated, error: r.error, started_at: r.started_at, completed_at: r.completed_at,
    };
  }

  async listRuns(limit = 20) {
    const rows = await this.db('catalogue_runs').orderBy('id', 'desc').limit(Math.min(limit, 100)).select('run_uuid');
    return Promise.all(rows.map((r) => this.runSummary(r.run_uuid)));
  }

  // ------------------------------------------------------------ job execution
  async executeRun({ run_uuid: runUuid, hids }) {
    const run = await this.db('catalogue_runs').where({ run_uuid: runUuid }).first();
    if (!run || run.state !== 'claimed') return;
    const adapter = this.registry.byAccountId(run.account_id);
    const update = (patch) => this.db('catalogue_runs').where({ id: run.id }).update(patch);
    try {
      if (run.mode === 'hotels') {
        await update({ state: 'staging' });
        let total = 0;
        for (const hid of hids) {
          const r = await adapter.hotelInfo(hid, run.language);
          await this.db('catalogue_staging').insert({ run_id: run.id, external_id: hid, payload: JSON.stringify(r.data) });
          total += 1;
        }
        await update({ rows_total: total, source_last_update: this.now().toISOString() });
      } else {
        const dump = run.mode === 'region' ? await adapter.regionDump()
          : run.mode === 'full' ? await adapter.hotelDump({ language: run.language, inventory: run.inventory })
            : await adapter.incrementalDump({ language: run.language, inventory: run.inventory });
        const url = dump.data?.url;
        if (!url) throw new Error('Dump response has no URL');
        await update({ state: 'downloading', source_last_update: dump.data?.last_update ?? null });
        const stats = await this.stage(run, adapter, url);
        await update({ state: 'staging', ...stats });
        const ratio = stats.rows_total ? stats.rows_quarantined / stats.rows_total : 1;
        if (stats.rows_total === 0 || ratio > this.config.catalogue.maxQuarantineRatio) {
          await this.reject(run, `integrity threshold failed: ${stats.rows_quarantined}/${stats.rows_total} quarantined`);
          return;
        }
      }
      await update({ state: 'publishing' });
      const published = run.mode === 'region' ? await this.publishRegions(run) : await this.publishHotels(run, adapter);
      await update({ state: 'published', ...published, completed_at: this.now(), lease_until: null });
      await this.db('catalogue_staging').where({ run_id: run.id }).del();
      this.logger.info({ run: runUuid, mode: run.mode, ...published }, 'catalogue generation published');
    } catch (err) {
      this.logger.error({ err, run: runUuid }, 'catalogue run failed; previous generation kept');
      await update({ state: 'failed', error: String(err.message).slice(0, 2000), completed_at: this.now(), lease_until: null });
      await this.db('catalogue_staging').where({ run_id: run.id }).del();
    }
  }

  async reject(run, reason) {
    await this.db('catalogue_runs').where({ id: run.id }).update({ state: 'rejected', error: reason, completed_at: this.now(), lease_until: null });
    await this.db('catalogue_staging').where({ run_id: run.id }).del();
    this.logger.warn({ run: run.run_uuid, reason }, 'catalogue generation rejected; previous generation kept');
  }

  /** Stream, hash, decompress and validate the artifact into catalogue_staging. */
  async stage(run, adapter, url) {
    const dl = await adapter.download(url);
    const max = this.config.catalogue.maxDownloadBytes;
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        bytes += chunk.length;
        if (bytes > max) return cb(new Error(`Dump exceeds CATALOGUE_MAX_DOWNLOAD_BYTES (${max})`));
        hash.update(chunk);
        return cb(null, chunk);
      },
    });
    let source = dl.stream.pipe(meter);
    if (dl.compressed) {
      if (typeof zlib.createZstdDecompress !== 'function') throw new Error('Node runtime lacks zstd support (need >= 22.15)');
      source = source.pipe(zlib.createZstdDecompress());
    }
    dl.stream.on('error', (e) => meter.destroy(e));
    const rl = readline.createInterface({ input: source, crlfDelay: Infinity });
    let line = 0; let total = 0; let quarantined = 0;
    let batch = [];
    const flush = async () => {
      if (batch.length) await this.db.batchInsert('catalogue_staging', batch, 500);
      batch = [];
    };
    for await (const raw of rl) {
      line += 1;
      if (!raw.trim()) continue;
      total += 1;
      let row;
      try {
        row = JSON.parse(raw);
      } catch {
        quarantined += 1;
        await this.quarantine(run.id, line, 'invalid_json', raw);
        continue;
      }
      const problem = run.mode === 'region' ? validateRegion(row) : validateHotel(row);
      if (problem) {
        quarantined += 1;
        await this.quarantine(run.id, line, problem, raw);
        continue;
      }
      batch.push({ run_id: run.id, external_id: run.mode === 'region' ? row.id : row.hid, payload: JSON.stringify(row) });
      if (batch.length >= 500) await flush();
    }
    await flush();
    return { rows_total: total, rows_quarantined: quarantined, bytes, artifact_sha256: hash.digest('hex') };
  }

  async quarantine(runId, line, reason, raw) {
    await this.db('catalogue_quarantine').insert({ run_id: runId, line_number: line, reason, sample: String(raw).slice(0, 1000) });
  }

  async *stagedRows(runId) {
    let after = 0;
    for (;;) {
      const rows = await this.db('catalogue_staging').where({ run_id: runId }).andWhere('id', '>', after).orderBy('id').limit(500);
      if (!rows.length) return;
      for (const r of rows) yield json(r.payload);
      after = rows[rows.length - 1].id;
    }
  }

  async publishRegions(run) {
    let upserted = 0;
    for await (const row of this.stagedRows(run.id)) {
      const name = typeof row.name === 'object' ? (row.name?.[run.language] ?? row.name?.en ?? null) : row.name ?? null;
      await this.db('supplier_regions').insert({
        account_id: run.account_id, external_region_id: row.id, name, type: row.type ?? null,
        country_code: row.country_code ?? null, iata: row.iata ?? null, raw: JSON.stringify(row), run_id: run.id, updated_at: this.now(),
      }).onConflict(['account_id', 'external_region_id']).merge();
      upserted += 1;
    }
    return { rows_upserted: upserted };
  }

  async publishHotels(run, adapter) {
    const isOfficial = !adapter.isMock;
    const dataSource = adapter.isMock ? 'mock' : 'official';
    let upserted = 0; let unchanged = 0; let deactivated = 0;
    for await (const row of this.stagedRows(run.id)) {
      const r = await this.upsertHotel(run, row, { isOfficial, dataSource });
      if (r === 'unchanged') unchanged += 1; else upserted += 1;
    }
    if (run.mode === 'full') {
      // Deactivate rows absent from a COMPLETE full generation only if it is not suspiciously small.
      const previousActive = Number((await this.db('supplier_hotels').where({ account_id: run.account_id, language: run.language, data_source: dataSource, is_active: true }).count({ n: '*' }).first()).n);
      const seen = upserted + unchanged;
      if (previousActive === 0 || seen >= previousActive * this.config.catalogue.fullPublishMinRatio) {
        const stale = await this.db('supplier_hotels').where({ account_id: run.account_id, language: run.language, data_source: dataSource, is_active: true })
          .andWhere((w) => w.whereNull('last_run_id').orWhere('last_run_id', '!=', run.id)).select('id');
        for (const s of stale) {
          await this.db.transaction(async (trx) => {
            const [cursor] = await trx('catalogue_projection_log').insert({ hotel_id: s.id });
            await trx('supplier_hotels').where({ id: s.id }).update({ is_active: false, projection_cursor: cursor });
          });
          deactivated += 1;
        }
      } else {
        this.logger.warn({ run: run.run_uuid, seen, previousActive }, 'full generation below publish ratio: deactivation skipped');
      }
    }
    // Incremental: never mass-deactivate absent rows; only explicit deleted/is_closed tombstones apply.
    return { rows_upserted: upserted, rows_unchanged: unchanged, rows_deactivated: deactivated };
  }

  async upsertHotel(run, row, { isOfficial, dataSource }) {
    const content = normalizeHotelContent(row);
    const contentHash = sha256Hex(canonicalJson(content));
    const hid = Number(row.hid);
    const active = !(row.deleted === true || row.is_closed === true);
    return this.db.transaction(async (trx) => {
      const existing = await trx('supplier_hotels').where({ account_id: run.account_id, hid, language: run.language }).forUpdate().first();
      const now = this.now();
      if (existing && existing.content_hash === contentHash && Boolean(existing.is_active) === active) {
        await trx('supplier_hotels').where({ id: existing.id }).update({ last_run_id: run.id, last_synced_at: now });
        return 'unchanged';
      }
      const fields = {
        account_id: run.account_id, hid, external_hotel_id: row.id ?? null, language: run.language, data_source: dataSource,
        is_official: isOfficial, is_active: active, name: content.name, country_code: content.country_code, city: content.city,
        region_id: content.region_id, address: content.address, star_rating: content.star_rating,
        check_in_time: content.check_in_time, check_out_time: content.check_out_time,
        latitude: content.latitude, longitude: content.longitude,
        metapolicy_struct: JSON.stringify(content.metapolicy_struct), metapolicy_extra_info: content.metapolicy_extra_info,
        description_struct: JSON.stringify(content.description_struct), amenities: JSON.stringify(content.amenities),
        images: JSON.stringify(content.images), content: JSON.stringify(content), content_hash: contentHash,
        last_run_id: run.id, source_last_update: run.source_last_update, last_synced_at: now,
      };
      let hotelId;
      if (existing) {
        hotelId = existing.id;
        await trx('supplier_hotels').where({ id: hotelId }).update(fields);
      } else {
        [hotelId] = await trx('supplier_hotels').insert(fields);
      }
      for (const rg of content.room_groups) {
        const sig = rgExtSignature(rg.rg_ext);
        await trx('supplier_rooms').insert({
          hotel_id: hotelId, external_room_id: String(rg.room_group_id), room_name: rg.name ?? null,
          rg_ext: JSON.stringify(rg.rg_ext ?? null), rg_ext_signature: sig.signature, images: JSON.stringify(rg.images ?? []),
          room_amenities: JSON.stringify(rg.room_amenities ?? []), content: JSON.stringify(rg), last_run_id: run.id, updated_at: now,
        }).onConflict(['hotel_id', 'external_room_id']).merge();
      }
      const [cursor] = await trx('catalogue_projection_log').insert({ hotel_id: hotelId });
      await trx('supplier_hotels').where({ id: hotelId }).update({ projection_cursor: cursor });
      return 'upserted';
    });
  }

  // ------------------------------------------------------------ projection for Core
  async projection({ after_id: afterId = 0, limit = 50, include_synthetic: includeSynthetic = false, ...rest }) {
    const adapter = this.registry.resolve(rest);
    const lim = Math.max(1, Math.min(Number(limit) || 50, 200));
    const after = Number(afterId) || 0;
    let q = this.db('supplier_hotels').where({ account_id: adapter.account.id }).andWhere('projection_cursor', '>', after)
      .orderBy('projection_cursor', 'asc').limit(lim + 1);
    if (!includeSynthetic) q = q.andWhere({ is_official: true });
    const rows = await q;
    const page = rows.slice(0, lim);
    const rooms = page.length ? await this.db('supplier_rooms').whereIn('hotel_id', page.map((r) => r.id)) : [];
    return {
      projections: page.map((h) => ({
        id: Number(h.id),
        cursor: Number(h.projection_cursor),
        hid: Number(h.hid),
        external_hotel_id: h.external_hotel_id,
        language: h.language,
        data_source: h.data_source,
        is_official: Boolean(h.is_official),
        is_active: Boolean(h.is_active),
        generation_id: h.last_run_id ? Number(h.last_run_id) : null,
        name: h.name,
        country_code: h.country_code,
        city: h.city,
        region_id: h.region_id ? Number(h.region_id) : null,
        address: h.address,
        star_rating: h.star_rating,
        latitude: h.latitude === null ? null : Number(h.latitude),
        longitude: h.longitude === null ? null : Number(h.longitude),
        check_in_time: h.check_in_time,
        check_out_time: h.check_out_time,
        metapolicy_struct: json(h.metapolicy_struct),
        metapolicy_extra_info: h.metapolicy_extra_info,
        description_struct: json(h.description_struct),
        amenities: json(h.amenities),
        images: json(h.images),
        source_last_update: h.source_last_update,
        last_synced_at: h.last_synced_at,
        rooms: rooms.filter((r) => r.hotel_id === h.id).map((r) => ({
          external_room_id: r.external_room_id,
          room_name: r.room_name,
          rg_ext: json(r.rg_ext),
          rg_ext_signature: r.rg_ext_signature,
          images: json(r.images),
          room_amenities: json(r.room_amenities),
        })),
      })),
      pagination: {
        after_id: after,
        next_after_id: rows.length > lim && page.length ? Number(page[page.length - 1].projection_cursor) : null,
        limit: lim,
        has_more: rows.length > lim,
        include_synthetic: Boolean(includeSynthetic),
      },
    };
  }

  /** Laravel hotels/details shape from the local projection (no provider call). */
  async hotelDetails(accountId, hid) {
    const h = await this.db('supplier_hotels').where({ account_id: accountId, hid }).orderBy('id', 'desc').first();
    if (!h) return null;
    const rooms = await this.db('supplier_rooms').where({ hotel_id: h.id });
    return {
      hid: Number(h.hid),
      external_hotel_id: h.external_hotel_id,
      data_source: h.data_source,
      is_official: Boolean(h.is_official),
      is_active: Boolean(h.is_active),
      name: h.name,
      country_code: h.country_code,
      city: h.city,
      address: h.address,
      star_rating: h.star_rating,
      latitude: h.latitude === null ? null : Number(h.latitude),
      longitude: h.longitude === null ? null : Number(h.longitude),
      check_in_time: h.check_in_time,
      check_out_time: h.check_out_time,
      metapolicy_struct: json(h.metapolicy_struct),
      metapolicy_extra_info: h.metapolicy_extra_info,
      amenities: json(h.amenities) ?? [],
      images: json(h.images) ?? [],
      rooms: rooms.map((r) => ({
        external_room_id: r.external_room_id,
        room_name: r.room_name,
        rg_ext: json(r.rg_ext),
        rg_ext_signature: r.rg_ext_signature,
        images: json(r.images) ?? [],
        room_amenities: json(r.room_amenities) ?? [],
      })),
    };
  }

  /** Scheduled jobs (only when CATALOGUE_AUTOSYNC=true). */
  async scheduledSync(mode) {
    if (!this.config.catalogue.autosync) return null;
    try {
      return await this.requestSync({ mode }, { actor: 'scheduler' });
    } catch (err) {
      if (err.code === 'CATALOGUE_SYNC_IN_PROGRESS') {
        this.logger.warn({ mode }, 'scheduled catalogue sync skipped: another run active');
        return null;
      }
      throw err;
    }
  }
}

function validateHotel(row) {
  if (!row || typeof row !== 'object') return 'not_object';
  if (!Number.isSafeInteger(Number(row.hid)) || Number(row.hid) <= 0) return 'missing_hid';
  if (row.deleted === true) return null; // tombstones may carry minimal data
  if (typeof row.name !== 'string' || !row.name.trim()) return 'missing_name';
  if (row.room_groups !== undefined && !Array.isArray(row.room_groups)) return 'invalid_room_groups';
  return null;
}

function validateRegion(row) {
  if (!row || typeof row !== 'object') return 'not_object';
  if (!Number.isSafeInteger(row.id)) return 'missing_region_id';
  return null;
}

export function normalizeHotelContent(row) {
  const images = Array.isArray(row.images_ext) ? row.images_ext.map((i) => ({ url: i.url, category: i.category_slug ?? null }))
    : Array.isArray(row.images) ? row.images.map((url) => ({ url, category: null })) : [];
  return {
    hid: Number(row.hid),
    id: row.id ?? null,
    name: row.name ?? null,
    address: row.address ?? null,
    postal_code: row.postal_code ?? null,
    country_code: row.region?.country_code ?? null,
    city: row.region?.name ?? null,
    region_id: row.region?.id ?? null,
    star_rating: Number.isInteger(row.star_rating) ? row.star_rating : null,
    check_in_time: row.check_in_time ?? null, // never invented
    check_out_time: row.check_out_time ?? null,
    latitude: typeof row.latitude === 'number' ? row.latitude : null,
    longitude: typeof row.longitude === 'number' ? row.longitude : null,
    metapolicy_struct: row.metapolicy_struct ?? null,
    metapolicy_extra_info: row.metapolicy_extra_info ?? null,
    policy_struct: row.policy_struct ?? null,
    description_struct: row.description_struct ?? null,
    amenities: row.amenity_groups ?? [],
    images,
    kind: row.kind ?? null,
    hotel_chain: row.hotel_chain ?? null,
    payment_methods: row.payment_methods ?? null,
    is_gender_specification_required: row.is_gender_specification_required ?? null,
    room_groups: Array.isArray(row.room_groups) ? row.room_groups.map((rg) => ({
      room_group_id: rg.room_group_id, name: rg.name ?? null, name_struct: rg.name_struct ?? null, rg_ext: rg.rg_ext ?? null,
      images: rg.images ?? (rg.images_ext ?? []).map((i) => i.url), room_amenities: rg.room_amenities ?? [], size: rg.size ?? null,
    })) : [],
  };
}
