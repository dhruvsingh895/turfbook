import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { config } from './config';
import { AppError } from './http/errors';
import { errorHandler } from './http/error-handler';
import { originCheck } from './http/middleware/origin-check';
import { clientIpKey, rateLimit } from './http/middleware/rate-limit';
import { requestContext } from './http/middleware/request-context';
import { adminRouter } from './routes/admin.routes';
import { authRouter } from './routes/auth.routes';
import { bookingsRouter } from './routes/bookings.routes';
import { healthRouter } from './routes/health.routes';
import { metricsRouter } from './routes/metrics.routes';
import { ownerApplicationsRouter } from './routes/owner-applications.routes';
import { ownerRouter } from './routes/owner.routes';
import { paymentsRouter } from './routes/payments.routes';
import { turfsRouter } from './routes/turfs.routes';
import { waitlistRouter } from './routes/waitlist.routes';
import { createPaymentGateway } from './services/gateway-factory';
import type { PaymentGateway } from './services/payment-gateway';
import { handleRazorpayWebhook } from './services/webhook.service';

export interface AppDeps {
  pool: Pool;
  redis: Redis;
  /** Optional injection for tests/smoke; production server.ts creates the configured gateway. */
  gateway?: PaymentGateway;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  const gateway = deps.gateway ?? createPaymentGateway(deps.pool);

  app.use(helmet());
  app.use(requestContext());
  app.use(cookieParser());

  // Health checks and Prometheus metrics sit outside /api/v1 and are not rate limited.
  app.use(healthRouter(deps.pool, deps.redis));
  app.use(metricsRouter(deps.pool, config.metricsToken));

  const api = express.Router();

  // Razorpay webhook: mounted before the global limiter, Origin check, and JSON
  // parser because it authenticates by raw-body signature (no cookies), keeps
  // its own 600/min fail-open IP budget, and never shares the 100 KB JSON limit.
  const webhookRouter = express.Router();
  webhookRouter.post(
    '/razorpay',
    rateLimit(deps.redis, {
      name: 'webhook_razorpay',
      limit: 600,
      windowSeconds: 60,
      key: clientIpKey,
      failClosed: false,
    }),
    express.raw({ type: '*/*', limit: '256kb' }),
    async (req, res) => {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      await handleRazorpayWebhook(deps.pool, gateway, {
        rawBody,
        signature: req.get('x-razorpay-signature'),
        headerEventId: req.get('x-razorpay-event-id'),
      });
      res.status(200).json({ received: true });
    },
  );
  api.use('/webhooks', webhookRouter);

  // Global per-IP budget. Fails closed for writes and auth routes, stays open
  // for read-only routes if Redis is unavailable.
  api.use(
    rateLimit(deps.redis, {
      name: 'global_ip',
      limit: 300,
      windowSeconds: 60,
      key: clientIpKey,
      failClosed: (req) =>
        (req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/auth'),
    }),
  );
  api.use(originCheck(config.appOrigin));
  api.use(express.json({ limit: '100kb' }));

  api.use('/auth', authRouter(deps.pool, deps.redis));
  api.use('/owner-applications', ownerApplicationsRouter(deps.pool));
  api.use('/admin', adminRouter(deps.pool, deps.redis, gateway));
  api.use('/turfs', turfsRouter(deps.pool));
  api.use('/owner', ownerRouter(deps.pool, deps.redis));
  api.use('/bookings', bookingsRouter(deps.pool, deps.redis, gateway));
  api.use('/payments', paymentsRouter(deps.pool, deps.redis, gateway));
  api.use('/waitlist', waitlistRouter(deps.pool, deps.redis));

  app.use('/api/v1', api);

  app.use((_req, _res, next) => {
    next(new AppError(404, 'NOT_FOUND', 'Route not found.'));
  });
  app.use(errorHandler);

  return app;
}
