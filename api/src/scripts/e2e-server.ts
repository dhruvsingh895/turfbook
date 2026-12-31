import express from 'express';
import { createApp } from '../app';
import { config } from '../config';
import { createPool } from '../db/pool';
import { createRedis } from '../redis';
import { FakePaymentGateway } from '../services/fake-gateway';
import { hashPassword } from '../services/password';
import { hmacSha256Hex } from '../services/payment-signatures';
import { processPendingReconciliationRuns } from '../services/reconciliation.service';
import { runRefundExecutor } from '../services/refund-executor.service';

/**
 * Dedicated API process for the committed browser E2E suite.
 *
 * This file is only launched by `e2e/global-setup.ts` and is never imported by
 * the production server. It refuses to boot unless NODE_ENV=test, the database
 * name ends with `_e2e`, and Redis selects a non-zero database, because its
 * control routes can truncate state and fabricate signed test payments.
 *
 * Control endpoints live on an outer Express app mounted at
 * `/api/v1/__e2e__`, BEFORE the production app. That keeps test-only routes out
 * of createApp() while still letting the mocked Razorpay Checkout in the
 * browser call `/api/v1/__e2e__/payments/capture` through the Vite proxy.
 */

function fail(message: string): never {
  throw new Error(message);
}

function databaseNameFromUrl(urlText: string): string {
  const url = new URL(urlText);
  return decodeURIComponent(url.pathname.replace(/^\//, ''));
}

function assertSafeE2eEnvironment(): void {
  if (config.nodeEnv !== 'test') {
    fail('e2e-server must run with NODE_ENV=test.');
  }
  if (config.isProduction) {
    fail('e2e-server must never run in production.');
  }
  const dbName = databaseNameFromUrl(config.databaseUrl);
  if (!/^[A-Za-z0-9_]+$/.test(dbName) || !dbName.endsWith('_e2e')) {
    fail('e2e-server requires a simple database name ending in _e2e.');
  }
  const redisUrl = new URL(config.redisUrl);
  const redisDb = Number(redisUrl.pathname.replace(/^\//, '') || '0');
  if (!Number.isInteger(redisDb) || redisDb <= 0) {
    fail('e2e-server requires a non-zero Redis database so dev DB 0 is never flushed.');
  }
  if (!config.razorpayKeySecret) {
    fail('e2e-server requires RAZORPAY_KEY_SECRET to sign fake checkout payments.');
  }
}

assertSafeE2eEnvironment();

const pool = createPool();
const redis = createRedis();
const gateway = new FakePaymentGateway(config.razorpayKeyId ?? 'rzp_test_e2e_key', {
  orderIdPrefix: 'order_e2e_',
});

const TRUNCATE_SQL = `TRUNCATE TABLE audit_logs, outbox_messages, webhook_events, reconciliation_issues, reconciliation_runs,
  idempotency_keys, refunds, payments, waitlist_entries, reservations,
  turf_peak_prices, turf_opening_hours, turfs, owner_applications, sessions, users
  RESTART IDENTITY CASCADE`;

async function seedAdmin(): Promise<void> {
  const email = (process.env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD ?? '';
  const fullName = (process.env.ADMIN_FULL_NAME ?? 'TurfBook Admin').trim() || 'TurfBook Admin';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    fail('ADMIN_EMAIL must be set to a valid email address for the E2E reset endpoint.');
  }
  if (password.length < 12) {
    fail('ADMIN_PASSWORD must be at least 12 characters for the E2E reset endpoint.');
  }
  const passwordHash = await hashPassword(password);
  await pool.query(
    `INSERT INTO users (email, password_hash, full_name, role, is_active)
     VALUES ($1, $2, $3, 'ADMIN', true)`,
    [email, passwordHash, fullName],
  );
}

const control = express.Router();
control.use(express.json({ limit: '100kb' }));

control.post('/reset', async (_req, res) => {
  try {
    await pool.query(TRUNCATE_SQL);
    await redis.flushdb();
    gateway.reset();
    await seedAdmin();
    res.status(200).json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: { code: 'E2E_RESET_FAILED', message } });
  }
});

control.post('/payments/capture', async (req, res) => {
  const orderId = typeof req.body?.orderId === 'string' ? req.body.orderId : '';
  if (!orderId) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'orderId is required.' } });
    return;
  }
  try {
    const payment = gateway.captureOrder(orderId);
    const keySecret = config.razorpayKeySecret;
    if (!keySecret) throw new Error('RAZORPAY_KEY_SECRET is not configured.');
    const signature = hmacSha256Hex(keySecret, `${orderId}|${payment.id}`);
    res.status(200).json({
      razorpayOrderId: orderId,
      razorpayPaymentId: payment.id,
      razorpaySignature: signature,
      amountMinor: payment.amountMinor,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(404).json({ error: { code: 'E2E_CAPTURE_FAILED', message } });
  }
});

control.post('/reconciliation/process', async (_req, res) => {
  try {
    const processed = await processPendingReconciliationRuns(pool, gateway);
    res.status(200).json({
      data: processed.map((run) => ({ id: run.id, status: run.status, issuesFound: run.issuesFound })),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: { code: 'E2E_RECONCILIATION_FAILED', message } });
  }
});

control.post('/refunds/process', async (_req, res) => {
  try {
    const result = await runRefundExecutor(pool, gateway);
    res.status(200).json({ data: result });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: { code: 'E2E_REFUND_FAILED', message } });
  }
});

const app = express();
app.disable('x-powered-by');
app.use('/api/v1/__e2e__', control);
app.use(createApp({ pool, redis, gateway }));

const server = app.listen(config.port, '127.0.0.1', () => {
  process.stdout.write(`e2e-server listening on http://127.0.0.1:${config.port}\n`);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => {
    void Promise.allSettled([pool.end(), redis.quit().catch(() => undefined)]).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 5000).unref();
  process.stdout.write(`e2e-server stopping (${signal})\n`);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
