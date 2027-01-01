import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Load the repo-root .env for local development. Real deployments set env vars
// directly; variables already present in process.env always win.
const envCandidates = [
  path.resolve(__dirname, '../../.env'), // api/src or api/dist -> repo root
  path.resolve(process.cwd(), '../.env'), // running from api/
  path.resolve(process.cwd(), '.env'), // running from repo root
];
for (const candidate of envCandidates) {
  if (fs.existsSync(candidate)) {
    dotenv.config({ path: candidate, quiet: true });
    break;
  }
}

const optionalNonEmpty = z.preprocess(
  (value) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
  z.string().trim().min(1).optional(),
);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_ORIGIN: z.string().trim().optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  METRICS_TOKEN: optionalNonEmpty,
  TRUST_PROXY: z.enum(['true', 'false', '1', '0']).default('false'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(8760).default(168),
  HOLD_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(600),
  WAITLIST_OFFER_TTL_MINUTES: z.coerce.number().int().min(1).max(120).default(15),
  PAYMENT_GATEWAY: z.enum(['razorpay', 'demo', 'fake']).default('razorpay'),
  RAZORPAY_KEY_ID: optionalNonEmpty,
  RAZORPAY_KEY_SECRET: optionalNonEmpty,
  RAZORPAY_WEBHOOK_SECRET: optionalNonEmpty,
  REFUND_WORKER_INTERVAL_MS: z.coerce.number().int().min(250).max(600_000).default(5000),
  EXPIRY_SWEEPER_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(30),
  RECONCILIATION_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  RECONCILIATION_WINDOW_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  RECONCILIATION_POLL_INTERVAL_MS: z.coerce.number().int().min(250).max(600_000).default(5000),
  SMTP_HOST: optionalNonEmpty,
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_SECURE: z.enum(['true', 'false', '1', '0']).default('false'),
  SMTP_USER: optionalNonEmpty,
  SMTP_PASS: optionalNonEmpty,
  EMAIL_FROM: optionalNonEmpty,
  OUTBOX_DISPATCH_INTERVAL_MS: z.coerce.number().int().min(250).max(600_000).default(15_000),
  OUTBOX_ENQUEUED_STALE_SECONDS: z.coerce.number().int().min(10).max(86_400).default(120),
  OUTBOX_CLAIM_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(86_400).default(300),
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  OUTBOX_RETRY_BACKOFF_MS: z.coerce.number().int().min(100).max(600_000).default(5000),
  OUTBOX_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(5),
});

function parseOrigin(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL, for example http://localhost:5173`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must use http or https`);
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new Error(`${name} must be an origin without a path, e.g. http://localhost:5173`);
  }
  return url.origin;
}

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${details}`);
}
const env = parsed.data;

const rawOrigin = env.APP_ORIGIN && env.APP_ORIGIN.length > 0 ? env.APP_ORIGIN : undefined;
if (env.NODE_ENV === 'production' && !rawOrigin) {
  throw new Error('Invalid environment configuration:\n  - APP_ORIGIN: APP_ORIGIN is required in production');
}

const configErrors: string[] = [];
if (env.NODE_ENV === 'production' && env.PAYMENT_GATEWAY === 'fake') {
  configErrors.push('  - PAYMENT_GATEWAY: the fake gateway is not allowed in production');
}
if (env.NODE_ENV === 'production' && env.PAYMENT_GATEWAY === 'razorpay') {
  if (!env.RAZORPAY_KEY_ID) configErrors.push('  - RAZORPAY_KEY_ID: required in production');
  if (!env.RAZORPAY_KEY_SECRET) configErrors.push('  - RAZORPAY_KEY_SECRET: required in production');
  if (!env.RAZORPAY_WEBHOOK_SECRET) configErrors.push('  - RAZORPAY_WEBHOOK_SECRET: required in production');
}
// PAYMENT_GATEWAY=demo is allowed in production without Razorpay keys: it is a
// clearly labelled simulated gateway that never contacts a payment provider.
if (env.NODE_ENV === 'production' && !env.SMTP_HOST) {
  configErrors.push('  - SMTP_HOST: required in production');
}
if (env.NODE_ENV === 'production' && !env.EMAIL_FROM) {
  configErrors.push('  - EMAIL_FROM: required in production');
}
if ((env.SMTP_USER === undefined) !== (env.SMTP_PASS === undefined)) {
  configErrors.push('  - SMTP_USER / SMTP_PASS: provide both together or neither');
}
const rawEmailFrom = env.EMAIL_FROM ?? 'bookings@turf.local';
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(rawEmailFrom)) {
  configErrors.push('  - EMAIL_FROM: enter a valid email address');
}
if (configErrors.length > 0) {
  throw new Error(`Invalid environment configuration:\n${configErrors.join('\n')}`);
}

export const config = {
  nodeEnv: env.NODE_ENV,
  isProduction: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  port: env.PORT,
  appOrigin: parseOrigin(rawOrigin ?? 'http://localhost:5173', 'APP_ORIGIN'),
  logLevel: env.LOG_LEVEL,
  metricsToken: env.METRICS_TOKEN,
  trustProxy: env.TRUST_PROXY === 'true' || env.TRUST_PROXY === '1',
  databaseUrl: env.DATABASE_URL,
  redisUrl: env.REDIS_URL,
  sessionTtlHours: env.SESSION_TTL_HOURS,
  holdTtlSeconds: env.HOLD_TTL_SECONDS,
  waitlistOfferTtlMinutes: env.WAITLIST_OFFER_TTL_MINUTES,
  paymentGateway: env.PAYMENT_GATEWAY,
  razorpayKeyId: env.RAZORPAY_KEY_ID,
  razorpayKeySecret: env.RAZORPAY_KEY_SECRET,
  razorpayWebhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
  refundWorkerIntervalMs: env.REFUND_WORKER_INTERVAL_MS,
  expirySweeperIntervalSeconds: env.EXPIRY_SWEEPER_INTERVAL_SECONDS,
  reconciliationIntervalMinutes: env.RECONCILIATION_INTERVAL_MINUTES,
  reconciliationWindowHours: env.RECONCILIATION_WINDOW_HOURS,
  reconciliationPollIntervalMs: env.RECONCILIATION_POLL_INTERVAL_MS,
  smtpHost: env.SMTP_HOST ?? 'localhost',
  smtpPort: env.SMTP_PORT,
  smtpSecure: env.SMTP_SECURE === 'true' || env.SMTP_SECURE === '1',
  smtpUser: env.SMTP_USER,
  smtpPass: env.SMTP_PASS,
  emailFrom: rawEmailFrom,
  outboxDispatchIntervalMs: env.OUTBOX_DISPATCH_INTERVAL_MS,
  outboxEnqueuedStaleSeconds: env.OUTBOX_ENQUEUED_STALE_SECONDS,
  outboxClaimTimeoutSeconds: env.OUTBOX_CLAIM_TIMEOUT_SECONDS,
  outboxMaxAttempts: env.OUTBOX_MAX_ATTEMPTS,
  outboxRetryBackoffMs: env.OUTBOX_RETRY_BACKOFF_MS,
  outboxWorkerConcurrency: env.OUTBOX_WORKER_CONCURRENCY,
} as const;

export type Config = typeof config;
