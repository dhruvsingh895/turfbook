import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { createAuthenticator } from '../http/middleware/authenticate';
import { rateLimit } from '../http/middleware/rate-limit';
import {
  demoConfirmBodySchema,
  verifyRazorpayPaymentBodySchema,
  type DemoConfirmInput,
  type VerifyRazorpayPaymentInput,
} from '../http/payment-schemas';
import { validate } from '../http/validate';
import type { PaymentGateway } from '../services/payment-gateway';
import { confirmDemoPayment, verifyRazorpayPayment } from '../services/payments.service';

/** Player payment endpoints (checkout verification and simulated demo capture). */
export function paymentsRouter(pool: Pool, redis: Redis, gateway: PaymentGateway): Router {
  const router = Router();
  const auth = createAuthenticator(pool);

  router.use(auth.requireAuth);

  router.post('/razorpay/verify', validate({ body: verifyRazorpayPaymentBodySchema }), async (req, res) => {
    const input = res.locals.body as VerifyRazorpayPaymentInput;
    const result = await verifyRazorpayPayment(pool, gateway, { user: req.user!, input });
    res.status(result.status).json({ data: result.data });
  });

  router.post(
    '/demo/confirm',
    rateLimit(redis, {
      name: 'payments_demo_confirm',
      limit: 20,
      windowSeconds: 60,
      key: (req) => req.user?.id ?? null,
      failClosed: true,
    }),
    validate({ body: demoConfirmBodySchema }),
    async (req, res) => {
      const input = res.locals.body as DemoConfirmInput;
      const result = await confirmDemoPayment(pool, gateway, { user: req.user!, input });
      res.status(result.status).json({ data: result.data });
    },
  );

  return router;
}
