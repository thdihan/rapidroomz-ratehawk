// Durable MySQL job queue with leases (handover §08 "Durable jobs"): survives restarts,
// reclaims expired leases, uses SELECT ... FOR UPDATE SKIP LOCKED for multi-worker safety.
import crypto from 'node:crypto';

export class JobQueue {
  constructor({ db, clock, leaseSeconds = 60 }) {
    this.db = db;
    this.clock = clock;
    this.leaseSeconds = leaseSeconds;
  }

  now() {
    return new Date(this.clock.now());
  }

  /** Enqueue in the caller's transaction when given. dedupeKey prevents duplicate ACTIVE jobs. */
  async enqueue(type, payload, { runAt, dedupeKey = null, deadlineAt = null, maxAttempts = 25 } = {}, trx = this.db) {
    const row = {
      type,
      dedupe_key: dedupeKey,
      payload: JSON.stringify(payload ?? {}),
      state: 'pending',
      run_at: runAt ?? this.now(),
      deadline_at: deadlineAt,
      max_attempts: maxAttempts,
    };
    if (dedupeKey) {
      await trx('jobs').insert(row).onConflict('dedupe_key').ignore();
    } else {
      await trx('jobs').insert(row);
    }
  }

  /** Move a pending deduplicated job earlier (never later). */
  async bringForward(dedupeKey, runAt) {
    await this.db('jobs').where({ dedupe_key: dedupeKey, state: 'pending' }).andWhere('run_at', '>', runAt)
      .update({ run_at: runAt, updated_at: this.now() });
  }

  async claim(owner, limit = 4, types = null) {
    return this.db.transaction(async (trx) => {
      const now = this.now();
      let q = trx('jobs')
        .where((outer) => outer
          .where((w) => w.where({ state: 'pending' }).andWhere('run_at', '<=', now))
          .orWhere((w) => w.where({ state: 'running' }).andWhere('lease_until', '<', now)))
        .orderBy('run_at', 'asc')
        .limit(limit)
        .forUpdate()
        .skipLocked();
      if (types) q = q.whereIn('type', types);
      const rows = await q;
      if (!rows.length) return [];
      const leaseUntil = new Date(now.getTime() + this.leaseSeconds * 1000);
      await trx('jobs').whereIn('id', rows.map((r) => r.id)).update({
        state: 'running', lease_owner: owner, lease_until: leaseUntil, attempts: trx.raw('attempts + 1'), updated_at: now,
      });
      return rows.map((r) => ({ ...r, attempts: r.attempts + 1, payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload }));
    });
  }

  async complete(job) {
    await this.db('jobs').where({ id: job.id }).update({ state: 'done', dedupe_key: null, lease_owner: null, lease_until: null, updated_at: this.now() });
  }

  /** Reschedule without counting as failure (e.g. polling cadence). */
  async reschedule(job, runAt, note = null) {
    await this.db('jobs').where({ id: job.id }).update({
      state: 'pending', run_at: runAt, lease_owner: null, lease_until: null, last_error: note, updated_at: this.now(),
      attempts: this.db.raw('GREATEST(attempts - 1, 0)'),
    });
  }

  async fail(job, error) {
    const dead = job.attempts >= job.max_attempts;
    const backoffMs = Math.min(2 ** job.attempts * 1000, 5 * 60 * 1000) + crypto.randomInt(0, 500);
    await this.db('jobs').where({ id: job.id }).update({
      state: dead ? 'dead' : 'pending',
      dedupe_key: dead ? null : job.dedupe_key,
      run_at: new Date(this.clock.now() + backoffMs),
      lease_owner: null,
      lease_until: null,
      last_error: String(error?.stack ?? error).slice(0, 4000),
      updated_at: this.now(),
    });
    return dead;
  }

  async stats() {
    return this.db('jobs').select('type', 'state').count({ n: '*' }).groupBy('type', 'state');
  }
}
