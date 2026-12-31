import type { Pool } from 'pg';

/**
 * Operational health signals that map directly to the Stage 8 alert-worthy
 * conditions in Requirements §5.4. They are intentionally SQL-backed snapshots
 * of database state (Postgres is the source of truth) rather than in-process
 * counters that reset on deploy or miss worker activity.
 */
export interface OperationalSignals {
  /** Webhook inbox rows whose processing failed (left for reconciliation retry/admin inspection). */
  webhookFailedEvents: number;
  /** Webhook rows still RECEIVED/PROCESSING after more than five minutes. */
  webhookStaleEvents: number;
  /** Reconciliation issues still OPEN and awaiting admin resolution. */
  openReconciliationIssues: number;
  /** Refund attempts in terminal FAILED state. */
  failedRefunds: number;
  /** HELD reservations whose hold_expires_at has passed but have not been swept yet. */
  holdExpiryBacklog: number;
  /** Outbox rows due now or already enqueued/processing (future reminders are excluded). */
  outboxBacklog: number;
  /** Outbox rows in terminal FAILED state. */
  outboxFailed: number;
  /** Age in seconds of the most overdue due/in-flight outbox row (0 when none). */
  outboxOldestPendingSeconds: number;
}

const STALE_WEBHOOK_INTERVAL = '5 minutes';

interface SignalRow {
  webhook_failed_events: string;
  webhook_stale_events: string;
  open_reconciliation_issues: string;
  failed_refunds: string;
  hold_expiry_backlog: string;
  outbox_backlog: string;
  outbox_failed: string;
  outbox_oldest_pending_seconds: string | number;
}

function toCount(value: string | number | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Collects all operational signals in a single round trip so a scrape or
 * ops-check does not fan out into eight sequential queries.
 */
export async function collectOperationalSignals(pool: Pool): Promise<OperationalSignals> {
  const result = await pool.query<SignalRow>(
    `SELECT
       (SELECT count(*) FROM webhook_events WHERE status = 'FAILED') AS webhook_failed_events,
       (SELECT count(*) FROM webhook_events
         WHERE status IN ('RECEIVED', 'PROCESSING')
           AND received_at < now() - interval '${STALE_WEBHOOK_INTERVAL}') AS webhook_stale_events,
       (SELECT count(*) FROM reconciliation_issues WHERE status = 'OPEN') AS open_reconciliation_issues,
       (SELECT count(*) FROM refunds WHERE status = 'FAILED') AS failed_refunds,
       (SELECT count(*) FROM reservations
         WHERE status = 'HELD' AND hold_expires_at <= now()) AS hold_expiry_backlog,
       (SELECT count(*) FROM outbox_messages
         WHERE (status = 'PENDING' AND scheduled_for <= now())
            OR status IN ('ENQUEUED', 'PROCESSING')) AS outbox_backlog,
       (SELECT count(*) FROM outbox_messages WHERE status = 'FAILED') AS outbox_failed,
       COALESCE((
         SELECT GREATEST(
           0,
           EXTRACT(EPOCH FROM (
             now() - min(CASE
               WHEN status = 'PENDING' THEN scheduled_for
               ELSE COALESCE(processing_started_at, enqueued_at, created_at)
             END)
           ))
         )
           FROM outbox_messages
          WHERE (status = 'PENDING' AND scheduled_for <= now())
             OR status IN ('ENQUEUED', 'PROCESSING')
       ), 0) AS outbox_oldest_pending_seconds`,
  );
  const row = result.rows[0];
  return {
    webhookFailedEvents: toCount(row?.webhook_failed_events),
    webhookStaleEvents: toCount(row?.webhook_stale_events),
    openReconciliationIssues: toCount(row?.open_reconciliation_issues),
    failedRefunds: toCount(row?.failed_refunds),
    holdExpiryBacklog: toCount(row?.hold_expiry_backlog),
    outboxBacklog: toCount(row?.outbox_backlog),
    outboxFailed: toCount(row?.outbox_failed),
    outboxOldestPendingSeconds: Math.round(toCount(row?.outbox_oldest_pending_seconds)),
  };
}

export interface SignalThresholds {
  maxWebhookFailedEvents: number;
  maxWebhookStaleEvents: number;
  maxOpenReconciliationIssues: number;
  maxFailedRefunds: number;
  maxHoldExpiryBacklog: number;
  maxOutboxBacklog: number;
  maxOutboxFailed: number;
  maxOutboxOldestPendingSeconds: number;
}

export interface SignalAlert {
  signal: keyof OperationalSignals;
  value: number;
  threshold: number;
  message: string;
}

export const DEFAULT_SIGNAL_THRESHOLDS: SignalThresholds = {
  maxWebhookFailedEvents: 0,
  maxWebhookStaleEvents: 0,
  maxOpenReconciliationIssues: 0,
  maxFailedRefunds: 0,
  maxHoldExpiryBacklog: 0,
  maxOutboxBacklog: 100,
  maxOutboxFailed: 0,
  maxOutboxOldestPendingSeconds: 600,
};

/**
 * Evaluates point-in-time signals against thresholds. Prometheus alerts use
 * `for:` durations to avoid paging on brief transients; this check is meant for
 * scripts/cron where a non-zero exit is actionable.
 */
export function evaluateSignals(
  signals: OperationalSignals,
  thresholds: SignalThresholds = DEFAULT_SIGNAL_THRESHOLDS,
): SignalAlert[] {
  const alerts: SignalAlert[] = [];
  const check = (
    signal: keyof OperationalSignals,
    threshold: number,
    message: string,
  ): void => {
    const value = signals[signal];
    if (value > threshold) alerts.push({ signal, value, threshold, message });
  };
  check(
    'webhookFailedEvents',
    thresholds.maxWebhookFailedEvents,
    'Webhook events are in FAILED state.',
  );
  check(
    'webhookStaleEvents',
    thresholds.maxWebhookStaleEvents,
    'Webhook events have been RECEIVED/PROCESSING for more than five minutes.',
  );
  check(
    'openReconciliationIssues',
    thresholds.maxOpenReconciliationIssues,
    'Reconciliation issues are OPEN.',
  );
  check('failedRefunds', thresholds.maxFailedRefunds, 'Refund attempts are in FAILED state.');
  check(
    'holdExpiryBacklog',
    thresholds.maxHoldExpiryBacklog,
    'Expired holds are waiting for the expiry sweeper.',
  );
  check('outboxBacklog', thresholds.maxOutboxBacklog, 'Outbox backlog exceeds the threshold.');
  check('outboxFailed', thresholds.maxOutboxFailed, 'Outbox messages are in terminal FAILED state.');
  check(
    'outboxOldestPendingSeconds',
    thresholds.maxOutboxOldestPendingSeconds,
    'The oldest due outbox message is overdue beyond the threshold.',
  );
  return alerts;
}
