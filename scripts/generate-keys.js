#!/usr/bin/env node
// Prints fresh random keys for .env (never commit the output).
import crypto from 'node:crypto';

const b64 = (n) => crypto.randomBytes(n).toString('base64');
const env = process.argv[2] ?? 'local';
console.log(`# Generated ${new Date().toISOString()} for ${env} — store in the service secret store, not Git`);
console.log(`DATA_ENCRYPTION_KEY=${b64(32)}`);
console.log(`INTERNAL_CALLER_KEYS=core-${env}-1:${b64(32)}`);
console.log(`COMMITMENT_SIGNING_KEYS=core-commit-${env}-1:${b64(32)}`);
console.log(`CORE_EVENT_SIGNING_KEYS=gateway-events-${env}-1:${b64(32)}`);
