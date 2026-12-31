import path from 'node:path';
import dotenv from 'dotenv';

export const E2E_ROOT = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(E2E_ROOT, '..');
dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });

function parsePort(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535.`);
  }
  return value;
}

export const API_PORT = parsePort('E2E_API_PORT', 3100);
export const WEB_PORT = parsePort('E2E_WEB_PORT', 5273);
// The E2E API binds and is reached over loopback IPv4; the browser still uses
// http://localhost:<web port> so its Origin matches API APP_ORIGIN.
export const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;
export const WEB_ORIGIN = `http://localhost:${WEB_PORT}`;

export const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? '';
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? '';

export function requireAdminCredentials(): { email: string; password: string } {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must be set in the repo-root .env for E2E tests.');
  }
  return { email: ADMIN_EMAIL, password: ADMIN_PASSWORD };
}

function databaseName(urlText: string): string {
  return decodeURIComponent(new URL(urlText).pathname.replace(/^\//, ''));
}

/**
 * Derives the E2E database from TEST_DATABASE_URL by swapping the `_test`
 * suffix for `_e2e` (or accepts an explicit E2E_DATABASE_URL). The result must
 * end in `_e2e`; the E2E server refuses to boot otherwise.
 */
export function e2eDatabaseUrl(): string {
  const explicit = process.env.E2E_DATABASE_URL;
  if (explicit) {
    const name = databaseName(explicit);
    if (!/^[A-Za-z0-9_]+$/.test(name) || !name.endsWith('_e2e')) {
      throw new Error('E2E_DATABASE_URL must use a simple database name ending in _e2e.');
    }
    return explicit;
  }
  const testUrl = process.env.TEST_DATABASE_URL;
  if (!testUrl) {
    throw new Error('TEST_DATABASE_URL is required (or set E2E_DATABASE_URL) for browser E2E tests.');
  }
  const url = new URL(testUrl);
  const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_]+$/.test(name) || !name.endsWith('_test')) {
    throw new Error('TEST_DATABASE_URL must use a simple database name ending in _test.');
  }
  const base = name.slice(0, -'_test'.length);
  url.pathname = `/${base}_e2e`;
  return url.toString();
}

/** Derives Redis DB 2 from TEST_REDIS_URL (or accepts an explicit non-zero E2E_REDIS_URL). */
export function e2eRedisUrl(): string {
  const explicit = process.env.E2E_REDIS_URL;
  if (explicit) {
    const url = new URL(explicit);
    const db = Number(url.pathname.replace(/^\//, '') || '0');
    if (!Number.isInteger(db) || db <= 0) {
      throw new Error('E2E_REDIS_URL must select a non-zero Redis database so dev DB 0 is never flushed.');
    }
    return url.toString();
  }
  const raw = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';
  const url = new URL(raw);
  url.pathname = '/2';
  return url.toString();
}
