import path from 'node:path';
import dotenv from 'dotenv';
import { Client, Pool } from 'pg';
import { runMigrations } from '../src/db/migrate';

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Vitest globalSetup: makes sure the dedicated test database exists and is
 * migrated. It refuses any database name that does not end in `_test` so a
 * misconfigured TEST_DATABASE_URL can never point at the dev database.
 */
export default async function globalSetup(): Promise<void> {
  dotenv.config({ path: path.resolve(process.cwd(), '../.env'), quiet: true });

  const testUrl = process.env.TEST_DATABASE_URL;
  if (!testUrl) {
    throw new Error('TEST_DATABASE_URL is required for tests (copy .env.example to .env and fill it in).');
  }

  const parsed = new URL(testUrl);
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_]+$/.test(dbName) || !dbName.endsWith('_test')) {
    throw new Error('TEST_DATABASE_URL must use a simple database name ending in _test (for example turf_booking_test).');
  }

  const probe = new Client({ connectionString: testUrl });
  let exists = false;
  try {
    await probe.connect();
    exists = true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== '3D000') throw error;
  } finally {
    if (exists) await probe.end();
  }

  if (!exists) {
    const adminUrl = new URL(testUrl);
    adminUrl.pathname = '/postgres';
    const admin = new Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${quoteIdent(dbName)}`);
    } catch (error) {
      // Another process may have created it between the probe and here.
      if ((error as { code?: string }).code !== '42P04') throw error;
    } finally {
      await admin.end();
    }
  }

  const pool = new Pool({ connectionString: testUrl });
  pool.on('error', () => undefined);
  try {
    await runMigrations(pool);
  } finally {
    await pool.end();
  }
}
