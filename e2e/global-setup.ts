import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import {
  API_ORIGIN,
  E2E_ROOT,
  REPO_ROOT,
  WEB_ORIGIN,
  e2eDatabaseUrl,
  e2eRedisUrl,
  requireAdminCredentials,
} from './support/env';

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureDatabase(urlText: string): Promise<void> {
  const url = new URL(urlText);
  const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_]+$/.test(name) || !name.endsWith('_e2e')) {
    throw new Error('E2E database name must be simple and end with _e2e.');
  }

  const probe = new Client({ connectionString: urlText });
  let exists = false;
  try {
    await probe.connect();
    exists = true;
  } catch (error) {
    if ((error as { code?: string }).code !== '3D000') throw error;
  } finally {
    if (exists) await probe.end();
  }
  if (exists) return;

  const adminUrl = new URL(urlText);
  adminUrl.pathname = '/postgres';
  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${quoteIdent(name)}`);
  } catch (error) {
    if ((error as { code?: string }).code !== '42P04') throw error;
  } finally {
    await admin.end();
  }
}

function runMigrations(databaseUrl: string, redisUrl: string): void {
  const tsxCli = path.join(REPO_ROOT, 'api', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    throw new Error(`API dependencies are missing (${tsxCli}). Run "npm install" in api/ first.`);
  }
  const result = spawnSync(process.execPath, [tsxCli, path.join(REPO_ROOT, 'api', 'src', 'scripts', 'migrate-cli.ts')], {
    cwd: path.join(REPO_ROOT, 'api'),
    env: { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl, NODE_ENV: 'test' },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`E2E migration failed:\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  }
}

function stopChild(child: ChildProcess | null): Promise<void> {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.pid === undefined) {
      resolve();
      return;
    }
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once('exit', finish);
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
    setTimeout(() => {
      if (settled) return;
      if (child.exitCode === null && process.platform !== 'win32') {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
      finish();
    }, 3000).unref();
  });
}

interface ManagedProcess {
  child: ChildProcess;
  logs: string[];
}

function spawnManaged(
  label: string,
  entry: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logs: string[],
): ManagedProcess {
  if (!fs.existsSync(entry)) {
    throw new Error(`${label} entry point not found: ${entry}`);
  }
  const child = spawn(process.execPath, [entry, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    logs.push(`[${label}] ${chunk.toString('utf8').trimEnd()}`);
    if (logs.length > 120) logs.shift();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    logs.push(`[${label}:err] ${chunk.toString('utf8').trimEnd()}`);
    if (logs.length > 120) logs.shift();
  });
  child.once('error', (error) => {
    logs.push(`[${label}:spawn-error] ${error.message}`);
  });
  return { child, logs };
}

async function waitForHttp(url: string, label: string, timeoutMs: number, logs: string[]): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(250);
  }
  throw new Error(`${label} did not become ready at ${url} (${lastError}).\nRecent process output:\n${logs.join('\n')}`);
}

/**
 * Playwright global setup: ensure the isolated `_e2e` database exists and is
 * migrated, start the E2E API + Vite dev server, reset state, and return the
 * teardown function Playwright invokes after all tests finish.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  requireAdminCredentials();
  const databaseUrl = e2eDatabaseUrl();
  const redisUrl = e2eRedisUrl();

  await ensureDatabase(databaseUrl);
  runMigrations(databaseUrl, redisUrl);

  const logs: string[] = [];
  const apiTsxCli = path.join(REPO_ROOT, 'api', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const viteCli = path.join(REPO_ROOT, 'web', 'node_modules', 'vite', 'bin', 'vite.js');
  const apiEntry = path.join(REPO_ROOT, 'api', 'src', 'scripts', 'e2e-server.ts');
  if (!fs.existsSync(apiTsxCli)) {
    throw new Error(`API tsx CLI not found at ${apiTsxCli}. Run "npm install" in api/ first.`);
  }
  if (!fs.existsSync(viteCli)) {
    throw new Error(`Vite CLI not found at ${viteCli}. Run "npm install" in web/ first.`);
  }

  const apiEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(new URL(API_ORIGIN).port),
    APP_ORIGIN: WEB_ORIGIN,
    DATABASE_URL: databaseUrl,
    REDIS_URL: redisUrl,
    PAYMENT_GATEWAY: 'fake',
    RAZORPAY_KEY_ID: 'rzp_test_e2e_key',
    RAZORPAY_KEY_SECRET: 'e2e_test_key_secret',
    RAZORPAY_WEBHOOK_SECRET: 'e2e_test_webhook_secret',
    LOG_LEVEL: 'error',
    TRUST_PROXY: 'false',
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_FULL_NAME: process.env.ADMIN_FULL_NAME ?? 'TurfBook Admin',
  };
  const webEnv: NodeJS.ProcessEnv = {
    ...process.env,
    VITE_DEV_PORT: String(new URL(WEB_ORIGIN).port),
    VITE_API_PROXY_TARGET: API_ORIGIN,
  };

  const api = spawnManaged('api', apiTsxCli, [apiEntry], path.join(REPO_ROOT, 'api'), apiEnv, logs);
  const web = spawnManaged('web', viteCli, [], path.join(REPO_ROOT, 'web'), webEnv, logs);

  const teardown = async (): Promise<void> => {
    await Promise.all([stopChild(web.child), stopChild(api.child)]);
  };

  try {
    await Promise.all([
      waitForHttp(`${API_ORIGIN}/health/ready`, 'E2E API', 45_000, logs),
      waitForHttp(`${WEB_ORIGIN}/`, 'Vite dev server', 45_000, logs),
    ]);
    const reset = await fetch(`${API_ORIGIN}/api/v1/__e2e__/reset`, { method: 'POST' });
    if (!reset.ok) {
      throw new Error(`E2E reset failed: HTTP ${reset.status} ${await reset.text()}`);
    }
  } catch (error) {
    await teardown();
    throw error;
  }

  return teardown;
}
