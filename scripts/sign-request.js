#!/usr/bin/env node
// Developer helper: sends a request signed exactly like Laravel Core (X-Internal-* HMAC) and verifies the
// gateway's X-Internal-Ack-Signature.
//   node scripts/sign-request.js POST /internal/v1/search/hotels '{"hids":[10004834],...}'
// Uses INTERNAL_API_CORE_KEY_ID / INTERNAL_API_CORE_SECRET (sender "core", recipient "ratehawk").
// Target: GATEWAY_URL (default http://HTTP_HOST:HTTP_PORT), or a Unix socket with GATEWAY_SOCKET, e.g.
//   GATEWAY_SOCKET=/run/rapidroomz-ratehawk-http/api.sock GATEWAY_URL=http://ratehawk-internal.local \
//   node scripts/sign-request.js GET /internal/v1/health          # same path Core uses, through HAProxy
import 'dotenv/config';
import http from 'node:http';
import { signedHeaders, verifyAck, HEADERS } from '../src/security/signing.js';
import { loadConfig } from '../src/config/index.js';

const [method = 'GET', path = '/internal/v1/capabilities', body = ''] = process.argv.slice(2);
const cfg = loadConfig();
const base = process.env.GATEWAY_URL ?? `http://${cfg.service.host}:${cfg.service.port}`;
const keyId = process.env.INTERNAL_API_CORE_KEY_ID ?? 'core_to_ratehawk_v1';
const secret = process.env.INTERNAL_API_CORE_SECRET ?? '';
const rawBody = method.toUpperCase() === 'GET' ? '' : body;
const headers = secret
  ? signedHeaders({
    method, path, rawBody, keyId, secret, sender: 'core', recipient: cfg.security.serviceIdentity,
    environment: cfg.security.contractEnvironment, correlationId: `cli-${Date.now()}`,
  })
  : { 'Content-Type': 'application/json' };
const url = new URL(path, base);
const res = await new Promise((resolve, reject) => {
  const req = http.request({
    method: method.toUpperCase(),
    hostname: url.hostname,
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    headers: { ...headers, ...(rawBody ? { 'Content-Length': Buffer.byteLength(rawBody) } : {}) },
    ...(process.env.GATEWAY_SOCKET ? { socketPath: process.env.GATEWAY_SOCKET } : {}),
    timeout: 150000,
  }, (r) => {
    const chunks = [];
    r.on('data', (c) => chunks.push(c));
    r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, text: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', reject);
  req.end(rawBody || undefined);
});
const { text } = res;
console.log(`HTTP ${res.status}`);
if (secret) {
  const ackOk = verifyAck(secret, res.headers[HEADERS.ack.toLowerCase()] ?? '', {
    timestamp: headers[HEADERS.timestamp], nonce: headers[HEADERS.nonce], statusCode: res.status, responseBody: text,
    sender: cfg.security.serviceIdentity, recipient: 'core',
  });
  console.log(`ack signature: ${ackOk ? 'valid' : 'MISSING/INVALID'}`);
}
try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text); }
