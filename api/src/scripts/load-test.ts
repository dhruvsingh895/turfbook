import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { Client, Pool, type PoolClient } from 'pg';
import { runMigrations } from '../db/migrate';
import { addDays, hhmmToMinutes, localMinuteToInstant, todayInZone } from '../services/time';

/**
 * Reproducible local load test for the Stage 7 before/after comparison.
 *
 * It uses a dedicated `*_load_test` database and a non-zero Redis DB derived
 * from TEST_REDIS_URL, seeds a deterministic representative data set, starts
 * the compiled API (`dist/server.js`) on LOAD_PORT (default 3200), and runs
 * fixed request counts at fixed concurrency:
 *   GET /api/v1/turfs?limit=12&page=1       1500 req, 50 concurrent
 *   GET /api/v1/turfs/:id                   1500 req, 50 concurrent
 *   GET /api/v1/turfs/:id/availability      1000 req, 50 concurrent
 *   POST /api/v1/bookings                    400 req, 20 concurrent
 * Each scenario uses distinct simulated client IPs through the trusted proxy
 * setting so the documented per-IP rate limit is not the thing being measured.
 * All requests must return their expected status (200 or 201); anything else
 * is reported and makes the process exit non-zero.
 *
 * Run from api/ after `npm run build`:
 *   npm run load:test
 * Optional env overrides: LOAD_DATABASE_URL, LOAD_REDIS_URL, LOAD_PORT.
 */
dotenv.config({ path: path.resolve(process.cwd(), '../.env'), quiet: true });

const IST = 'Asia/Kolkata';
const LOAD_PORT = Number(process.env.LOAD_PORT ?? 3200);
const SCENARIO_CONFIG = {
  list: { total: 1500, concurrency: 50 },
  detail: { total: 1500, concurrency: 50 },
  availability: { total: 1000, concurrency: 50 },
  holds: { total: 400, concurrency: 20 },
} as const;

const DATASET = {
  activeTurfs: 60,
  inactiveTurfs: 4,
  loadPlayers: 400,
  confirmedClaims: 900, // 60 turfs * 5 days * 3 slots
  holdSlots: 400,
};

function fail(message: string): never {
  throw new Error(message);
}

function databaseUrlForLoad(): string {
  const configured = process.env.LOAD_DATABASE_URL;
  if (configured) return configured;
  const testUrl = process.env.TEST_DATABASE_URL;
  if (!testUrl) fail('TEST_DATABASE_URL is required (or set LOAD_DATABASE_URL).');
  const url = new URL(testUrl);
  const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_]+$/.test(name)) fail('TEST_DATABASE_URL database name must be simple.');
  const base = name.endsWith('_test') ? name.slice(0, -'_test'.length) : name;
  url.pathname = `/${base}_load_test`;
  return url.toString();
}

function redisUrlForLoad(): string {
  if (process.env.LOAD_REDIS_URL) {
    const url = new URL(process.env.LOAD_REDIS_URL);
    const db = Number(url.pathname.replace(/^\//, '') || '0');
    if (!Number.isInteger(db) || db <= 0) {
      fail('LOAD_REDIS_URL must select a non-zero Redis database so dev DB 0 is never flushed.');
    }
    return url.toString();
  }
  const raw = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';
  const url = new URL(raw);
  url.pathname = '/3';
  return url.toString();
}

function parseDatabaseName(urlText: string): string {
  const url = new URL(urlText);
  const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_]+$/.test(name) || !name.endsWith('_load_test')) {
    fail('The load-test database name must be simple and end with _load_test.');
  }
  return name;
}

async function ensureDatabase(urlText: string, dbName: string): Promise<void> {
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
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } catch (error) {
    if ((error as { code?: string }).code !== '42P04') throw error;
  } finally {
    await admin.end();
  }
}

function uuid(group: string, n: number): string {
  return `${group}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

async function insertRows(
  client: PoolClient,
  table: string,
  columns: string[],
  rows: unknown[][],
  chunkSize = 250,
): Promise<void> {
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const values: unknown[] = [];
    const tuples = chunk.map((row) => {
      const placeholders = row.map((value) => {
        values.push(value);
        return `$${values.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    await client.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')}`, values);
  }
}

