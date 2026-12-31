import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';

/**
 * Migrations live in <repo>/db/migrations. Each .sql file manages its own
 * transaction (see 0001_init.sql). Applied files are recorded with a checksum so
 * editing an already-applied migration is detected instead of silently ignored.
 */
export function defaultMigrationsDir(): string {
  return process.env.MIGRATIONS_DIR ?? path.resolve(__dirname, '../../../db/migrations');
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export async function runMigrations(pool: Pool, migrationsDir: string = defaultMigrationsDir()): Promise<MigrationResult> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const existing = await pool.query<{ filename: string; checksum: string }>('SELECT filename, checksum FROM schema_migrations');
  const appliedChecksums = new Map(existing.rows.map((row) => [row.filename, row.checksum]));

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const checksum = createHash('sha256').update(sql, 'utf8').digest('hex');
    const previous = appliedChecksums.get(file);

    if (previous !== undefined) {
      if (previous !== checksum) {
        throw new Error(
          `Migration ${file} was already applied but its checksum changed. Never edit an applied migration; add a new file instead.`,
        );
      }
      skipped.push(file);
      continue;
    }

    try {
      await pool.query(sql);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Migration ${file} failed: ${message}`);
    }
    await pool.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [file, checksum]);
    applied.push(file);
  }

  return { applied, skipped };
}
