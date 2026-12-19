// Distributed fixed-window limiter keyed by account/environment/endpoint, backed by MySQL
// (atomic INSERT .. ON DUPLICATE KEY UPDATE), so multiple API/worker processes share one budget.
// Also honours provider 429 Retry-After by imposing a cool-down for the bucket.
import { Errors } from '../domain/errors.js';

export class RateLimiter {
  constructor({ db, limits, keyPrefix, windowSeconds = 60, now = () => Date.now() }) {
    this.db = db;
    this.limits = limits;
    this.keyPrefix = keyPrefix;
    this.windowSeconds = windowSeconds;
    this.now = now;
    this.cooldowns = new Map(); // endpoint -> until ms (process-local accelerator)
  }

  limitFor(endpoint) {
    return this.limits[endpoint] ?? this.limits.default;
  }

  /**
   * Acquire one request slot. mode 'fail' throws RATE_LIMITED; mode 'wait' waits up to maxWaitMs
   * (used for booking/status calls, which must not be dropped).
   */
  async acquire(endpoint, { mode = 'fail', maxWaitMs = 65000 } = {}) {
    const started = this.now();
    for (;;) {
      const waitMs = await this.tryAcquire(endpoint);
      if (waitMs === 0) return;
      if (mode === 'fail' || this.now() - started + waitMs > maxWaitMs) throw Errors.rateLimited(endpoint, waitMs);
      await new Promise((r) => setTimeout(r, Math.min(waitMs, 1000)));
    }
  }

  async tryAcquire(endpoint) {
    const nowMs = this.now();
    const cool = this.cooldowns.get(endpoint);
    if (cool && cool > nowMs) return cool - nowMs;
    const limit = this.limitFor(endpoint);
    const windowStart = Math.floor(nowMs / 1000 / this.windowSeconds) * this.windowSeconds;
    const key = `${this.keyPrefix}:${endpoint}`;
    if (!this.db) return this.memoryAcquire(key, windowStart, limit, nowMs);
    await this.db.raw(
      'INSERT INTO rate_limit_buckets (bucket_key, window_start, `count`) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE `count` = `count` + 1',
      [key, windowStart],
    );
    const row = await this.db('rate_limit_buckets').where({ bucket_key: key, window_start: windowStart }).first('count');
    if (Number(row.count) <= limit) return 0;
    return (windowStart + this.windowSeconds) * 1000 - nowMs;
  }

  memoryAcquire(key, windowStart, limit, nowMs) {
    this.mem ??= new Map();
    const k = `${key}:${windowStart}`;
    const n = (this.mem.get(k) ?? 0) + 1;
    this.mem.set(k, n);
    return n <= limit ? 0 : (windowStart + this.windowSeconds) * 1000 - nowMs;
  }

  /** Called on provider HTTP 429. */
  penalize(endpoint, retryAfterHeader) {
    const secs = Number.parseInt(retryAfterHeader ?? '', 10);
    const ms = Number.isFinite(secs) && secs > 0 ? secs * 1000 : 60000;
    this.cooldowns.set(endpoint, this.now() + ms);
  }

  async cleanup(olderThanSeconds = 3600) {
    if (!this.db) return 0;
    const cutoff = Math.floor(this.now() / 1000) - olderThanSeconds;
    return this.db('rate_limit_buckets').where('window_start', '<', cutoff).del();
  }
}
