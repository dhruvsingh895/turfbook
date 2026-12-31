import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function healthRouter(pool: Pool, redis: Redis): Router {
  const router = Router();

  router.get('/health/live', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  router.get('/health/ready', async (_req, res) => {
    const [postgres, redisCheck] = await Promise.allSettled([
      withTimeout(pool.query('SELECT 1'), 2000),
      withTimeout(redis.ping(), 2000),
    ]);
    const checks = {
      postgres: postgres.status === 'fulfilled' ? 'ok' : 'error',
      redis: redisCheck.status === 'fulfilled' ? 'ok' : 'error',
    };
    const ready = checks.postgres === 'ok' && checks.redis === 'ok';
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'error', checks });
  });

  return router;
}