interface HoldSlot {
  turfId: string;
  startAt: string;
}

interface LoadSeed {
  turfIds: string[];
  holdSlots: HoldSlot[];
  tokens: string[];
  today: string;
}

async function seedLoadData(pool: Pool): Promise<LoadSeed> {
  const today = todayInZone(IST);
  const ownerId = uuid('00000001', 1);
  const turfIds = Array.from({ length: DATASET.activeTurfs }, (_, index) => uuid('11111111', index + 1));
  const inactiveTurfIds = Array.from({ length: DATASET.inactiveTurfs }, (_, index) =>
    uuid('11111111', DATASET.activeTurfs + index + 1),
  );
  const playerIds = Array.from({ length: DATASET.loadPlayers }, (_, index) => uuid('22222222', index + 1));
  const tokens = Array.from({ length: DATASET.loadPlayers }, (_, index) => `load-session-token-${index + 1}`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await insertRows(
      client,
      'users',
      ['id', 'email', 'password_hash', 'full_name', 'role', 'is_active'],
      [
        [ownerId, 'load-owner@example.test', 'load-test-not-a-login-hash', 'Load Test Owner', 'OWNER', true],
        ...playerIds.map((id, index) => [
          id,
          `load-player-${String(index + 1).padStart(3, '0')}@example.test`,
          'load-test-not-a-login-hash',
          `Load Player ${index + 1}`,
          'PLAYER',
          true,
        ]),
      ],
    );

    const cities = ['Pune', 'Mumbai', 'Bengaluru', 'Delhi'];
    const sportSets = [
      ['football', 'cricket'],
      ['badminton'],
      ['football'],
      ['cricket', 'badminton'],
    ];
    const turfRows: unknown[][] = [];
    for (let index = 0; index < DATASET.activeTurfs + DATASET.inactiveTurfs; index += 1) {
      const active = index < DATASET.activeTurfs;
      const number = String(index + 1).padStart(3, '0');
      const city = cities[index % cities.length]!;
      turfRows.push([
        active ? turfIds[index]! : inactiveTurfIds[index - DATASET.activeTurfs]!,
        ownerId,
        `Load ${city} Turf ${number}`,
        `Seeded load-test turf ${number}`,
        `${number} Load Test Road`,
        city,
        sportSets[index % sportSets.length]!,
        IST,
        60,
        'INR',
        100000,
        24,
        active ? 'ACTIVE' : 'INACTIVE',
      ]);
    }
    await insertRows(
      client,
      'turfs',
      [
        'id',
        'owner_id',
        'name',
        'description',
        'address',
        'city',
        'sports',
        'timezone',
        'slot_minutes',
        'currency',
        'base_price_minor',
        'cancellation_cutoff_hours',
        'status',
      ],
      turfRows,
    );

    const allTurfIds = [...turfIds, ...inactiveTurfIds];
    const hourRows: unknown[][] = [];
    const peakRows: unknown[][] = [];
    const windows = [
      [360, 720],
      [1080, 1380],
    ];
    for (const turfId of allTurfIds) {
      for (let weekday = 0; weekday <= 6; weekday += 1) {
        for (const [opens, closes] of windows) {
          hourRows.push([turfId, weekday, opens, closes]);
        }
        peakRows.push([uuid('66666666', peakRows.length + 1), turfId, weekday, 1080, 1320, 150000]);
      }
    }
    await insertRows(
      client,
      'turf_opening_hours',
      ['turf_id', 'weekday', 'opens_at_minute', 'closes_at_minute'],
      hourRows,
    );
    await insertRows(
      client,
      'turf_peak_prices',
      ['id', 'turf_id', 'weekday', 'starts_at_minute', 'ends_at_minute', 'price_minor'],
      peakRows,
    );

    await insertRows(
      client,
      'sessions',
      ['id', 'user_id', 'token_hash', 'expires_at', 'last_seen_at', 'user_agent'],
      tokens.map((token, index) => [
        uuid('33333333', index + 1),
        playerIds[index]!,
        createHash('sha256').update(token, 'utf8').digest(),
        new Date(Date.now() + 2 * 60 * 60 * 1000),
        new Date(),
        'stage7-load-harness',
      ]),
    );

    const claimRows: unknown[][] = [];
    const claimedKeys = new Set<string>();
    const claimTimes = ['10:00', '19:00', '21:00'];
    let reservationSequence = 0;
    for (const turfId of turfIds) {
      for (let dayAhead = 2; dayAhead <= 6; dayAhead += 1) {
        const localDate = addDays(today, dayAhead);
        for (const time of claimTimes) {
          const startMinute = hhmmToMinutes(time);
          const startAt = localMinuteToInstant(localDate, startMinute, IST);
          const endAt = localMinuteToInstant(localDate, startMinute + 60, IST);
          const peak = startMinute >= 1080 && startMinute < 1320;
          reservationSequence += 1;
          claimedKeys.add(`${turfId}|${startAt.toISOString()}`);
          claimRows.push([
            uuid('44444444', reservationSequence),
            turfId,
            'BOOKING',
            'CONFIRMED',
            playerIds[reservationSequence % playerIds.length]!,
            ownerId,
            startAt,
            endAt,
            'INR',
            peak ? 150000 : 100000,
            JSON.stringify([{ peak, priceMinor: peak ? 150000 : 100000 }]),
          ]);
        }
      }
    }
    await insertRows(
      client,
      'reservations',
      [
        'id',
        'turf_id',
        'kind',
        'status',
        'player_id',
        'created_by_user_id',
        'start_at',
        'end_at',
        'currency',
        'amount_minor',
        'price_breakdown',
      ],
      claimRows,
    );

    // Candidate future slots for holds: opening windows 06:00-12:00 and 18:00-23:00.
    const candidateSlots: HoldSlot[] = [];
    const slotStartMinutes: number[] = [];
    for (let minute = 360; minute + 60 <= 720; minute += 60) slotStartMinutes.push(minute);
    for (let minute = 1080; minute + 60 <= 1380; minute += 60) slotStartMinutes.push(minute);
    for (const turfId of turfIds) {
      for (let dayAhead = 2; dayAhead <= 8; dayAhead += 1) {
        const localDate = addDays(today, dayAhead);
        for (const startMinute of slotStartMinutes) {
          const startAt = localMinuteToInstant(localDate, startMinute, IST);
          const key = `${turfId}|${startAt.toISOString()}`;
          if (claimedKeys.has(key)) continue;
          candidateSlots.push({ turfId, startAt: startAt.toISOString() });
        }
      }
    }
    const stride = Math.max(1, Math.floor(candidateSlots.length / DATASET.holdSlots));
    const holdSlots: HoldSlot[] = [];
    for (let index = 0; index < DATASET.holdSlots; index += 1) {
      const candidate = candidateSlots[index * stride];
      if (!candidate) fail('Not enough candidate slots for the hold load scenario.');
      holdSlots.push(candidate);
    }

    await client.query('COMMIT');
    return { turfIds, holdSlots, tokens, today };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

interface HttpResult {
  status: number;
  body: string;
}

function httpRequest(options: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  headers: Record<string, string>;
  body?: string;
  agent: http.Agent;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
        agent: options.agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

interface ScenarioResult {
  scenario: string;
  concurrency: number;
  totalRequests: number;
  expectedStatus: number;
  statusCounts: Record<string, number>;
  unexpectedSamples: Array<{ index: number; status: number; body: string }>;
  errorCount: number;
  latencyMs: { mean: number; p50: number; p95: number; p99: number; max: number };
  throughputRps: number;
  elapsedMs: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.min(sorted.length - 1, index)]!;
}

async function runScenario(params: {
  name: string;
  expectedStatus: number;
  concurrency: number;
  totalRequests: number;
  makeRequest: (index: number, workerIndex: number) => {
    method: 'GET' | 'POST';
    path: string;
    headers: Record<string, string>;
    body?: string;
  };
  port: number;
  record: boolean;
}): Promise<ScenarioResult> {
  const { concurrency, totalRequests, port, record } = params;
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency, maxFreeSockets: concurrency });
  const latencies = new Array<number>(totalRequests);
  const statusCounts: Record<string, number> = {};
  const unexpectedSamples: Array<{ index: number; status: number; body: string }> = [];
  let errorCount = 0;
  let nextIndex = 0;
  const started = performance.now();

  async function worker(workerIndex: number): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= totalRequests) return;
      const spec = params.makeRequest(index, workerIndex);
      const startedAt = performance.now();
      let status = 0;
      let body = '';
      try {
        const response = await httpRequest({ ...spec, port, agent });
        status = response.status;
        body = response.body;
      } catch (error) {
        errorCount += 1;
        body = error instanceof Error ? error.message : String(error);
      }
      const elapsed = performance.now() - startedAt;
      if (record) {
        latencies[index] = elapsed;
        const key = status === 0 ? 'NETWORK_ERROR' : String(status);
        statusCounts[key] = (statusCounts[key] ?? 0) + 1;
        if (status !== params.expectedStatus && unexpectedSamples.length < 5) {
          unexpectedSamples.push({ index, status, body: body.slice(0, 300) });
        }
      } else if (status !== params.expectedStatus && unexpectedSamples.length < 5) {
        unexpectedSamples.push({ index, status, body: body.slice(0, 300) });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, (_, workerIndex) => worker(workerIndex)));
  const elapsedMs = performance.now() - started;
  agent.destroy();

  const sorted = latencies.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  const mean = sorted.length > 0 ? sorted.reduce((sum, value) => sum + value, 0) / sorted.length : 0;
  return {
    scenario: params.name,
    concurrency,
    totalRequests,
    expectedStatus: params.expectedStatus,
    statusCounts,
    unexpectedSamples,
    errorCount,
    latencyMs: {
      mean,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      max: sorted.length > 0 ? sorted[sorted.length - 1]! : 0,
    },
    throughputRps: elapsedMs > 0 ? (totalRequests / elapsedMs) * 1000 : 0,
    elapsedMs,
  };
}

