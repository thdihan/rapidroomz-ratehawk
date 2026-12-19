// Integration test harness: isolated *_test database, mock RateHawk transport, controllable clock,
// signed internal requests. Refuses to run against a database whose name does not end in "_test".
import crypto from 'node:crypto';
import request from 'supertest';
import { loadConfig, CORE_DEFAULT_SCOPES } from '../src/config/index.js';
import { createDb, migrate } from '../src/store/db.js';
import { buildContainer } from '../src/container.js';
import { createApp } from '../src/app.js';
import { signedHeaders, verifyAck, HEADERS } from '../src/security/signing.js';
import { MockTransport } from '../src/providers/ratehawk/mockTransport.js';
import pino from 'pino';

process.env.DATA_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString('base64');

// Raw string secrets, exactly like Laravel's INTERNAL_API_* env values.
export const CORE_KEY = { id: 'core_to_ratehawk_v1', secret: crypto.randomBytes(32).toString('hex') };
export const OUTBOUND_KEY = { id: 'ratehawk_to_core_v1', secret: crypto.randomBytes(32).toString('hex') };
export const CONTRACT_ENV = 'sandbox';
export const ACCOUNT = 'default';

const TABLES = [
  'internal_idempotency_keys', 'commitment_authorizations', 'audit_log', 'rate_limit_buckets', 'request_nonces', 'outbox_events', 'jobs', 'operation_claims', 'supplier_liabilities',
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

export async function setup({ clock = testClock(), overrides = {}, transport, eventSender } = {}) {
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
      contractEnvironment: CONTRACT_ENV,
      inboundKeys: new Map([[CORE_KEY.id, { secret: CORE_KEY.secret, sender: 'core', status: 'active', scopes: CORE_DEFAULT_SCOPES }]]),
      dataEncryptionKey: crypto.randomBytes(32),
    },
    ratehawk: { ...base.ratehawk, transport: 'mock', accountAlias: ACCOUNT },
    lifecycle: { ...base.lifecycle, processInline: false, orderInfoDelaySeconds: 90 },
    core: { ...base.core, origin: '', secret: '' },
    ...overrides,
  };
  const mock = transport ?? new MockTransport({ now: () => clock.now() });
  const c = await buildContainer({
    config, db, clock, transport: mock, logger: pino({ level: process.env.TEST_LOG_LEVEL ?? 'silent' }),
    sleep: async (ms) => clock.advance(ms), eventSender,
  });
  const app = createApp(c);

  /**
   * Signed exactly like Core's InternalSupplierApiClient. Every response must carry a valid ack signature;
   * `res.ackValid` exposes the verification so tests can assert it.
   */
  const call = async (method, path, body, { headers: extra = {}, key = CORE_KEY } = {}) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers = signedHeaders({
      method, path, rawBody: raw, keyId: key.id, secret: key.secret, sender: 'core', recipient: 'ratehawk',
      environment: CONTRACT_ENV, correlationId: body?.core_correlation_id ?? '', now: clock.now(),
    });
    let req = request(app)[method.toLowerCase()](path).set({ ...headers, ...extra });
    if (body !== undefined) req = req.send(raw);
    const res = await req;
    res.ackValid = verifyAck(key.secret, res.headers[HEADERS.ack.toLowerCase()] ?? '', {
      timestamp: headers[HEADERS.timestamp], nonce: headers[HEADERS.nonce], statusCode: res.status, responseBody: res.text,
      sender: 'ratehawk', recipient: 'core',
    });
    return res;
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

  // Core's commitment_authorization (StandaloneBookingOrchestrationService): plain object, integer amount.
  const commitment = (offer, overridesC = {}) => ({
    commitment_id: `CMT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
    core_attempt_reference: `ATT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
    supplier_code: 'ratehawk',
    supplier_account: ACCOUNT,
    environment: CONTRACT_ENV,
    quote_token_id: offer.quote_token_id,
    currency: offer.currency,
    authorized_amount_minor: offer.net_amount_minor,
    authorization_type: 'stripe_auth',
    authorization_reference: `pi_test_${crypto.randomUUID().slice(0, 8)}`,
    expires_at: new Date(clock.now() + 15 * 60000).toISOString(),
    ...overridesC,
  });

  return { c, app, db, clock, mock, call, settle, commitment, close: () => c.db.destroy() };
}

export const SEARCH = {
  checkin_date: '2026-12-31',
  checkout_date: '2027-01-02',
  residency: 'GB',
  currency: 'USD',
  language: 'en',
};

/** Core-style guest_details: rooms[].guests[] plus the booking context Core merges in (ignored by the gateway). */
export function guestsFor(rooms, extra = {}) {
  return {
    user_ip: '203.0.113.10',
    language: 'en',
    rooms_count: rooms.length,
    adults: rooms.reduce((n, r) => n + r.adults, 0),
    children: rooms.reduce((n, r) => n + r.children_ages.length, 0),
    certification_context: [],
    ...extra,
    rooms: rooms.map((r, i) => ({
      guests: [
        ...Array.from({ length: r.adults }, (_, j) => ({ first_name: j === 0 ? 'Alex' : 'Sam', last_name: `Example${'ABCDEFGHI'[i]}`, is_child: false })),
        ...r.children_ages.map((age) => ({ first_name: 'Kid', last_name: `Example${'ABCDEFGHI'[i]}`, is_child: true, age })),
      ],
    })),
  };
}
