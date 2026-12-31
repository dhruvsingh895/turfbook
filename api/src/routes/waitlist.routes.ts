import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { createAuthenticator } from '../http/middleware/authenticate';
import { requireIdempotencyKey } from '../http/middleware/idempotency-key';
import { rateLimit } from '../http/middleware/rate-limit';
import {
  listWaitlistQuerySchema,
  waitlistJoinBodySchema,
  type WaitlistJoinInput,
} from '../http/payment-schemas';
import { idParamSchema } from '../http/schemas';
import { validate } from '../http/validate';
import {
  deleteWaitlistEntry,
  joinWaitlist,
  listOwnWaitlistEntries,
} from '../services/waitlist.service';

/** Player waitlist endpoints: join, list own entries, withdraw/decline. */
export function waitlistRouter(pool: Pool, redis: Redis): Router {
  const router = Router();
  const auth = createAuthenticator(pool);

  router.use(auth.requireAuth);

  const writeLimiter = rateLimit(redis, {
    name: 'waitlist_write',
    limit: 20,
    windowSeconds: 60,
    key: (req) => req.user?.id ?? null,
    failClosed: true,
  });

  router.post(
    '/',
    writeLimiter,
    requireIdempotencyKey,
    validate({ body: waitlistJoinBodySchema }),
    async (req, res) => {
      const input = res.locals.body as WaitlistJoinInput;
      const idempotencyKey = res.locals.idempotencyKey as string;
      const result = await joinWaitlist(pool, { user: req.user!, input, idempotencyKey });
      res.status(result.status).json(result.body);
    },
  );

  router.get('/me', validate({ query: listWaitlistQuerySchema }), async (req, res) => {
    const query = res.locals.query as { page: number; limit: number };
    const result = await listOwnWaitlistEntries(pool, req.user!, query);
    res.status(200).json({ data: result.items, pagination: result.pagination });
  });

  router.delete('/:id', writeLimiter, validate({ params: idParamSchema }), async (req, res) => {
    const { id } = res.locals.params as { id: string };
    const entry = await deleteWaitlistEntry(pool, req.user!, id);
    res.status(200).json({ data: entry });
  });

  return router;
}
