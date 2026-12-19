#!/usr/bin/env node
// Developer helper: sends a signed internal request to the running gateway.
//   node scripts/sign-request.js POST /internal/v1/search/hotels '{"hids":[10004834],...}'
// Uses the FIRST key in INTERNAL_CALLER_KEYS (or prints unsigned if none configured, local only).
import 'dotenv/config';
import { signRequest } from '../src/security/signing.js';

const [method = 'GET', path = '/internal/v1/capabilities', body = ''] = process.argv.slice(2);
const base = process.env.GATEWAY_URL ?? `http://${process.env.HTTP_HOST ?? '127.0.0.1'}:${process.env.HTTP_PORT ?? 8090}`;
const first = (process.env.INTERNAL_CALLER_KEYS ?? '').split(',').filter(Boolean)[0];
const headers = { 'Content-Type': 'application/json' };
if (first) {
  const idx = first.indexOf(':');
  Object.assign(headers, signRequest({
    method, path, body, keyId: first.slice(0, idx), secret: Buffer.from(first.slice(idx + 1), 'base64'), prefix: process.env.INTERNAL_HEADER_PREFIX ?? 'X-RR',
  }));
}
const res = await fetch(new URL(path, base), { method, headers, body: method === 'GET' ? undefined : body });
const text = await res.text();
console.log(`HTTP ${res.status}`);
try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text); }
