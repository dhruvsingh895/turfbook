import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { Pool } from 'pg';
import {
  DEFAULT_SIGNAL_THRESHOLDS,
  collectOperationalSignals,
  evaluateSignals,
  type SignalThresholds,
} from '../observability/signals';

/**
 * Point-in-time operational check for cron/CI/deploy verification.
 *
 * Reads DATABASE_URL (or OPS_DATABASE_URL) and prints a JSON report of the
 * same signals exposed on /metrics. Exits 1 when any signal exceeds its
 * threshold. Thresholds can be tuned with OPS_MAX_* environment variables
 * (see .env.example); defaults are intentionally strict for demo scale.
 */

function loadRepoEnv(): void {
  const candidates = [
    path.resolve(__dirname, '../../../.env'), // api/src/scripts or api/dist/scripts -> repo root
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

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return value;
}

async function main(): Promise<void> {
  loadRepoEnv();
  const connectionString = process.env.OPS_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL (or OPS_DATABASE_URL) is required for ops:check.');
  }
  const thresholds: SignalThresholds = {
    maxWebhookFailedEvents: envInt('OPS_MAX_WEBHOOK_FAILED', DEFAULT_SIGNAL_THRESHOLDS.maxWebhookFailedEvents),
    maxWebhookStaleEvents: envInt('OPS_MAX_WEBHOOK_STALE', DEFAULT_SIGNAL_THRESHOLDS.maxWebhookStaleEvents),
    maxOpenReconciliationIssues: envInt(
      'OPS_MAX_OPEN_ISSUES',
      DEFAULT_SIGNAL_THRESHOLDS.maxOpenReconciliationIssues,
    ),
    maxFailedRefunds: envInt('OPS_MAX_FAILED_REFUNDS', DEFAULT_SIGNAL_THRESHOLDS.maxFailedRefunds),
    maxHoldExpiryBacklog: envInt('OPS_MAX_HOLD_BACKLOG', DEFAULT_SIGNAL_THRESHOLDS.maxHoldExpiryBacklog),
    maxOutboxBacklog: envInt('OPS_MAX_OUTBOX_BACKLOG', DEFAULT_SIGNAL_THRESHOLDS.maxOutboxBacklog),
    maxOutboxFailed: envInt('OPS_MAX_OUTBOX_FAILED', DEFAULT_SIGNAL_THRESHOLDS.maxOutboxFailed),
    maxOutboxOldestPendingSeconds: envInt(
      'OPS_MAX_OUTBOX_OLDEST_SECONDS',
      DEFAULT_SIGNAL_THRESHOLDS.maxOutboxOldestPendingSeconds,
    ),
  };

  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const signals = await collectOperationalSignals(pool);
    const alerts = evaluateSignals(signals, thresholds);
    const report = {
      checkedAt: new Date().toISOString(),
      ok: alerts.length === 0,
      signals,
      thresholds,
      alerts,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (alerts.length > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`ops:check failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
