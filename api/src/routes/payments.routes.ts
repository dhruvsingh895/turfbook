import { Router } from 'express';
import type { Pool } from 'pg';
import { createAuthenticator } from '../http/middleware/authenticate';
import {
  verifyRazorpayPaymentBodySchema,
  type VerifyRazorpayPaymentInput,
} from '../http/payment-schemas';
import { validate } from '../http/validate';
import type { PaymentGateway } from '../services/payment-gateway';
import { verifyRazorpayPayment } from '../services/payments.service';

/** Player payment endpoints (checkout verification). */
export function paymentsRouter(pool: Pool, gateway: PaymentGateway): Router {
  const router = Router();
  const auth = createAuthenticator(pool);

  router.use(auth.requireAuth);

  router.post('/razorpay/verify', validate({ body: verifyRazorpayPaymentBodySchema }), async (req, res) => {
    const input = res.locals.body as VerifyRazorpayPaymentInput;
    const result = await verifyRazorpayPayment(pool, gateway, { user: req.user!, input });
    res.status(result.status).json({ data: result.data });
  });

  return router;
}
