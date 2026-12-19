// Central configuration contract (handover §13 "Configuration contract & preflight checklist").
// Every value is read from the process environment; secrets are never logged or echoed.
// The process binds to exactly ONE environment and fails closed on inconsistent settings.
import 'dotenv/config';

const ENVIRONMENTS = ['local', 'sandbox', 'test', 'production'];

// ETG origins per environment [S1–S3]. "test" is ETG's test environment on the production host.
const RATEHAWK_ORIGINS = {
  sandbox: 'https://api-sandbox.ratehawk.com',
  test: 'https://api.ratehawk.com',
  production: 'https://api.ratehawk.com',
};

function str(name, def) {
  const v = process.env[name];
  return v === undefined || v === '' ? def : v;
}
function int(name, def) {
  const v = str(name);
  if (v === undefined) return def;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`Config ${name} must be an integer`);
  return n;
}
function bool(name, def) {
  const v = str(name);
  if (v === undefined) return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}
function list(name, def = []) {
  const v = str(name);
  if (v === undefined) return def;
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Parse "keyId:base64secret,keyId2:base64secret2" (supports key rotation overlap). */
function keyring(name) {
  const out = new Map();
  for (const entry of list(name)) {
    const idx = entry.indexOf(':');
    if (idx <= 0) throw new Error(`Config ${name} entries must be keyId:secret`);
    out.set(entry.slice(0, idx), Buffer.from(entry.slice(idx + 1), 'base64'));
  }
  return out;
}

export function loadConfig(overrides = {}) {
  const environment = overrides.environment ?? str('SUPPLIER_ENVIRONMENT', 'local');
  const cfg = {
    environment,
    service: {
      name: str('SERVICE_NAME', 'rapidroomz-supplier-gateway'),
      host: str('HTTP_HOST', '127.0.0.1'),
      port: int('HTTP_PORT', 8090),
      socketPath: str('HTTP_SOCKET_PATH'), // optional private Unix socket
      bodyLimit: str('HTTP_BODY_LIMIT', '256kb'),
      trustProxy: str('HTTP_TRUST_PROXY', 'loopback'),
      schemaVersion: '1',
      logLevel: str('LOG_LEVEL', 'info'),
    },
    db: {
      host: str('DB_HOST', '127.0.0.1'),
      port: int('DB_PORT', 3306),
      user: str('DB_USER', 'rr_supplier'),
      password: str('DB_PASSWORD', ''),
      database: str('DB_DATABASE', 'rapidroomz_supplier_local'),
      poolMin: int('DB_POOL_MIN', 0),
      poolMax: int('DB_POOL_MAX', 10),
      socketPath: str('DB_SOCKET_PATH'), // e.g. /var/run/mysqld/mysqld.sock (preferred on the same host)
      ssl: bool('DB_SSL', false),
      sslCa: str('DB_SSL_CA'),
      // DEV/CI ONLY: lets mysql2 fetch the server RSA key over plain TCP (caching_sha2_password).
      allowPublicKeyRetrieval: bool('DB_ALLOW_PUBLIC_KEY_RETRIEVAL', false),
    },
    security: {
      // Inbound Core -> gateway request signing keys.
      callerKeys: keyring('INTERNAL_CALLER_KEYS'),
      // Core-signed booking commitment keys (may equal caller keys, but separate is recommended).
      commitmentKeys: keyring('COMMITMENT_SIGNING_KEYS'),
      // Gateway -> Core event inbox signing key (keyId:secret, first entry is active).
      outboundKeys: keyring('CORE_EVENT_SIGNING_KEYS'),
      replayWindowSeconds: int('INTERNAL_REPLAY_WINDOW_SECONDS', 300),
      headerPrefix: str('INTERNAL_HEADER_PREFIX', 'X-RR'),
      dataEncryptionKey: str('DATA_ENCRYPTION_KEY') ? Buffer.from(str('DATA_ENCRYPTION_KEY'), 'base64') : null,
      allowedAuthorizationTypes: list('COMMITMENT_AUTHORIZATION_TYPES', ['stripe_manual_capture', 'isolated_certification']),
    },
    ratehawk: {
      accountAlias: str('RATEHAWK_ACCOUNT_ALIAS', 'ratehawk-local'),
      keyId: str('RATEHAWK_KEY_ID'),
      apiKey: str('RATEHAWK_API_KEY'),
      transport: str('RATEHAWK_TRANSPORT', environment === 'local' ? 'mock' : 'live'),
      origin: str('RATEHAWK_ORIGIN', RATEHAWK_ORIGINS[environment] ?? RATEHAWK_ORIGINS.sandbox),
      language: str('RATEHAWK_LANGUAGE', 'en'),
      currency: str('RATEHAWK_CURRENCY', 'USD'),
      capabilities: list('RATEHAWK_CAPABILITIES', [
        'SearchByHotels', 'SearchByRegion', 'HotelAvailability', 'Prebook', 'PrepareBooking',
        'CommitBooking', 'GetStatus', 'RetrieveOrder', 'Cancel', 'SyncCatalogue', 'ProjectCatalogue', 'Reconcile',
      ]),
      // Per-endpoint requests/minute (RR recorded targets; verify with GET /overview).
      rateLimits: {
        'search/serp/hotels': int('RATEHAWK_RPM_SERP_HOTELS', 150),
        'search/serp/region': int('RATEHAWK_RPM_SERP_REGION', 10),
        'search/serp/geo': int('RATEHAWK_RPM_SERP_GEO', 10),
        'search/hp': int('RATEHAWK_RPM_HP', 10),
        'hotel/prebook': int('RATEHAWK_RPM_PREBOOK', 30),
        default: int('RATEHAWK_RPM_DEFAULT', 30),
      },
      timeoutsMs: {
        search: int('RATEHAWK_TIMEOUT_SEARCH_MS', 30000),
        prebook: int('RATEHAWK_TIMEOUT_PREBOOK_MS', 60000),
        booking: int('RATEHAWK_TIMEOUT_BOOKING_MS', 30000),
        default: int('RATEHAWK_TIMEOUT_DEFAULT_MS', 30000),
      },
      maxPriceIncreasePercent: int('RATEHAWK_MAX_PRICE_INCREASE_PERCENT', 0), // RR policy: 0
      corporateEmail: str('RATEHAWK_CORPORATE_EMAIL', 'booking@rapidroomz.com'),
      corporatePhone: str('RATEHAWK_CORPORATE_PHONE', '+8801897778777'),
      partnerOrderPrefix: str('RATEHAWK_PARTNER_ORDER_PREFIX', `rr-${environment}`),
    },
    lifecycle: {
      bookingCutoffSeconds: int('BOOKING_CUTOFF_SECONDS', 300), // local policy; NOT proof of ETG contract
      pollProcessingMs: int('POLL_PROCESSING_MS', 1000),
      pollDefaultMs: int('POLL_DEFAULT_MS', 5000),
      maxFormAttempts: int('MAX_FORM_ATTEMPTS', 10),
      orderInfoDelaySeconds: int('ORDER_INFO_DELAY_SECONDS', 90),
      orderInfoMaxAttempts: int('ORDER_INFO_MAX_ATTEMPTS', 10),
      quoteTtlSeconds: int('QUOTE_TTL_SECONDS', 1800),
      prebookTtlSeconds: int('PREBOOK_TTL_SECONDS', 1200),
      jobLeaseSeconds: int('JOB_LEASE_SECONDS', 60),
      workerPollIntervalMs: int('WORKER_POLL_INTERVAL_MS', 500),
      workerConcurrency: int('WORKER_CONCURRENCY', 4),
      processInline: bool('PROCESS_JOBS_INLINE', true),
    },
    core: {
      eventInboxUrl: str('CORE_EVENT_INBOX_URL'),
      eventMaxAttempts: int('CORE_EVENT_MAX_ATTEMPTS', 20),
      eventTimeoutMs: int('CORE_EVENT_TIMEOUT_MS', 10000),
    },
    catalogue: {
      autosync: bool('CATALOGUE_AUTOSYNC', false), // deliberately false until approved
      language: str('CATALOGUE_LANGUAGE', 'en'),
      inventory: str('CATALOGUE_INVENTORY', 'all'),
      cronRegion: str('CATALOGUE_CRON_REGION', '0 2 * * 0'), // Sunday 02:00 UTC
      cronFull: str('CATALOGUE_CRON_FULL', '0 3 * * 0'), // Sunday 03:00 UTC
      cronIncremental: str('CATALOGUE_CRON_INCREMENTAL', '0 4 * * *'), // daily 04:00 UTC
      downloadHosts: list('CATALOGUE_DOWNLOAD_HOSTS', []),
      maxDownloadBytes: int('CATALOGUE_MAX_DOWNLOAD_BYTES', 8 * 1024 * 1024 * 1024),
      fullPublishMinRatio: Number(str('CATALOGUE_FULL_PUBLISH_MIN_RATIO', '0.9')),
      maxQuarantineRatio: Number(str('CATALOGUE_MAX_QUARANTINE_RATIO', '0.02')),
    },
    ...overrides,
  };
  validateConfig(cfg);
  return cfg;
}

export function validateConfig(cfg) {
  const errors = [];
  if (!ENVIRONMENTS.includes(cfg.environment)) errors.push(`SUPPLIER_ENVIRONMENT must be one of ${ENVIRONMENTS.join(', ')}`);
  const rh = cfg.ratehawk;
  if (!['mock', 'live'].includes(rh.transport)) errors.push('RATEHAWK_TRANSPORT must be mock or live');
  if (rh.transport === 'mock' && !['local'].includes(cfg.environment)) {
    errors.push('Mock RateHawk transport is only permitted in SUPPLIER_ENVIRONMENT=local');
  }
  if (rh.transport === 'live') {
    if (!rh.keyId || !rh.apiKey) errors.push('RATEHAWK_KEY_ID and RATEHAWK_API_KEY are required for live transport');
    const expected = RATEHAWK_ORIGINS[cfg.environment] ?? RATEHAWK_ORIGINS.sandbox;
    if (rh.origin !== expected) errors.push(`RATEHAWK_ORIGIN for ${cfg.environment} must be ${expected}`);
  }
  if (rh.maxPriceIncreasePercent < 0 || rh.maxPriceIncreasePercent > 100) errors.push('RATEHAWK_MAX_PRICE_INCREASE_PERCENT out of range');
  if (cfg.db.allowPublicKeyRetrieval && ['sandbox', 'test', 'production'].includes(cfg.environment)) {
    errors.push('DB_ALLOW_PUBLIC_KEY_RETRIEVAL is a dev/CI option; use DB_SOCKET_PATH or DB_SSL outside local');
  }
  if (cfg.environment !== 'local') {
    if (cfg.security.callerKeys.size === 0) errors.push('INTERNAL_CALLER_KEYS is required outside local');
    if (cfg.security.commitmentKeys.size === 0) errors.push('COMMITMENT_SIGNING_KEYS is required outside local');
  }
  if (!cfg.security.dataEncryptionKey || cfg.security.dataEncryptionKey.length !== 32) {
    errors.push('DATA_ENCRYPTION_KEY must be a base64 encoded 32-byte key');
  }
  if (cfg.environment === 'production' && cfg.security.allowedAuthorizationTypes.includes('isolated_certification')) {
    errors.push('isolated_certification authorization type must never be enabled in production');
  }
  if (errors.length) {
    const err = new Error(`Invalid configuration:\n - ${errors.join('\n - ')}`);
    err.code = 'CONFIG_INVALID';
    throw err;
  }
}

/** Safe, secret-free description used by /health/details and logs. */
export function describeConfig(cfg) {
  return {
    environment: cfg.environment,
    account: cfg.ratehawk.accountAlias,
    transport: cfg.ratehawk.transport,
    origin: cfg.ratehawk.transport === 'live' ? cfg.ratehawk.origin : 'mock://ratehawk',
    caller_keys: [...cfg.security.callerKeys.keys()],
    catalogue_autosync: cfg.catalogue.autosync,
    booking_cutoff_seconds: cfg.lifecycle.bookingCutoffSeconds,
    max_price_increase_percent: cfg.ratehawk.maxPriceIncreasePercent,
    core_event_inbox_configured: Boolean(cfg.core.eventInboxUrl),
  };
}

export { RATEHAWK_ORIGINS, ENVIRONMENTS };
