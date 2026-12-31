import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { Client } from 'pg';
import { decryptBackupFile, parseEncryptionKey, sha256File } from '../backup/format';

/**
 * Restore drill (Stage 8): decrypts the latest (or `--backup <file>`) encrypted
 * Postgres backup, restores it into a fresh scratch database on the target
 * server, verifies schema migrations, critical constraints/triggers and row
 * counts, then drops the scratch database. Prints a JSON report with measured
 * backup age (RPO) and restore duration (RTO) for the local drill.
 *
 * Required env:
 *   DATABASE_URL (or RESTORE_DATABASE_URL)  target server URL used to create the scratch DB
 *   RESTORE_ADMIN_DATABASE_URL (optional)   admin connection URL if DATABASE_URL cannot CREATE DATABASE
 *   BACKUP_ENCRYPTION_KEY
 * Optional env:
 *   BACKUP_DIR            default ./backups
 *   PG_RESTORE_BIN        default pg_restore
 */

function loadRepoEnv(): void {
  const candidates = [
    path.resolve(__dirname, '../../../.env'),
    path.resolve(process.cwd(), '../.env'),
    path.resolve(process.cwd(), '.env'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      dotenv.config({ path: candidate, quiet: true });
      break;
    }
  }
}

interface DrillOptions {
  backupFile?: string;
  backupDir?: string;
}

function parseArgs(argv: string[]): DrillOptions {
  const options: DrillOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--backup') {
      const value = argv[index + 1];
      if (!value) throw new Error('--backup requires a file path.');
      options.backupFile = value;
      index += 1;
    } else if (arg === '--backup-dir') {
      const value = argv[index + 1];
      if (!value) throw new Error('--backup-dir requires a directory path.');
      options.backupDir = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

interface PgTarget {
  connectionString: string;
  adminConnectionString: string;
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  sslmode?: string;
}

function parsePgUrl(rawUrl: string, label: string): PgTarget {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`${label} must be a valid PostgreSQL URL.`);
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${label} must use the postgres:// scheme.`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database) throw new Error(`Database name is missing from ${label}.`);
  const admin = new URL(url.toString());
  admin.pathname = '/postgres';
  return {
    connectionString: url.toString(),
    adminConnectionString: admin.toString(),
    host: url.hostname,
    port: url.port || '5432',
    database,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    sslmode: url.searchParams.get('sslmode') ?? undefined,
  };
}

function pgEnv(target: PgTarget, database: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: target.host,
    PGPORT: target.port,
    PGDATABASE: database,
    PGUSER: target.user,
    PGPASSWORD: target.password,
  };
  if (target.sslmode) env.PGSSLMODE = target.sslmode;
  return env;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function scratchDatabaseName(base: string, stamp: string): string {
  const safeBase = base.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 36);
  return `${safeBase}_restore_drill_${stamp}`;
}

async function pickBackupFile(options: DrillOptions): Promise<string> {
  if (options.backupFile) return path.resolve(options.backupFile);
  const dir = path.resolve(options.backupDir ?? process.env.BACKUP_DIR ?? path.join(process.cwd(), 'backups'));
  const entries = await fsp.readdir(dir).catch(() => []);
  const candidates = await Promise.all(
    entries
      .filter((entry) => entry.endsWith('.dump.enc'))
      .map(async (entry) => {
        const fullPath = path.join(dir, entry);
        const info = await fsp.stat(fullPath);
        return { fullPath, mtimeMs: info.mtimeMs };
      }),
  );
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!candidates[0]) {
    throw new Error(`No encrypted backups (*.dump.enc) found in ${dir}.`);
  }
  return candidates[0].fullPath;
}

interface Manifest {
  formatVersion?: number;
  createdAt?: string;
  database?: string;
  bytes?: number;
  sha256?: string;
  migrations?: string[];
}

async function readManifest(backupFile: string): Promise<Manifest | null> {
  const manifestPath = backupFile.replace(/\.dump\.enc$/, '.manifest.json');
  try {
    return JSON.parse(await fsp.readFile(manifestPath, 'utf8')) as Manifest;
  } catch {
    return null;
  }
}

function runPgRestore(
  binary: string,
  target: PgTarget,
  scratchDb: string,
  dumpPath: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      binary,
      ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', scratchDb, dumpPath],
      { env: pgEnv(target, scratchDb), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error(`pg_restore exited with code ${code}: ${stderr.trim() || 'no error output'}`));
        return;
      }
      resolve(code);
    });
  });
}

