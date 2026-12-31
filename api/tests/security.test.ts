import express from 'express';
import Redis from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { errorHandler } from '../src/http/error-handler';
import { clientIpKey, rateLimit } from '../src/http/middleware/rate-limit';
import {
  createTestContext,
  registerPlayer,
  resetState,
  TEST_ORIGIN,
  VALID_APPLICATION,
  type TestContext,
} from './helpers';

let ctx: TestContext;

beforeAll(() => {
  ctx = createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await resetState(ctx);
});

describe('rate limits, CSRF origin checks, error envelope and dependency failures', () => {
  it('limits register/login to 10 requests per minute per IP and returns 429 with Retry-After', async () => {
    const attempt = (index: number) =>
      request(ctx.app)
        .post('/api/v1/auth/login')
        .set('Origin', TEST_ORIGIN)
        .send({ email: `nobody-${index}@example.com`, password: 'wrong password 123' });

    for (let i = 0; i < 10; i += 1) {
      const res = await attempt(i);
      expect(res.status).toBe(401);
      expect(res.headers['ratelimit-limit']).toBe('10');
    }

    const blocked = await attempt(10);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(blocked.headers['ratelimit-remaining']).toBe('0');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(blocked.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(typeof blocked.body.error.requestId).toBe('string');

    // A different account's failed-login counter is not what blocked this request.
    const failures = await ctx.redis.keys('rl:login_fail:*');
    expect(failures).toHaveLength(10);

    const live = await request(ctx.app).get('/health/live');
    expect(live.status).toBe(200);
  });

  it('rateLimit middleware blocks after the configured limit and sets Retry-After', async () => {
    const app = express();
    app.get(
      '/limited',
      rateLimit(ctx.redis, {
        name: 'unit_test',
        limit: 2,
        windowSeconds: 60,
        key: clientIpKey,
        failClosed: true,
      }),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    app.use(errorHandler);

    expect((await request(app).get('/limited')).status).toBe(200);
    expect((await request(app).get('/limited')).status).toBe(200);
    const third = await request(app).get('/limited');
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    expect(third.headers['ratelimit-remaining']).toBe('0');
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('rejects missing, null or mismatched Origin on writes while allowing safe methods and Referer fallback', async () => {
    const player = await registerPlayer(ctx);
    const post = () => player.agent.post('/api/v1/owner-applications').send(VALID_APPLICATION);

    const noOrigin = await post();
    expect(noOrigin.status).toBe(403);
    expect(noOrigin.body.error.code).toBe('FORBIDDEN');

    const nullOrigin = await post().set('Origin', 'null');
    expect(nullOrigin.status).toBe(403);

    const lookalike = await post().set('Origin', 'http://localhost:5173.evil.example');
    expect(lookalike.status).toBe(403);

    const badOriginGoodReferer = await post()
      .set('Origin', 'http://evil.example')
      .set('Referer', `${TEST_ORIGIN}/apply`);
    expect(badOriginGoodReferer.status).toBe(403);

    const goodOriginBadReferer = await post()
      .set('Origin', TEST_ORIGIN)
      .set('Referer', 'http://evil.example/page');
    expect(goodOriginBadReferer.status).toBe(201);

    const refererFallback = await post()
      .set('Referer', `${TEST_ORIGIN}/apply`)
      .send({ ...VALID_APPLICATION, businessName: 'Referer Sports' });
    expect(refererFallback.status).toBe(409); // second application -> the origin check passed

    const safeGet = await player.agent.get('/api/v1/auth/me').set('Origin', 'http://evil.example');
    expect(safeGet.status).toBe(200);

    const count = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM owner_applications');
    expect(count.rows[0]!.count).toBe('1');
  });

  it('returns errors in the standard envelope with request ids and safe messages', async () => {
    const withId = await request(ctx.app).get('/api/v1/does-not-exist').set('X-Request-Id', 'test-req-0001');
    expect(withId.status).toBe(404);
    expect(withId.body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Route not found.', requestId: 'test-req-0001' },
    });
    expect(withId.headers['x-request-id']).toBe('test-req-0001');
    expect(Number.isNaN(Date.parse(withId.headers['x-server-time'] ?? ''))).toBe(false);

    const generated = await request(ctx.app).get('/api/v1/does-not-exist');
    expect(generated.headers['x-request-id']).toMatch(/^req_/);
    expect(generated.body.error.requestId).toBe(generated.headers['x-request-id']);

    const malformed = await request(ctx.app)
      .post('/api/v1/auth/login')
      .set('Origin', TEST_ORIGIN)
      .set('Content-Type', 'application/json')
      .send('{"email":');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('VALIDATION_ERROR');
    expect(malformed.body.error.message).toBe('Malformed JSON body.');
    expect(typeof malformed.body.error.requestId).toBe('string');
    expect(JSON.stringify(malformed.body)).not.toMatch(/at .*\.(ts|js):\d+/);

    const huge = await request(ctx.app)
      .post('/api/v1/auth/login')
      .set('Origin', TEST_ORIGIN)
      .send({ email: 'a@b.co', password: 'x'.repeat(110 * 1024) });
    expect(huge.status).toBe(413);
    expect(huge.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('fails closed for auth and writes, and reports not-ready, when Redis is unavailable; public reads keep working', async () => {
    const brokenRedis = new Redis('redis://127.0.0.1:6399/0', {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      connectTimeout: 200,
      retryStrategy: () => null,
    });
    brokenRedis.on('error', () => undefined);

    try {
      const brokenApp = createApp({ pool: ctx.pool, redis: brokenRedis });

      const live = await request(brokenApp).get('/health/live');
      expect(live.status).toBe(200);

      const ready = await request(brokenApp).get('/health/ready');
      expect(ready.status).toBe(503);
      expect(ready.body).toEqual({ status: 'error', checks: { postgres: 'ok', redis: 'error' } });

      const login = await request(brokenApp)
        .post('/api/v1/auth/login')
        .set('Origin', TEST_ORIGIN)
        .send({ email: 'a@b.co', password: 'whatever-password' });
      expect(login.status).toBe(503);
      expect(login.body.error.code).toBe('SERVICE_UNAVAILABLE');

      const write = await request(brokenApp)
        .post('/api/v1/owner-applications')
        .set('Origin', TEST_ORIGIN)
        .send(VALID_APPLICATION);
      expect(write.status).toBe(503);
      expect(write.body.error.code).toBe('SERVICE_UNAVAILABLE');

      const read = await request(brokenApp).get('/api/v1/does-not-exist');
      expect(read.status).toBe(404);
      expect(read.body.error.code).toBe('NOT_FOUND');
    } finally {
      brokenRedis.disconnect();
    }
  });

  it('serves health checks and sets basic security headers without x-powered-by', async () => {
    const live = await request(ctx.app).get('/health/live');
    expect(live.status).toBe(200);
    expect(live.body).toEqual({ status: 'ok' });
    expect(live.headers['x-content-type-options']).toBe('nosniff');
    expect(live.headers['x-powered-by']).toBeUndefined();
    expect(live.headers['content-security-policy']).toBeTruthy();

    const ready = await request(ctx.app).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'ok', checks: { postgres: 'ok', redis: 'ok' } });
  });
});
