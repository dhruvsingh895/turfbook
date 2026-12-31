import { Router } from 'express';
import type { Pool } from 'pg';
import { idParamSchema } from '../http/schemas';
import {
  availabilityQuerySchema,
  listPublicTurfsQuerySchema,
  type AvailabilityQuery,
  type ListPublicTurfsQuery,
} from '../http/turf-schemas';
import { validate } from '../http/validate';
import { getAvailability, getPublicTurf, listPublicTurfs } from '../services/turfs-public.service';

/** Public, read-only turf discovery. The global per-IP limiter applies (fail-open on Redis outage). */
export function turfsRouter(pool: Pool): Router {
  const router = Router();

  router.get('/', validate({ query: listPublicTurfsQuerySchema }), async (_req, res) => {
    const query = res.locals.query as ListPublicTurfsQuery;
    const result = await listPublicTurfs(pool, query);
    res.status(200).json({ data: result.items, pagination: result.pagination });
  });

  router.get('/:id', validate({ params: idParamSchema }), async (_req, res) => {
    const { id } = res.locals.params as { id: string };
    const turf = await getPublicTurf(pool, id);
    res.status(200).json({ data: turf });
  });

  router.get(
    '/:id/availability',
    validate({ params: idParamSchema, query: availabilityQuerySchema }),
    async (_req, res) => {
      const { id } = res.locals.params as { id: string };
      const query = res.locals.query as AvailabilityQuery;
      const availability = await getAvailability(pool, id, query);
      res.status(200).json({ data: availability });
    },
  );

  return router;
}
