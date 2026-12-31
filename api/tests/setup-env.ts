import path from 'node:path';
import dotenv from 'dotenv';

// Runs (via vitest setupFiles) before any test imports the app or config.
dotenv.config({ path: path.resolve(process.cwd(), '../.env'), quiet: true });

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.APP_ORIGIN = 'http://localhost:5173';
process.env.TRUST_PROXY = 'false';

// Stage 4: tests always use the in-memory fake gateway and fixed test secrets
// so signatures and webhook payloads can be generated locally without real keys.
process.env.PAYMENT_GATEWAY = 'fake';
process.env.RAZORPAY_KEY_ID = 'rzp_test_fake_key';
process.env.RAZORPAY_KEY_SECRET = 'test_key_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error('TEST_DATABASE_URL is required for tests (copy .env.example to .env and fill it in).');
}
process.env.DATABASE_URL = testDatabaseUrl;
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';
process.env.SESSION_TTL_HOURS = '168';
