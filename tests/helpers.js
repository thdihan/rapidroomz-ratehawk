// Integration test harness: isolated *_test database, mock RateHawk transport, controllable clock,
// signed internal requests. Refuses to run against a database whose name does not end in "_test".
import crypto from 'node:crypto';
import request from 'supertest';
import { loadConfig } from '../src/config/index.js';
import { createDb, migrate } from '../src/store/db.js';
import { buildContainer } from '../src/container.js';
import { createApp } from '../src/app.js';
import { signRequest } from '../src/security/signing.js';
import { signCommitment } from '../src/security/commitment.js';
import { MockTransport } from '../src/providers/ratehawk/mockTransport.js';
import pino from 'pino';

process.env.DATA_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString('base64');

export const CALLER = { id: 'core-test', secret: crypto.randomBytes(32) };
export const COMMIT_KEY = { id: 'commit-test', secret: crypto.randomBytes(32) };

const TABLES = [
  'audit_log', 'rate_limit_buckets', 'request_nonces', 'outbox_events', 'jobs', 'operation_claims', 'supplier_liabilities',
  'supplier_transactions', 'provider_form_aliases', 'booking_attempts', 'prebook_records', 'offer_quotes', 'evidence_blobs',
  'catalogue_quarantine', 'catalogue_staging', 'supplier_rooms', 'supplier_hotels', 'catalogue_projection_log', 'supplier_regions',
  'catalogue_runs', 'supplier_accounts',
];

export function testDbConfig() {
  return {
    host: process.env.TEST_DB_HOST ?? process.env.DB_HOST ?? '127.0.0.1',
    port: Number(process.env.TEST_DB_PORT ?? process.env.DB_PORT ?? 3306),
    user: process.env.TEST_DB_USER ?? process.env.DB_USER ?? 'rr_supplier',
    password: process.env.TEST_DB_PASSWORD ?? process.env.DB_PASSWORD ?? '',
    database: process.env.TEST_DB_DATABASE ?? 'rapidroomz_supplier_test',
    socketPath: process.env.TEST_DB_SOCKET_PATH ?? process.env.DB_SOCKET_PATH,
    allowPublicKeyRetrieval: (process.env.TEST_DB_ALLOW_PUBLIC_KEY_RETRIEVAL ?? process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL) === 'true',
    poolMin: 0,
    poolMax: 5,
  };
}

export async function dbAvailable() {
  const db = createDb(testDbConfig());
  try {
    await db.raw('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await db.destroy();
  }
}

export function testClock(start = Date.now()) {
  return { t: start, now() { return this.t; }, advance(ms) { this.t += ms; } };
}

export async function setup({ clock = testClock(), overrides = {}, transport } = {}) {
  const dbCfg = testDbConfig();
  if (!dbCfg.database.endsWith('_test')) throw new Error('Refusing to run integration tests on a non *_test database');
  const db = createDb(dbCfg);
  await migrate(db);
  await db.raw('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of TABLES) await db(t).truncate();
  await db.raw('SET FOREIGN_KEY_CHECKS = 1');

  const base = loadConfig({ environment: 'local' });
  const config = {
    ...base,
    db: dbCfg,
    security: {
      ...base.security,
      callerKeys: new Map([[CALLER.id, CALLER.secret]]),
      commitmentKeys: new Map([[COMMIT_KEY.id, COMMIT_KEY.secret]]),
      dataEncryptionKey: crypto.randomBytes(32),
    },
    ratehawk: { ...base.ratehawk, transport: 'mock', accountAlias: 'ratehawk-test' },
    lifecycle: { ...base.lifecycle, processInline: false, orderInfoDelaySeconds: 90 },
    core: { ...base.core, eventInboxUrl: undefined },
    ...overrides,
  };
  const mock = transport ?? new MockTransport({ now: () => clock.now() });
  const c = await buildContainer({ config, db, clock, transport: mock, logger: pino({ level: process.env.TEST_LOG_LEVEL ?? 'silent' }) });
  const app = createApp(c);

  const call = (method, path, body) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers = signRequest({ method, path, body: raw, keyId: CALLER.id, secret: CALLER.secret, now: clock.now() });
    let req = request(app)[method.toLowerCase()](path).set(headers);
    if (body !== undefined) req = req.set('Content-Type', 'application/json').send(raw);
    return req;
  };

  /** Run the worker until no job is due, advancing the clock to the next due job each round. */
  const settle = async (maxRounds = 60) => {
    for (let i = 0; i < maxRounds; i += 1) {
      await c.runner.drain();
      const next = await db('jobs').where({ state: 'pending' }).orderBy('run_at').first();
      if (!next) return;
      const due = new Date(next.run_at).getTime();
      if (due > clock.now()) clock.advance(due - clock.now());
    }
  };

  const commitment = (quote, overridesC = {}) => signCommitment({
    commitment_id: `cmt-${crypto.randomUUID()}`,
    core_attempt_reference: `core-${crypto.randomUUID()}`,
    supplier_code: 'ratehawk',
    supplier_account: 'ratehawk-test',
    environment: 'local',
    quote_token_id: quote.quote_token_id,
    currency: quote.net.currency,
    authorized_amount_minor: quote.net.amount_minor,
    authorization_type: 'isolated_certification',
    authorization_reference: `pi_test_${crypto.randomUUID().slice(0, 8)}`,
    expires_at: new Date(clock.now() + 3600000).toISOString(),
    ...overridesC,
  }, COMMIT_KEY.id, COMMIT_KEY.secret);

  return { c, app, db, clock, mock, call, settle, commitment, close: () => c.db.destroy() };
}

export const SEARCH = {
  checkin_date: '2026-12-31',
  checkout_date: '2027-01-02',
  residency: 'GB',
  currency: 'USD',
  language: 'en',
};

export function guestsFor(rooms) {
  return {
    rooms: rooms.map((r, i) => ({
      guests: [
        ...Array.from({ length: r.adults }, (_, j) => ({ first_name: j === 0 ? 'Alex' : 'Sam', last_name: `Example${'ABCDEFGHI'[i]}`, is_child: false })),
        ...r.children_ages.map((age) => ({ first_name: 'Kid', last_name: `Example${'ABCDEFGHI'[i]}`, is_child: true, age })),
      ],
    })),
  };
}
