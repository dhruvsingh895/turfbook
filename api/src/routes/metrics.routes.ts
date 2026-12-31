import { Router } from 'express';
import type { Pool } from 'pg';
import { isMetricsAuthorized, renderMetrics } from '../observability/metrics';

/** Prometheus scrape endpoint. Lives outside /api/v1 like the health routes. */
export function metricsRouter(pool: Pool, token: string | undefined): Router {
  const router = Router();

  router.get('/metrics', async (req, res) => {
    if (!isMetricsAuthorized(req.get('authorization'), token)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).type('text/plain').send('Unauthorized\n');
      return;
    }
    const body = await renderMetrics(pool);
    res
      .status(200)
      .setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
      .setHeader('Cache-Control', 'no-store')
      .send(body);
  });

  return router;
}
