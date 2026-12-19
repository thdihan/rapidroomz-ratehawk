// Worker loop: claims due jobs, dispatches to handlers, applies retry/backoff.
// Handler return values: undefined/{done:true} => complete; {retryAt: Date, note} => reschedule.
import os from 'node:os';
import crypto from 'node:crypto';

export class JobRunner {
  constructor({ queue, handlers, logger, concurrency = 4, pollIntervalMs = 500, onIdle }) {
    this.queue = queue;
    this.handlers = handlers;
    this.logger = logger;
    this.concurrency = concurrency;
    this.pollIntervalMs = pollIntervalMs;
    this.onIdle = onIdle; // periodic housekeeping (outbox, recovery)
    this.owner = `${os.hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
    this.running = false;
  }

  async runJob(job) {
    const handler = this.handlers[job.type];
    if (!handler) {
      this.logger.error({ job_id: job.id, type: job.type }, 'no handler for job type');
      await this.queue.fail({ ...job, attempts: job.max_attempts }, new Error(`No handler for ${job.type}`));
      return;
    }
    try {
      const res = await handler(job.payload, job);
      if (res?.retryAt) await this.queue.reschedule(job, res.retryAt, res.note ?? null);
      else await this.queue.complete(job);
    } catch (err) {
      const dead = await this.queue.fail(job, err);
      this.logger[dead ? 'error' : 'warn']({ err, job_id: job.id, type: job.type, attempts: job.attempts }, dead ? 'job dead-lettered' : 'job failed, will retry');
    }
  }

  /** Process all currently-due jobs once (used by tests and inline processing). Returns count. */
  async tick() {
    const jobs = await this.queue.claim(this.owner, this.concurrency);
    await Promise.all(jobs.map((j) => this.runJob(j)));
    if (this.onIdle) await this.onIdle().catch((err) => this.logger.error({ err }, 'housekeeping failed'));
    return jobs.length;
  }

  /** Repeatedly tick until no due jobs remain (bounded). */
  async drain(maxTicks = 200) {
    let total = 0;
    for (let i = 0; i < maxTicks; i += 1) {
      const n = await this.tick();
      total += n;
      if (n === 0) break;
    }
    return total;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      while (this.running) {
        let n = 0;
        try {
          n = await this.tick();
        } catch (err) {
          this.logger.error({ err }, 'worker tick failed');
        }
        if (n === 0) await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }
    };
    this.loopPromise = loop();
    this.logger.info({ owner: this.owner }, 'job runner started');
  }

  async stop() {
    this.running = false;
    await this.loopPromise;
  }
}
