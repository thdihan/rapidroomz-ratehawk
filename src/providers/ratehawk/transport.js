// Live RateHawk HTTP transport: HTTP Basic Auth (key id / key), POST JSON, TLS validation,
// strict host allowlist, no redirects, per-call deadline, and redacted transaction recording.
import { Readable } from 'node:stream';
import { Errors } from '../../domain/errors.js';

const B2B_BASE = '/api/b2b/v3/';
const CONTENT_BASE = '/api/content/v1/';

export class LiveTransport {
  /**
   * @param {{origin:string, keyId:string, apiKey:string, timeoutsMs:object, downloadHosts:string[], fetchImpl?:Function}} opts
   */
  constructor(opts) {
    this.origin = new URL(opts.origin);
    if (this.origin.protocol !== 'https:') throw new Error('RateHawk origin must be https');
    this.auth = `Basic ${Buffer.from(`${opts.keyId}:${opts.apiKey}`).toString('base64')}`;
    this.timeoutsMs = opts.timeoutsMs;
    this.downloadHosts = opts.downloadHosts ?? [];
    this.fetch = opts.fetchImpl ?? globalThis.fetch;
    this.kind = 'live';
  }

  urlFor(endpoint) {
    const base = endpoint.startsWith('content:') ? CONTENT_BASE : B2B_BASE;
    const path = endpoint.replace(/^content:/, '');
    // ETG contract expects a trailing slash on endpoint paths.
    const url = new URL(`${base}${path.replace(/^\/+/, '').replace(/\/?$/, '/')}`, this.origin);
    if (url.host !== this.origin.host) throw new Error('Refusing request to non-allowlisted host');
    return url;
  }

  /** Returns a normalized provider result; never throws for HTTP/provider errors. */
  async call(endpoint, body, { method = 'POST', timeoutMs } = {}) {
    const url = this.urlFor(endpoint);
    const started = Date.now();
    const deadline = timeoutsFor(this.timeoutsMs, endpoint, timeoutMs);
    try {
      const res = await this.fetch(url, {
        method,
        headers: { Authorization: this.auth, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(deadline),
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON response */ }
      return {
        endpoint,
        httpStatus: res.status,
        status: json?.status ?? null,
        error: json?.error ?? (json ? null : 'non_json_response'),
        data: json?.data ?? null,
        debug: json?.debug ?? null,
        requestId: json?.debug?.request_id ?? res.headers.get('x-request-id') ?? null,
        rateLimit: {
          remaining: res.headers.get('x-ratelimit-remaining'),
          reset: res.headers.get('x-ratelimit-reset'),
          retryAfter: res.headers.get('retry-after'),
        },
        latencyMs: Date.now() - started,
        raw: json,
      };
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return {
        endpoint,
        httpStatus: 0,
        status: null,
        error: null,
        data: null,
        requestId: null,
        transportError: timedOut ? 'timeout' : 'network',
        transportMessage: String(err?.message ?? err),
        latencyMs: Date.now() - started,
      };
    }
  }

  /** Stream a dump artifact from an allowlisted HTTPS host (bounded by the caller). */
  async download(rawUrl) {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:') throw Errors.forbidden('Dump download must use https');
    if (!hostAllowed(url.hostname, this.downloadHosts)) {
      throw Errors.forbidden(`Dump host ${url.hostname} is not in CATALOGUE_DOWNLOAD_HOSTS`);
    }
    const res = await this.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(6 * 3600 * 1000) });
    if (!res.ok || !res.body) throw Errors.provider('DUMP_DOWNLOAD_FAILED', `Dump download failed: HTTP ${res.status}`, { http_status: res.status });
    return {
      stream: Readable.fromWeb(res.body),
      contentType: res.headers.get('content-type'),
      contentLength: Number(res.headers.get('content-length') ?? 0) || null,
      compressed: url.pathname.endsWith('.zst') || url.pathname.endsWith('.zstd'),
    };
  }
}

export function hostAllowed(hostname, allowlist) {
  return allowlist.some((h) => (h.startsWith('*.') ? hostname.endsWith(h.slice(1)) : hostname === h));
}

export function timeoutsFor(t, endpoint, override) {
  if (override) return override;
  if (endpoint.startsWith('search/')) return t.search;
  if (endpoint.includes('prebook')) return t.prebook;
  if (endpoint.startsWith('hotel/order')) return t.booking;
  return t.default;
}
