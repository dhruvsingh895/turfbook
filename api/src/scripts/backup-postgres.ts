import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { Client } from 'pg';
import { parseEncryptionKey, sha256File, writeEncryptedBackup } from '../backup/format';

/**
 * Daily encrypted PostgreSQL backup (Stage 8).
 *
 * Runs `pg_dump --format=custom` (streamed, never written unencrypted to disk),
 * encrypts with AES-256-GCM, writes an authenticated file plus a manifest, and
 * prunes encrypted backups older than BACKUP_RETENTION_DAYS.
 *
 * Required env:
 *   BACKUP_DATABASE_URL (or DATABASE_URL)  postgres:// connection URL
 *   BACKUP_ENCRYPTION_KEY                  32 bytes as base64 or 64 hex chars
 * Optional env:
 *   BACKUP_DIR                 default ./backups
 *   BACKUP_RETENTION_DAYS      default 14
 *   PG_DUMP_BIN                default pg_dump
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

interface PgConn {
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  sslmode?: string;
}

function parsePgUrl(rawUrl: string): PgConn {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('DATABASE_URL/BACKUP_DATABASE_URL must be a valid PostgreSQL URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('DATABASE_URL/BACKUP_DATABASE_URL must use the postgres:// scheme.');
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database) throw new Error('Database name is missing from the PostgreSQL URL.');
  const sslmode = url.searchParams.get('sslmode') ?? undefined;
  return {
    host: url.hostname,
    port: url.port || '5432',
    database,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    sslmode,
  };
}

function pgEnv(conn: PgConn, database = conn.database): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: conn.host,
    PGPORT: conn.port,
    PGDATABASE: database,
    PGUSER: conn.user,
    PGPASSWORD: conn.password,
  };
  if (conn.sslmode) env.PGSSLMODE = conn.sslmode;
  return env;
}

function backupPrefix(database: string): string {
  return database.replace(/[^A-Za-z0-9_-]/g, '_');
}

function timestampForFilename(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function pruneOldBackups(dir: string, retentionDays: number, keepFile: string): Promise<string[]> {
  const cutoff = Date.now() - retentionDays * 86_400_000;
  const removed: string[] = [];
  const entries = await fsp.readdir(dir).catch(() => []);
  for (const entry of entries) {
    if (!entry.endsWith('.dump.enc')) continue;
    const fullPath = path.join(dir, entry);
    if (fullPath === keepFile) continue;
    const info = await fsp.stat(fullPath).catch(() => null);
    if (!info || info.mtimeMs >= cutoff) continue;
    await fsp.rm(fullPath, { force: true });
    await fsp.rm(fullPath.replace(/\.dump\.enc$/, '.manifest.json'), { force: true });
    removed.push(entry);
  }
  return removed.sort();
}

async function readMigrations(conn: PgConn): Promise<string[]> {
  const url = new URL('postgres://placeholder');
  url.hostname = conn.host;
  url.port = conn.port;
  url.username = encodeURIComponent(conn.user);
  url.password = encodeURIComponent(conn.password);
  url.pathname = `/${encodeURIComponent(conn.database)}`;
  if (conn.sslmode) url.searchParams.set('sslmode', conn.sslmode);
  const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const result = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations ORDER BY filename',
    );
    return result.rows.map((row) => row.filename);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  loadRepoEnv();
  const databaseUrl = process.env.BACKUP_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('BACKUP_DATABASE_URL or DATABASE_URL is required.');
  const key = parseEncryptionKey(process.env.BACKUP_ENCRYPTION_KEY);
  const conn = parsePgUrl(databaseUrl);
  const backupDir = path.resolve(process.env.BACKUP_DIR ?? path.join(process.cwd(), 'backups'));
  const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS ?? '14');
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new Error('BACKUP_RETENTION_DAYS must be an integer between 1 and 3650.');
  }
  const pgDumpBin = process.env.PG_DUMP_BIN ?? 'pg_dump';

  await fsp.mkdir(backupDir, { recursive: true, mode: 0o700 });
  const startedAt = new Date();
  const baseName = `${backupPrefix(conn.database)}-${timestampForFilename(startedAt)}`;
  const finalFile = path.join(backupDir, `${baseName}.dump.enc`);
  const tempFile = `${finalFile}.tmp`;
  const manifestFile = path.join(backupDir, `${baseName}.manifest.json`);

  const version = spawnSync(pgDumpBin, ['--version'], { encoding: 'utf8' });
  if (version.error) {
    throw new Error(`Could not run ${pgDumpBin}: ${version.error.message}`);
  }
  const pgDumpVersion = (version.stdout ?? '').trim();

  const startedMs = performance.now();
  const child = spawn(
    pgDumpBin,
    ['--format=custom', '--no-owner', '--no-privileges', '--compress=6'],
    { env: pgEnv(conn), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 4000) stderr += chunk.toString('utf8');
  });
  if (!child.stdout) throw new Error('pg_dump stdout pipe was not created.');

  let encrypted: { bytes: number; sha256: string };
  let exit: Promise<number | null>;
  try {
    exit = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });
    // Start writing the encrypted stream while pg_dump is still producing data.
    const encryption = writeEncryptedBackup(child.stdout, tempFile, key);
    const [code, result] = await Promise.all([exit, encryption]);
    if (code !== 0) {
      throw new Error(`pg_dump exited with code ${code}: ${stderr.trim() || 'no error output'}`);
    }
    encrypted = result;
  } catch (error) {
    child.kill();
    await fsp.rm(tempFile, { force: true });
    throw error;
  }

  const durationMs = Math.round(performance.now() - startedMs);
  const migrations = await readMigrations(conn).catch(() => []);
  const manifest = {
    formatVersion: 1,
    createdAt: startedAt.toISOString(),
    database: conn.database,
    file: path.basename(finalFile),
    bytes: encrypted.bytes,
    sha256: encrypted.sha256,
    encryption: 'aes-256-gcm',
    pgDumpVersion,
    migrations,
    durationMs,
  };
  await fsp.rename(tempFile, finalFile);
  await fsp.writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  const retainedSha256 = await sha256File(finalFile);
  if (retainedSha256 !== encrypted.sha256) {
    throw new Error('Encrypted backup checksum changed while finalizing the file.');
  }
  const removed = await pruneOldBackups(backupDir, retentionDays, finalFile);

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      file: finalFile,
      manifestFile,
      bytes: encrypted.bytes,
      sha256: encrypted.sha256,
      durationMs,
      migrations: migrations.length,
      removedOldBackups: removed,
    })}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`backup failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