async function verifyRestoredDatabase(
  target: PgTarget,
  scratchDb: string,
  manifest: Manifest | null,
): Promise<{
  migrations: string[];
  tables: Record<string, number>;
  constraints: Record<string, boolean>;
}> {
  const url = new URL(target.connectionString);
  url.pathname = `/${encodeURIComponent(scratchDb)}`;
  const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const migrationRows = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations ORDER BY filename',
    );
    const migrations = migrationRows.rows.map((row) => row.filename);
    if (migrations.length === 0) throw new Error('Restored database has no applied migrations.');
    if (manifest?.migrations && manifest.migrations.length > 0) {
      if (JSON.stringify(migrations) !== JSON.stringify(manifest.migrations)) {
        throw new Error(
          `Restored migrations differ from manifest (restored ${migrations.length}, manifest ${manifest.migrations.length}).`,
        );
      }
    }

    const tables: Record<string, number> = {};
    for (const table of [
      'users',
      'turfs',
      'reservations',
      'payments',
      'refunds',
      'waitlist_entries',
      'outbox_messages',
      'webhook_events',
      'reconciliation_issues',
      'audit_logs',
    ]) {
      const count = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM ${table}`);
      tables[table] = Number(count.rows[0]?.count ?? 0);
    }

    const constraint = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_constraint
        WHERE conname = 'reservations_no_overlap' AND conrelid = 'reservations'::regclass`,
    );
    const trigger = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_trigger
        WHERE tgname = 'audit_logs_no_update_delete' AND tgrelid = 'audit_logs'::regclass`,
    );
    const constraints = {
      reservationsNoOverlapExclusion: Number(constraint.rows[0]?.count ?? 0) === 1,
      auditLogsAppendOnlyTrigger: Number(trigger.rows[0]?.count ?? 0) === 1,
    };
    if (!constraints.reservationsNoOverlapExclusion || !constraints.auditLogsAppendOnlyTrigger) {
      throw new Error(`Restored critical schema objects missing: ${JSON.stringify(constraints)}`);
    }
    return { migrations, tables, constraints };
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  loadRepoEnv();
  const options = parseArgs(process.argv.slice(2));
  const targetUrl = process.env.RESTORE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!targetUrl) throw new Error('RESTORE_DATABASE_URL or DATABASE_URL is required.');
  const target = parsePgUrl(targetUrl, 'RESTORE_DATABASE_URL/DATABASE_URL');
  const adminUrl = process.env.RESTORE_ADMIN_DATABASE_URL ?? target.adminConnectionString;
  const key = parseEncryptionKey(process.env.BACKUP_ENCRYPTION_KEY);
  const pgRestoreBin = process.env.PG_RESTORE_BIN ?? 'pg_restore';

  const backupFile = await pickBackupFile(options);
  const info = await fsp.stat(backupFile).catch(() => null);
  if (!info) throw new Error(`Backup file not found: ${backupFile}`);
  const manifest = await readManifest(backupFile);
  if (manifest?.sha256) {
    const actual = await sha256File(backupFile);
    if (actual !== manifest.sha256) {
      throw new Error('Encrypted backup SHA-256 does not match its manifest.');
    }
  }

  const version = spawnSync(pgRestoreBin, ['--version'], { encoding: 'utf8' });
  if (version.error) {
    throw new Error(`Could not run ${pgRestoreBin}: ${version.error.message}`);
  }

  const startedMs = performance.now();
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const scratchDb = scratchDatabaseName(target.database, stamp);
  const tempDump = path.join(os.tmpdir(), `${scratchDb}-${process.pid}.dump`);
  const admin = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 5000 });
  const timings = {
    decryptMs: 0,
    createDatabaseMs: 0,
    restoreMs: 0,
    verifyMs: 0,
    dropDatabaseMs: 0,
    totalMs: 0,
  };
  let created = false;
  let dropped = false;
  let verification: Awaited<ReturnType<typeof verifyRestoredDatabase>> | null = null;

  try {
    const decryptStarted = performance.now();
    await decryptBackupFile(backupFile, tempDump, key);
    timings.decryptMs = Math.round(performance.now() - decryptStarted);

    await admin.connect();
    const createStarted = performance.now();
    await admin.query(`CREATE DATABASE ${quoteIdent(scratchDb)}`);
    created = true;
    timings.createDatabaseMs = Math.round(performance.now() - createStarted);

    const restoreStarted = performance.now();
    await runPgRestore(pgRestoreBin, target, scratchDb, tempDump);
    timings.restoreMs = Math.round(performance.now() - restoreStarted);

    const verifyStarted = performance.now();
    verification = await verifyRestoredDatabase(target, scratchDb, manifest);
    timings.verifyMs = Math.round(performance.now() - verifyStarted);
  } finally {
    await fsp.rm(tempDump, { force: true }).catch(() => undefined);
    if (created) {
      const dropStarted = performance.now();
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(scratchDb)} WITH (FORCE)`);
        dropped = true;
      } catch (error) {
        process.stderr.write(
          `warning: could not drop scratch database ${scratchDb}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
      timings.dropDatabaseMs = Math.round(performance.now() - dropStarted);
    }
    await admin.end().catch(() => undefined);
  }

  timings.totalMs = Math.round(performance.now() - startedMs);
  const createdAt = manifest?.createdAt ? new Date(manifest.createdAt) : info.mtime;
  const backupAgeSeconds = Math.max(0, Math.round((Date.now() - createdAt.getTime()) / 1000));
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        backupFile,
        backupBytes: info.size,
        backupCreatedAt: createdAt.toISOString(),
        backupAgeSeconds,
        manifestVerified: Boolean(manifest?.sha256),
        pgRestoreVersion: (version.stdout ?? '').trim(),
        scratchDatabaseDropped: dropped,
        timings,
        migrations: verification?.migrations ?? [],
        tables: verification?.tables ?? {},
        constraints: verification?.constraints ?? {},
      },
      null,
      2,
    )}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`restore drill failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
