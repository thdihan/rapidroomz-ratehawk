// Composition root: builds every dependency from config. Used by the API, the worker and tests.
import { loadConfig } from './config/index.js';
import { createLogger } from './telemetry/logger.js';
import { createDb } from './store/db.js';
import { DataCipher } from './security/crypto.js';
import { EvidenceRepository } from './store/repositories/evidence.js';
import { RateLimiter } from './services/rateLimiter.js';
import { AdapterRegistry } from './providers/registry.js';
import { RateHawkAdapter } from './providers/ratehawk/adapter.js';
import { LiveTransport } from './providers/ratehawk/transport.js';
import { MockTransport } from './providers/ratehawk/mockTransport.js';
import { JobQueue } from './jobs/queue.js';
import { JobRunner } from './jobs/runner.js';
import { AttemptStore } from './services/attemptStore.js';
import { QuoteRepository } from './services/quoteRepository.js';
import { SearchService } from './services/searchService.js';
import { PrebookService } from './services/prebookService.js';
import { BookingService } from './services/bookingService.js';
import { CatalogueService } from './services/catalogueService.js';
import { OutboxService } from './services/outboxService.js';

export const systemClock = { now: () => Date.now() };

export async function buildContainer({ config = loadConfig(), db, logger, clock = systemClock, transport, fetchImpl, eventSender, sleep } = {}) {
  const log = logger ?? createLogger({ level: config.service.logLevel, environment: config.environment });
  const knex = db ?? createDb(config.db);
  const cipher = new DataCipher(config.security.dataEncryptionKey);
  const evidence = new EvidenceRepository(knex, cipher);
  const rh = config.ratehawk;

  // Register (or verify) the bound supplier account row. No raw keys are stored.
  const accountRow = {
    supplier_code: 'ratehawk',
    environment: config.environment,
    alias: rh.accountAlias,
    secret_ref: rh.transport === 'live' ? 'env:RATEHAWK_KEY_ID/RATEHAWK_API_KEY' : 'mock',
    capabilities: JSON.stringify(rh.capabilities),
    limits: JSON.stringify(rh.rateLimits),
  };
  await knex('supplier_accounts').insert(accountRow).onConflict(['supplier_code', 'environment', 'alias'])
    .merge(['capabilities', 'limits', 'secret_ref', 'updated_at']);
  const account = await knex('supplier_accounts').where({ supplier_code: 'ratehawk', environment: config.environment, alias: rh.accountAlias }).first();

  const providerTransport = transport ?? (rh.transport === 'mock'
    ? new MockTransport({ now: () => clock.now() })
    : new LiveTransport({ origin: rh.origin, keyId: rh.keyId, apiKey: rh.apiKey, timeoutsMs: rh.timeoutsMs, downloadHosts: config.catalogue.downloadHosts, fetchImpl }));

  const limiter = new RateLimiter({ db: knex, limits: rh.rateLimits, keyPrefix: `ratehawk:${config.environment}:${rh.accountAlias}`, now: () => clock.now() });
  const registry = new AdapterRegistry(config.environment);
  const adapter = new RateHawkAdapter({
    account: { id: account.id, alias: account.alias }, environment: config.environment, capabilities: rh.capabilities,
    transport: providerTransport, limiter, evidence, logger: log, config: rh,
  });
  registry.register(adapter);

  const queue = new JobQueue({ db: knex, clock, leaseSeconds: config.lifecycle.jobLeaseSeconds });
  const attempts = new AttemptStore({ db: knex, clock, environment: config.security.contractEnvironment });
  const quotes = new QuoteRepository({ db: knex, clock });
  const deps = { db: knex, registry, cipher, clock, config, quotes, attempts, queue, logger: log, sleep };
  const search = new SearchService(deps);
  const prebook = new PrebookService(deps);
  const booking = new BookingService(deps);
  const catalogue = new CatalogueService(deps);
  const outbox = new OutboxService({ db: knex, clock, config, logger: log, sender: eventSender });

  const handlers = {
    'booking.form': (p) => booking.runForm(p),
    'booking.finish': (p) => booking.runFinish(p),
    'booking.status': (p) => booking.runStatus(p),
    'booking.reconcile': (p) => booking.runReconcile(p),
    'booking.order_info': (p) => booking.runOrderInfo(p),
    'catalogue.sync': (p) => catalogue.executeRun(p),
  };
  const runner = new JobRunner({
    queue, handlers, logger: log, concurrency: config.lifecycle.workerConcurrency, pollIntervalMs: config.lifecycle.workerPollIntervalMs,
    onIdle: () => outbox.deliverDue(),
  });

  return {
    config, logger: log, db: knex, clock, cipher, evidence, registry, adapter, transport: providerTransport, limiter,
    queue, attempts, quotes, search, prebook, booking, catalogue, outbox, runner,
    async housekeeping() {
      await quotes.expireStale();
      await knex('request_nonces').where('expires_at', '<', new Date(clock.now())).del();
      await limiter.cleanup();
      await booking.recoverOrphans();
    },
    async close() {
      await runner.stop();
      await knex.destroy();
    },
  };
}
