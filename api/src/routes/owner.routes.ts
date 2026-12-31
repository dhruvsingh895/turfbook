import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { requestMeta } from '../http/request-meta';
import { createAuthenticator } from '../http/middleware/authenticate';
import { requireIdempotencyKey } from '../http/middleware/idempotency-key';
import { rateLimit } from '../http/middleware/rate-limit';
import {
  ownerBookingsQuerySchema,
  ownerCancelBodySchema,
  ownerStatsQuerySchema,
  type ListOwnerBookingsQuery,
  type OwnerCancelInput,
  type OwnerStatsQuery,
} from '../http/payment-schemas';
import { idParamSchema } from '../http/schemas';
import {
  createBlockBodySchema,
  createTurfBodySchema,
  listBlocksQuerySchema,
  patchTurfBodySchema,
  replaceOpeningHoursBodySchema,
  replacePeakPricesBodySchema,
  type CreateBlockInput,
  type CreateTurfInput,
  type ListBlocksQuery,
  type OpeningWindowInput,
  type PatchTurfInput,
  type PeakPriceInput,
} from '../http/turf-schemas';
import { validate } from '../http/validate';
import { listOwnerBookings } from '../services/bookings.service';
import { cancelBookingByOwner } from '../services/cancellations.service';
import { getOwnerTurfStats } from '../services/owner-stats.service';
import {
  createBlock,
  createTurf,
  deleteBlock,
  getOwnTurf,
  listBlocks,
  listOwnTurfs,
  replaceOpeningHours,
  replacePeakPrices,
  updateTurf,
} from '../services/turfs.service';

/** Owner turf management. Requires role OWNER; each handler scopes queries by owner id. */
export function ownerRouter(pool: Pool, redis: Redis): Router {
  const router = Router();
  const auth = createAuthenticator(pool);

  router.use(auth.requireAuth, auth.requireRole('OWNER'));

  router.post('/turfs', validate({ body: createTurfBodySchema }), async (req, res) => {
    const input = res.locals.body as CreateTurfInput;
    const turf = await createTurf(pool, { owner: req.user!, input, meta: requestMeta(req) });
    res.status(201).json({ data: turf });
  });

  router.get('/turfs', async (req, res) => {
    const turfs = await listOwnTurfs(pool, req.user!.id);
    res.status(200).json({ data: turfs });
  });

  router.get('/turfs/:id', validate({ params: idParamSchema }), async (req, res) => {
    const { id } = res.locals.params as { id: string };
    const turf = await getOwnTurf(pool, req.user!.id, id);
    res.status(200).json({ data: turf });
  });

  router.patch(
    '/turfs/:id',
    validate({ params: idParamSchema, body: patchTurfBodySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const input = res.locals.body as PatchTurfInput;
      const turf = await updateTurf(pool, { owner: req.user!, turfId: id, input, meta: requestMeta(req) });
      res.status(200).json({ data: turf });
    },
  );

  router.put(
    '/turfs/:id/opening-hours',
    validate({ params: idParamSchema, body: replaceOpeningHoursBodySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const { windows } = res.locals.body as { windows: OpeningWindowInput[] };
      const turf = await replaceOpeningHours(pool, {
        owner: req.user!,
        turfId: id,
        windows,
        meta: requestMeta(req),
      });
      res.status(200).json({ data: turf });
    },
  );

  router.put(
    '/turfs/:id/peak-prices',
    validate({ params: idParamSchema, body: replacePeakPricesBodySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const { rules } = res.locals.body as { rules: PeakPriceInput[] };
      const turf = await replacePeakPrices(pool, {
        owner: req.user!,
        turfId: id,
        rules,
        meta: requestMeta(req),
      });
      res.status(200).json({ data: turf });
    },
  );

  router.get(
    '/turfs/:id/blocks',
    validate({ params: idParamSchema, query: listBlocksQuerySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const query = res.locals.query as ListBlocksQuery;
      const blocks = await listBlocks(pool, { ownerId: req.user!.id, turfId: id, query });
      res.status(200).json({ data: blocks });
    },
  );

  router.post(
    '/turfs/:id/blocks',
    validate({ params: idParamSchema, body: createBlockBodySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const input = res.locals.body as CreateBlockInput;
      const block = await createBlock(pool, {
        owner: req.user!,
        turfId: id,
        input,
        meta: requestMeta(req),
      });
      res.status(201).json({ data: block });
    },
  );

  router.delete('/blocks/:id', validate({ params: idParamSchema }), async (req, res) => {
    const { id } = res.locals.params as { id: string };
    await deleteBlock(pool, { owner: req.user!, blockId: id, meta: requestMeta(req) });
    res.status(204).end();
  });

  router.get(
    '/turfs/:id/bookings',
    validate({ params: idParamSchema, query: ownerBookingsQuerySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const query = res.locals.query as ListOwnerBookingsQuery;
      const result = await listOwnerBookings(pool, { ownerId: req.user!.id, turfId: id, query });
      res.status(200).json({ data: result.items, pagination: result.pagination });
    },
  );

  router.get(
    '/turfs/:id/stats',
    validate({ params: idParamSchema, query: ownerStatsQuerySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const query = res.locals.query as OwnerStatsQuery;
      const stats = await getOwnerTurfStats(pool, { ownerId: req.user!.id, turfId: id, query });
      res.status(200).json({ data: stats });
    },
  );

  router.post(
    '/bookings/:id/cancel',
    rateLimit(redis, {
      name: 'bookings_cancel',
      limit: 10,
      windowSeconds: 60,
      key: (req) => req.user?.id ?? null,
      failClosed: true,
    }),
    requireIdempotencyKey,
    validate({ params: idParamSchema, body: ownerCancelBodySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const input = res.locals.body as OwnerCancelInput;
      const idempotencyKey = res.locals.idempotencyKey as string;
      const result = await cancelBookingByOwner(pool, {
        owner: req.user!,
        bookingId: id,
        input,
        idempotencyKey,
        meta: requestMeta(req),
      });
      res.status(result.status).json(result.body);
    },
  );

  return router;
}
