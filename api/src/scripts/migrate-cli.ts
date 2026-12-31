import { runMigrations } from '../db/migrate';
import { createPool } from '../db/pool';

async function main(): Promise<void> {
  const pool = createPool();
  try {
    const result = await runMigrations(pool);
    process.stdout.write(
      result.applied.length > 0
        ? `Applied migrations: ${result.applied.join(', ')}\n`
        : `No pending migrations (${result.skipped.length} already applied).\n`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
