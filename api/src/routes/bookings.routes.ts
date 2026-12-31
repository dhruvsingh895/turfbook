import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { requireIdempotencyKey } from '../http/middleware/idempotency-key';
import { createAuthenticator } from '../http/middleware/authenticate';
import { rateLimit } from '../http/middleware/rate-limit';
import { requestMeta } from '../http/request-meta';
import { idParamSchema } from '../http/schemas';
import {
  createBookingBodySchema,
  listBookingsQuerySchema,
  type CreateBookingInput,
  type ListBookingsQuery,
} from '../http/booking-schemas';
import { validate } from '../http/validate';
import { createHold, getBookingForUser, listOwnBookings } from '../services/bookings.service';
import { cancelBookingByPlayer } from '../services/cancellations.service';
import type { PaymentGateway } from '../services/payment-gateway';
import { createPaymentOrder } from '../services/payments.service';

export function bookingsRouter(pool: Pool, redis: Redis, gateway: PaymentGateway): Router {
  const router = Router();
  const auth = createAuthenticator(pool);

  router.use(auth.requireAuth);

  router.post(
    '/',
    rateLimit(redis, {
      name: 'bookings_create',
      limit: 20,
      windowSeconds: 60,
      key: (req) => req.user?.id ?? null,
      failClosed: true,
    }),
    requireIdempotencyKey,
    validate({ body: createBookingBodySchema }),
    async (req, res) => {
      const input = res.locals.body as CreateBookingInput;
      const idempotencyKey = res.locals.idempotencyKey as string;
      const result = await createHold(pool, { user: req.user!, input, idempotencyKey });
      res.status(result.status).json(result.body);
    },
  );

  router.get('/', validate({ query: listBookingsQuerySchema }), async (req, res) => {
    const query = res.locals.query as ListBookingsQuery;
    const result = await listOwnBookings(pool, req.user!, query);
    res.status(200).json({ data: result.items, pagination: result.pagination });
  });

  router.get('/:id', validate({ params: idParamSchema }), async (req, res) => {
    const { id } = res.locals.params as { id: string };
    const booking = await getBookingForUser(pool, req.user!, id);
    res.status(200).json({ data: booking });
  });

  router.post(
    '/:id/payment-order',
    rateLimit(redis, {
      name: 'bookings_payment_order',
      limit: 20,
      windowSeconds: 60,
      key: (req) => req.user?.id ?? null,
      failClosed: true,
    }),
    validate({ params: idParamSchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const order = await createPaymentOrder(pool, gateway, { user: req.user!, bookingId: id });
      res.status(200).json({ data: order });
    },
  );

  router.post(
    '/:id/cancel',
    rateLimit(redis, {
      name: 'bookings_cancel',
      limit: 10,
      windowSeconds: 60,
      key: (req) => req.user?.id ?? null,
      failClosed: true,
    }),
    requireIdempotencyKey,
    validate({ params: idParamSchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const idempotencyKey = res.locals.idempotencyKey as string;
      const result = await cancelBookingByPlayer(pool, {
        user: req.user!,
        bookingId: id,
        idempotencyKey,
        meta: requestMeta(req),
      });
      res.status(result.status).json(result.body);
    },
  );

  return router;
}