async function waitForReady(port: number, child: ChildProcess, stderr: () => string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      fail(`API server exited during startup with code ${child.exitCode}: ${stderr()}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/ready`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  fail(`API server did not become ready on port ${port}: ${stderr()}`);
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function main(): Promise<void> {
  const loadDbUrl = databaseUrlForLoad();
  const loadDbName = parseDatabaseName(loadDbUrl);
  const loadRedisUrl = redisUrlForLoad();
  const apiEntry = path.resolve(process.cwd(), 'dist/server.js');
  if (!fs.existsSync(apiEntry)) {
    fail(`Compiled API not found at ${apiEntry}. Run "npm run build" first.`);
  }

  await ensureDatabase(loadDbUrl, loadDbName);
  const pool = new Pool({ connectionString: loadDbUrl, max: 5 });
  let server: ChildProcess | null = null;
  try {
    await runMigrations(pool);
    await pool.query(
      `TRUNCATE TABLE audit_logs, outbox_messages, webhook_events, reconciliation_issues, reconciliation_runs,
         idempotency_keys, refunds, payments, waitlist_entries, reservations,
         turf_peak_prices, turf_opening_hours, turfs, owner_applications, sessions, users RESTART IDENTITY CASCADE`,
    );
    const seed = await seedLoadData(pool);

    const postgresVersion = String((await pool.query<{ version: string }>('SELECT version() AS version')).rows[0]?.version ?? 'unknown');
    const cpus = os.cpus();
    console.log('Stage 7 load test');
    console.log(`  Environment: ${os.platform()} ${os.release()} ${os.arch()}, ${cpus.length} logical CPU(s), ${cpus[0]?.model ?? 'unknown CPU'}`);
    console.log(`  Memory: ${(os.totalmem() / 1024 ** 3).toFixed(1)} GiB; Node ${process.version}`);
    console.log(`  PostgreSQL: ${postgresVersion.split(',')[0]}`);
    console.log(`  Database: ${loadDbName}; Redis: DB ${new URL(loadRedisUrl).pathname.replace(/^\//, '')}; API port ${LOAD_PORT}`);
    console.log(
      `  Dataset: ${DATASET.activeTurfs} active + ${DATASET.inactiveTurfs} inactive turfs, ${DATASET.loadPlayers} players/sessions, ${DATASET.confirmedClaims} confirmed claims, ${seed.holdSlots.length} hold slots`,
    );
    console.log(
      `  Fixed scenarios: list ${SCENARIO_CONFIG.list.total}/${SCENARIO_CONFIG.list.concurrency}c, detail ${SCENARIO_CONFIG.detail.total}/${SCENARIO_CONFIG.detail.concurrency}c, availability ${SCENARIO_CONFIG.availability.total}/${SCENARIO_CONFIG.availability.concurrency}c, holds ${SCENARIO_CONFIG.holds.total}/${SCENARIO_CONFIG.holds.concurrency}c`,
    );

    const apiEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(LOAD_PORT),
      HOST: '127.0.0.1',
      APP_ORIGIN: 'http://localhost:5173',
      LOG_LEVEL: 'silent',
      TRUST_PROXY: 'true',
      DATABASE_URL: loadDbUrl,
      REDIS_URL: loadRedisUrl,
      PAYMENT_GATEWAY: 'fake',
      RAZORPAY_KEY_ID: 'rzp_test_load_key',
      RAZORPAY_KEY_SECRET: 'load_test_secret',
      RAZORPAY_WEBHOOK_SECRET: 'load_test_webhook_secret',
      SMTP_HOST: 'localhost',
      SMTP_PORT: String(process.env.SMTP_PORT ?? 1025),
      EMAIL_FROM: 'bookings@turf.local',
      HOLD_TTL_SECONDS: '600',
      REFUND_WORKER_INTERVAL_MS: '600000',
      EXPIRY_SWEEPER_INTERVAL_SECONDS: '3600',
      OUTBOX_DISPATCH_INTERVAL_MS: '600000',
      RECONCILIATION_INTERVAL_MINUTES: '1440',
      RECONCILIATION_POLL_INTERVAL_MS: '600000',
    };

    let stderrText = '';
    server = spawn(process.execPath, [apiEntry], {
      cwd: process.cwd(),
      env: apiEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    server.stderr?.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
      if (stderrText.length > 8000) stderrText = stderrText.slice(-8000);
    });
    await waitForReady(LOAD_PORT, server, () => stderrText);

    const availabilityFrom = addDays(seed.today, 1);
    const availabilityTo = addDays(seed.today, 7);
    const results: ScenarioResult[] = [];
    const ipBase = (scenarioNumber: number, workerIndex: number) => `10.${scenarioNumber}.${Math.floor(workerIndex / 250)}.${(workerIndex % 250) + 1}`;

    const scenarios = [
      {
        name: 'GET /turfs?limit=12&page=1',
        expectedStatus: 200,
        ...SCENARIO_CONFIG.list,
        makeRequest: (index: number, workerIndex: number) => ({
          method: 'GET' as const,
          path: '/api/v1/turfs?limit=12&page=1',
          headers: { Accept: 'application/json', 'X-Forwarded-For': ipBase(1, workerIndex) },
        }),
      },
      {
        name: 'GET /turfs/:id',
        expectedStatus: 200,
        ...SCENARIO_CONFIG.detail,
        makeRequest: (index: number, workerIndex: number) => ({
          method: 'GET' as const,
          path: `/api/v1/turfs/${seed.turfIds[index % 10]!}`,
          headers: { Accept: 'application/json', 'X-Forwarded-For': ipBase(2, workerIndex) },
        }),
      },
      {
        name: 'GET /turfs/:id/availability (7 days)',
        expectedStatus: 200,
        ...SCENARIO_CONFIG.availability,
        makeRequest: (index: number, workerIndex: number) => ({
          method: 'GET' as const,
          path: `/api/v1/turfs/${seed.turfIds[index % 10]!}/availability?from=${availabilityFrom}&to=${availabilityTo}`,
          headers: { Accept: 'application/json', 'X-Forwarded-For': ipBase(3, workerIndex) },
        }),
      },
    ];

    for (const scenario of scenarios) {
      await runScenario({
        name: `${scenario.name} warmup`,
        expectedStatus: scenario.expectedStatus,
        concurrency: scenario.concurrency,
        totalRequests: 100,
        makeRequest: scenario.makeRequest,
        port: LOAD_PORT,
        record: false,
      });
      results.push(
        await runScenario({
          name: scenario.name,
          expectedStatus: scenario.expectedStatus,
          concurrency: scenario.concurrency,
          totalRequests: scenario.total,
          makeRequest: scenario.makeRequest,
          port: LOAD_PORT,
          record: true,
        }),
      );
    }

    results.push(
      await runScenario({
        name: 'POST /bookings (unique users + slots)',
        expectedStatus: 201,
        concurrency: SCENARIO_CONFIG.holds.concurrency,
        totalRequests: SCENARIO_CONFIG.holds.total,
        makeRequest: (index: number) => {
          const slot = seed.holdSlots[index]!;
          const token = seed.tokens[index]!;
          const body = JSON.stringify({ turfId: slot.turfId, startAt: slot.startAt });
          return {
            method: 'POST',
            path: '/api/v1/bookings',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(body)),
              Origin: 'http://localhost:5173',
              'Idempotency-Key': randomUUID(),
              Cookie: `turf_session=${token}`,
              'X-Forwarded-For': `10.30.${Math.floor(index / 250)}.${(index % 250) + 1}`,
            },
            body,
          };
        },
        port: LOAD_PORT,
        record: true,
      }),
    );

    const reservationCount = Number(
      (await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM reservations')).rows[0]?.count ?? 0,
    );
    const paymentCount = Number(
      (await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM payments')).rows[0]?.count ?? 0,
    );
    console.log(`  Post-write DB check: reservations=${reservationCount} (expected ${DATASET.confirmedClaims + DATASET.holdSlots}), payments=${paymentCount} (expected ${DATASET.holdSlots})`);

    console.log('');
    console.log('| Scenario | Reqs | Conc | RPS | p50 ms | p95 ms | p99 ms | max ms | Status counts |');
    console.log('|---|---:|---:|---:|---:|---:|---:|---:|---|');
    let unexpectedTotal = 0;
    for (const result of results) {
      unexpectedTotal += result.unexpectedSamples.length > 0 ? 1 : 0;
      const statusText = Object.entries(result.statusCounts)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([status, count]) => `${status}:${count}`)
        .join(', ');
      console.log(
        `| ${result.scenario} | ${result.totalRequests} | ${result.concurrency} | ${result.throughputRps.toFixed(1)} | ${result.latencyMs.p50.toFixed(1)} | ${result.latencyMs.p95.toFixed(1)} | ${result.latencyMs.p99.toFixed(1)} | ${result.latencyMs.max.toFixed(1)} | ${statusText} |`,
      );
    }
    console.log('');
    for (const result of results) {
      if (result.unexpectedSamples.length > 0) {
        console.log(`UNEXPECTED STATUSES in ${result.scenario}:`);
        for (const sample of result.unexpectedSamples) {
          console.log(`  #${sample.index} status=${sample.status} body=${sample.body}`);
        }
      }
    }
    if (unexpectedTotal > 0) {
      process.exitCode = 1;
      console.log('Some scenarios had unexpected statuses or network errors.');
    } else {
      console.log('All scenarios returned only their expected HTTP status.');
    }
    if (reservationCount !== DATASET.confirmedClaims + DATASET.holdSlots || paymentCount !== DATASET.holdSlots) {
      process.exitCode = 1;
      console.log('Database row counts did not match expectations.');
    }
  } finally {
    if (server) await stopServer(server);
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
