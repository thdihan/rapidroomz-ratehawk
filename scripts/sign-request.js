#!/usr/bin/env node
// Developer helper: sends a request signed exactly like Laravel Core (X-Internal-* HMAC) and verifies the
// gateway's X-Internal-Ack-Signature.
//   node scripts/sign-request.js POST /internal/v1/search/hotels '{"hids":[10004834],...}'
// Uses INTERNAL_API_CORE_KEY_ID / INTERNAL_API_CORE_SECRET (sender "core", recipient "ratehawk").
import 'dotenv/config';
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
const res = await fetch(new URL(path, base), { method, headers, body: rawBody || undefined, redirect: 'error' });
const text = await res.text();
console.log(`HTTP ${res.status}`);
if (secret) {
  const ackOk = verifyAck(secret, res.headers.get(HEADERS.ack) ?? '', {
    timestamp: headers[HEADERS.timestamp], nonce: headers[HEADERS.nonce], statusCode: res.status, responseBody: text,
    sender: cfg.security.serviceIdentity, recipient: 'core',
  });
  console.log(`ack signature: ${ackOk ? 'valid' : 'MISSING/INVALID'}`);
}
try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text); }
