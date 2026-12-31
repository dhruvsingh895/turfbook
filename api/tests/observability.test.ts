import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { redact } from '../src/logger';
import { isMetricsAuthorized, resetHttpMetricsForTests } from '../src/observability/metrics';
import { metricsRouter } from '../src/routes/metrics.routes';
import {
  DEFAULT_SIGNAL_THRESHOLDS,
  collectOperationalSignals,
  evaluateSignals,
  type OperationalSignals,
} from '../src/observability/signals';
import {
  createHoldFixture,
  createOwnerAgent,
  createPublishedTurf,
  createTestContext,
  expireHoldInDb,
  futureDate,
  registerPlayer,
  resetState,
  slotStartAt,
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
  resetHttpMetricsForTests();
});

function zeroSignals(overrides: Partial<OperationalSignals> = {}): OperationalSignals {
  return {
    webhookFailedEvents: 0,
    webhookStaleEvents: 0,
    openReconciliationIssues: 0,
    failedRefunds: 0,
    holdExpiryBacklog: 0,
    outboxBacklog: 0,
    outboxFailed: 0,
    outboxOldestPendingSeconds: 0,
    ...overrides,
  };
}

describe('observability', () => {
  it('exposes Prometheus HTTP metrics with route-normalized labels and process metrics', async () => {
    const live = await request(ctx.app).get('/health/live');
    expect(live.status).toBe(200);
    const missingTurf = await request(ctx.app).get('/api/v1/turfs/00000000-0000-4000-8000-000000000000');
    expect(missingTurf.status).toBe(404);
    const invalidTurfId = await request(ctx.app).get('/api/v1/turfs/not-a-uuid-scanner-path');
    expect(invalidTurfId.status).toBe(400);
    const missingRoute = await request(ctx.app).get('/api/v1/does-not-exist');
    expect(missingRoute.status).toBe(404);

    const metrics = await request(ctx.app).get('/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.headers['content-type']).toContain('text/plain; version=0.0.4');
    expect(metrics.headers['cache-control']).toBe('no-store');
    expect(metrics.text).toContain(
      'turfbook_http_requests_total{method="GET",route="/health/live",status="200"} 1',
    );
    expect(metrics.text).toContain(
      'turfbook_http_requests_total{method="GET",route="/api/v1/turfs/:id",status="404"} 1',
    );
    expect(metrics.text).toContain(
      'turfbook_http_requests_total{method="GET",route="/api/v1/turfs/:id",status="400"} 1',
    );
    expect(metrics.text).not.toContain('not-a-uuid-scanner-path');
    expect(metrics.text).toContain(
      'turfbook_http_requests_total{method="GET",route="unmatched",status="404"} 1',
    );
    expect(metrics.text).toContain(
      'turfbook_http_request_duration_seconds_bucket{method="GET",route="/health/live",le="+Inf"} 1',
    );
    expect(metrics.text).toContain(
      'turfbook_http_request_duration_seconds_count{method="GET",route="/health/live"} 1',
    );
    expect(metrics.text).toMatch(/^turfbook_process_uptime_seconds \d+(\.\d+)?$/m);
    expect(metrics.text).toMatch(/^turfbook_process_resident_memory_bytes \d+$/m);
    expect(metrics.text).toContain('turfbook_db_up 1');
    expect(metrics.text).toMatch(/^turfbook_reconciliation_open_issues 0$/m);
    expect(metrics.text).toMatch(/^turfbook_outbox_backlog 0$/m);
  });

  it('computes webhook, reconciliation, refund, hold-expiry, and outbox signals from the database', async () => {
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(
      ctx,
      player.agent,
      turf.id,
      slotStartAt(futureDate(7), '10:00'),
    );
    await expireHoldInDb(ctx, hold.bookingId);

    await ctx.pool.query(
      `INSERT INTO refunds (payment_id, amount_minor, reason, status, idempotency_key, last_error)
       VALUES ($1, 100000, 'PLAYER_CANCELLED', 'FAILED', 'obs-failed-refund-1', 'gateway down')`,
      [hold.paymentId],
    );
    const run = await ctx.pool.query<{ id: string }>(
      `INSERT INTO reconciliation_runs (provider, status, window_start, window_end, finished_at)
       VALUES ('razorpay', 'COMPLETED', now() - interval '1 hour', now(), now())
       RETURNING id`,
    );
    await ctx.pool.query(
      `INSERT INTO reconciliation_issues (run_id, type, provider_ref, status)
       VALUES ($1, 'PAYMENT_STATUS_MISMATCH', 'pay_obs_1', 'OPEN')`,
      [run.rows[0]!.id],
    );
    await ctx.pool.query(
      `INSERT INTO webhook_events (provider, provider_event_id, event_type, payload, status, attempts, last_error)
       VALUES
         ('razorpay', 'evt_failed_obs', 'payment.captured', '{}'::jsonb, 'FAILED', 1, 'boom'),
         ('razorpay', 'evt_stale_obs', 'payment.captured', '{}'::jsonb, 'RECEIVED', 0, NULL)`,
    );
    await ctx.pool.query(
      `UPDATE webhook_events SET received_at = now() - interval '10 minutes'
        WHERE provider_event_id = 'evt_stale_obs'`,
    );
    await ctx.pool.query(
      `INSERT INTO outbox_messages (topic, recipient_email, payload, dedupe_key, scheduled_for, status)
       VALUES
         ('booking_confirmed', 'a@example.com', '{}'::jsonb, 'obs-due', now() - interval '120 seconds', 'PENDING'),
         ('booking_reminder', 'a@example.com', '{}'::jsonb, 'obs-future', now() + interval '2 days', 'PENDING'),
         ('booking_confirmed', 'a@example.com', '{}'::jsonb, 'obs-enqueued', now(), 'ENQUEUED'),
         ('booking_confirmed', 'a@example.com', '{}'::jsonb, 'obs-failed', now(), 'FAILED')`,
    );

    const signals = await collectOperationalSignals(ctx.pool);
    expect(signals.webhookFailedEvents).toBe(1);
    expect(signals.webhookStaleEvents).toBe(1);
    expect(signals.openReconciliationIssues).toBe(1);
    expect(signals.failedRefunds).toBe(1);
    expect(signals.holdExpiryBacklog).toBe(1);
    expect(signals.outboxBacklog).toBe(2);
    expect(signals.outboxFailed).toBe(1);
    expect(signals.outboxOldestPendingSeconds).toBeGreaterThanOrEqual(110);
    expect(signals.outboxOldestPendingSeconds).toBeLessThan(600);

    const metrics = await request(ctx.app).get('/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.text).toMatch(/^turfbook_webhook_failed_events 1$/m);
    expect(metrics.text).toMatch(/^turfbook_webhook_stale_events 1$/m);
    expect(metrics.text).toMatch(/^turfbook_reconciliation_open_issues 1$/m);
    expect(metrics.text).toMatch(/^turfbook_refunds_failed 1$/m);
    expect(metrics.text).toMatch(/^turfbook_hold_expiry_backlog 1$/m);
    expect(metrics.text).toMatch(/^turfbook_outbox_backlog 2$/m);
    expect(metrics.text).toMatch(/^turfbook_outbox_failed 1$/m);
    expect(metrics.text).toMatch(/^turfbook_outbox_oldest_pending_seconds 1[1-9]\d$/m);
  });

  it('evaluates signal thresholds and protects metrics with an optional bearer token', () => {
    expect(evaluateSignals(zeroSignals())).toEqual([]);
    expect(evaluateSignals(zeroSignals(), DEFAULT_SIGNAL_THRESHOLDS)).toEqual([]);

    const alerts = evaluateSignals(
      zeroSignals({
        webhookFailedEvents: 1,
        webhookStaleEvents: 1,
        openReconciliationIssues: 2,
        failedRefunds: 1,
        holdExpiryBacklog: 3,
        outboxBacklog: 101,
        outboxFailed: 1,
        outboxOldestPendingSeconds: 601,
      }),
    );
    expect(alerts.map((alert) => alert.signal)).toEqual([
      'webhookFailedEvents',
      'webhookStaleEvents',
      'openReconciliationIssues',
      'failedRefunds',
      'holdExpiryBacklog',
      'outboxBacklog',
      'outboxFailed',
      'outboxOldestPendingSeconds',
    ]);

    expect(isMetricsAuthorized(undefined, undefined)).toBe(true);
    expect(isMetricsAuthorized(undefined, 'metrics-secret')).toBe(false);
    expect(isMetricsAuthorized('Bearer wrong', 'metrics-secret')).toBe(false);
    expect(isMetricsAuthorized('Bearer metrics-secret', 'metrics-secret')).toBe(true);
  });

  it('returns 401 for a missing or wrong bearer token when METRICS_TOKEN is configured', async () => {
    const protectedApp = express();
    protectedApp.use(metricsRouter(ctx.pool, 'metrics-secret'));

    const missing = await request(protectedApp).get('/metrics');
    expect(missing.status).toBe(401);
    expect(missing.headers['www-authenticate']).toBe('Bearer');
    expect(missing.text).not.toContain('turfbook_db_up');

    const wrong = await request(protectedApp).get('/metrics').set('Authorization', 'Bearer wrong');
    expect(wrong.status).toBe(401);

    const ok = await request(protectedApp).get('/metrics').set('Authorization', 'Bearer metrics-secret');
    expect(ok.status).toBe(200);
    expect(ok.text).toContain('turfbook_db_up');
  });

  it('logs request id, authenticated user id, route template, status, and duration as JSON', async () => {
    const player = await registerPlayer(ctx);
    const originalLogLevel = config.logLevel;
    const mutableConfig = config as unknown as { logLevel: string };
    mutableConfig.logLevel = 'info';
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    try {
      const response = await player.agent.get('/api/v1/auth/me');
      expect(response.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      spy.mockRestore();
      mutableConfig.logLevel = originalLogLevel;
    }

    const parsed = lines
      .join('')
      .split('\n')
      .filter((line) => line.trim().startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.message === 'http.request' && entry.path === '/api/v1/auth/me');
    expect(parsed).toBeDefined();
    expect(parsed).toMatchObject({
      level: 'info',
      method: 'GET',
      route: '/api/v1/auth/me',
      path: '/api/v1/auth/me',
      status: 200,
      userId: player.user.id,
    });
    expect(typeof parsed?.requestId).toBe('string');
    expect(typeof parsed?.durationMs).toBe('number');

    expect(
      redact({
        password: 'p',
        nested: { tokenHash: 't', keep: 1, apiKey: 'k' },
        list: [{ secret: 's', ok: true }],
        note: 'fine',
      }),
    ).toEqual({
      password: '[redacted]',
      nested: { tokenHash: '[redacted]', keep: 1, apiKey: '[redacted]' },
      list: [{ secret: '[redacted]', ok: true }],
      note: 'fine',
    });
  });
});
