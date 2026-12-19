import express from 'express';
import pinoHttp from 'pino-http';
import { buildRoutes } from './http/routes.js';
import { correlation, internalAuth, errorHandler } from './http/middleware.js';
import { Errors } from './domain/errors.js';

export function createApp(c) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', c.config.service.trustProxy);

  app.use(correlation());
  app.use(pinoHttp({
    logger: c.logger,
    genReqId: (req) => req.requestId,
    customProps: (req) => ({ correlation_id: req.correlationId, caller: req.caller }),
    serializers: { req: (req) => ({ method: req.method, url: req.url }), res: (res) => ({ statusCode: res.statusCode }) },
    autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/internal/v1/health' },
  }));

  // Unauthenticated liveness for systemd/load balancers. /internal/v1/health is HMAC-protected (Laravel parity).
  app.get('/health', async (_req, res) => {
    try {
      await c.db.raw('SELECT 1');
      res.json({ status: 'ok', environment: c.config.environment });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.use('/internal/v1', express.json({
    limit: c.config.service.bodyLimit,
    strict: true,
    verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); },
  }));
  const guard = internalAuth({ config: c.config, db: c.db, logger: c.logger, clock: c.clock });
  app.use('/internal/v1', buildRoutes(c, guard));
  app.use((_req, _res, next) => next(Errors.notFound('Route', 'ROUTE_NOT_FOUND')));
  app.use(errorHandler({ logger: c.logger }));
  return app;
}
