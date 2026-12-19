// Gateway API entry point (cmd/gateway). Listens on loopback TCP or a private Unix socket.
import fs from 'node:fs';
import { buildContainer } from './container.js';
import { createApp } from './app.js';
import { describeConfig } from './config/index.js';

const c = await buildContainer();
const app = createApp(c);
const { host, port, socketPath } = c.config.service;

if (c.config.lifecycle.processInline) {
  c.runner.start();
  c.logger.warn('PROCESS_JOBS_INLINE=true: job runner started inside the API process (use the dedicated worker in sandbox/production)');
}

let server;
if (socketPath) {
  if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
  server = app.listen(socketPath, () => {
    fs.chmodSync(socketPath, 0o660);
    c.logger.info({ socketPath, ...describeConfig(c.config) }, 'supplier gateway listening (unix socket)');
  });
} else {
  server = app.listen(port, host, () => c.logger.info({ host, port, ...describeConfig(c.config) }, 'supplier gateway listening'));
}

const shutdown = async (signal) => {
  c.logger.info({ signal }, 'shutting down');
  server.close(async () => {
    await c.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 15000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
