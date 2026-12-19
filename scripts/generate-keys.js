#!/usr/bin/env node
// Prints fresh random secrets for .env (never commit the output).
// The two INTERNAL_API_* secrets must be set to the SAME values in Laravel Core's .env:
//   INTERNAL_API_CORE_SECRET     == Core INTERNAL_API_RATEHAWK_SECRET          (key core_to_ratehawk_v1)
//   INTERNAL_API_OUTBOUND_SECRET == Core INTERNAL_API_RATEHAWK_INBOUND_SECRET  (key ratehawk_to_core_v1)
import crypto from 'node:crypto';

const env = process.argv[2] ?? 'local';
const hex = (n) => crypto.randomBytes(n).toString('hex');
console.log(`# Generated ${new Date().toISOString()} for ${env} — store in the service secret store, not Git`);
console.log(`DATA_ENCRYPTION_KEY=${crypto.randomBytes(32).toString('base64')}`);
console.log(`INTERNAL_API_CORE_SECRET=${hex(32)}`);
console.log(`INTERNAL_API_OUTBOUND_SECRET=${hex(32)}`);
