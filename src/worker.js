// Background worker entry point (cmd/worker): booking form/finish/status/order-info jobs,
// outbox delivery, catalogue sync, scheduled catalogue runs (if enabled) and housekeeping.
import cron from 'node-cron';
import { buildContainer } from './container.js';
import { describeConfig } from './config/index.js';

const c = await buildContainer();
c.logger.info(describeConfig(c.config), 'supplier worker starting');

await c.booking.recoverOrphans(); // status-only recovery for dispatched attempts after restart
c.runner.start();

const tasks = [];
const schedule = (expr, name, fn) => {
  tasks.push(cron.schedule(expr, () => fn().catch((err) => c.logger.error({ err, task: name }, 'scheduled task failed')), { timezone: 'UTC' }));
  c.logger.info({ task: name, cron: expr }, 'scheduled task registered (UTC)');
};

schedule('*/5 * * * *', 'housekeeping', () => c.housekeeping());
if (c.config.catalogue.autosync) {
  schedule(c.config.catalogue.cronRegion, 'catalogue-region', () => c.catalogue.scheduledSync('region'));
  schedule(c.config.catalogue.cronFull, 'catalogue-full', () => c.catalogue.scheduledSync('full'));
  schedule(c.config.catalogue.cronIncremental, 'catalogue-incremental', () => c.catalogue.scheduledSync('incremental'));
} else {
  c.logger.warn('CATALOGUE_AUTOSYNC=false: scheduled catalogue syncs are disabled');
}

const shutdown = async (signal) => {
  c.logger.info({ signal }, 'worker shutting down');
  tasks.forEach((t) => t.stop());
  await c.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
