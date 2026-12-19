#!/usr/bin/env node
// Operator helper: queue a catalogue sync and run it to completion in this process.
//   node scripts/catalogue-sync.js full|incremental|region
//   node scripts/catalogue-sync.js hotels 10004834,8819557
// Only run against an approved account/environment. Records an audit entry (actor=operator).
import { buildContainer } from '../src/container.js';

const [mode, hidsArg] = process.argv.slice(2);
if (!mode) {
  console.error('usage: catalogue-sync.js <region|full|incremental|hotels> [hid,hid]');
  process.exit(2);
}
const c = await buildContainer();
try {
  const run = await c.catalogue.requestSync({ mode, hids: hidsArg ? hidsArg.split(',').map(Number) : undefined }, { actor: 'operator' });
  console.log(`queued run ${run.run_id} (${mode})`);
  await c.runner.drain(10000);
  console.log(JSON.stringify(await c.catalogue.runSummary(run.run_id), null, 2));
} finally {
  await c.db.destroy();
}
