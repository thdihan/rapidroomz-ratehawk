import { Errors } from '../domain/errors.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class QuoteRepository {
  constructor({ db, clock }) {
    this.db = db;
    this.clock = clock;
  }

  async load(id, trx = this.db) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw Errors.validation('quote_token_id is invalid', { field: 'quote_token_id' });
    const q = await trx('offer_quotes').where({ id }).first();
    if (!q) throw Errors.notFound('Quote');
    return q;
  }

  /** Atomically consume a prebooked quote (single use). Returns true when this caller consumed it. */
  async consume(id, trx) {
    const n = await trx('offer_quotes').where({ id, status: 'prebooked' })
      .update({ status: 'consumed', consumed_at: new Date(this.clock.now()) });
    return n === 1;
  }

  /** Retention cleanup: expire unused quotes. Consumed quotes (booking evidence) are never deleted. */
  async expireStale() {
    return this.db('offer_quotes').whereIn('status', ['available', 'prebooked'])
      .andWhere('expires_at', '<', new Date(this.clock.now())).update({ status: 'expired' });
  }
}
