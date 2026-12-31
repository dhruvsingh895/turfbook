import type { Queue } from 'bullmq';
import type { Pool } from 'pg';
import { config } from '../config';
import { withTransaction } from '../db/pool';
import { logger } from '../logger';
import { renderOutboxEmail } from './email-templates';
import type { EmailMailer } from './mailer';

export interface OutboxJobData {
  outboxId: string;
}

export type OutboxQueue = Queue<OutboxJobData, unknown, string>;

export interface DispatchOptions {
  /** Maximum PENDING rows enqueued per dispatcher tick. */
  limit?: number;
  maxAttempts?: number;
  backoffMs?: number;
  enqueuedStaleSeconds?: number;
  claimTimeoutSeconds?: number;
}

export interface ProcessOutboxOptions {
  maxAttempts?: number;
  claimTimeoutMs?: number;
  appOrigin?: string;
  /** Set by the BullMQ wrapper on a retried job (including stalled-job recovery). */
  allowProcessingReclaim?: boolean;
}

export type OutboxStatus = 'PENDING' | 'ENQUEUED' | 'PROCESSING' | 'SENT' | 'FAILED' | 'CANCELLED';

export interface OutboxRow {
  id: string;
  topic: string;
  recipient_email: string;
  payload: Record<string, unknown>;
  dedupe_key: string;
  scheduled_for: Date;
  status: OutboxStatus;
  attempts: number;
  enqueued_at: Date | null;
  processing_started_at: Date | null;
  sent_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

const OUTBOX_COLUMNS = `
  id, topic, recipient_email, payload, dedupe_key, scheduled_for, status, attempts,
  enqueued_at, processing_started_at, sent_at, last_error, created_at, updated_at
`;

const REMINDER_TOPICS = new Set(['booking_reminder_24h', 'booking_reminder_2h']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function truncateError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const trimmed = raw.trim();
  return (trimmed.length > 0 ? trimmed : 'Unknown email delivery error').slice(0, 1000);
}

/**
 * BullMQ rejects custom job ids that contain ":" (except legacy repeatable
 * formats), so the deterministic queue id is `outbox-<uuid>` while the durable
 * dedupe key remains `outbox_messages.dedupe_key`.
 */
export function outboxJobId(outboxId: string): string {
  return `outbox-${outboxId}`;
}

function jobOptions(
  outboxId: string,
  maxAttempts: number,
  backoffMs: number,
): {
  jobId: string;
  attempts: number;
  backoff: { type: 'exponential'; delay: number };
  removeOnComplete: { age: number; count: number };
  removeOnFail: { age: number; count: number };
} {
  return {
    jobId: outboxJobId(outboxId),
    attempts: maxAttempts,
    backoff: { type: 'exponential', delay: backoffMs },
    removeOnComplete: { age: 3600, count: 1000 },
    removeOnFail: { age: 86_400, count: 1000 },
  };
}

export interface EnqueueDueResult {
  enqueued: number;
  failed: number;
  ids: string[];
}

/**
 * Claims due PENDING rows (FOR UPDATE SKIP LOCKED), marks them ENQUEUED, then
 * adds deterministic BullMQ jobs after the DB commit. If Redis rejects an add,
 * the row is returned to PENDING so a later tick retries the enqueue.
 */
export async function enqueueDueOutbox(
  pool: Pool,
  queue: OutboxQueue,
  options: DispatchOptions = {},
): Promise<EnqueueDueResult> {
  const limit = options.limit ?? 100;
  const maxAttempts = options.maxAttempts ?? config.outboxMaxAttempts;
  const backoffMs = options.backoffMs ?? config.outboxRetryBackoffMs;

  const claimed = await pool.query<Pick<OutboxRow, 'id' | 'topic'>>(
    `WITH due AS (
       SELECT id
         FROM outbox_messages
        WHERE status = 'PENDING' AND scheduled_for <= now()
        ORDER BY scheduled_for, id
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE outbox_messages o
        SET status = 'ENQUEUED',
            enqueued_at = now(),
            processing_started_at = NULL,
            last_error = NULL
       FROM due
      WHERE o.id = due.id
     RETURNING o.id, o.topic`,
    [limit],
  );

  const ids: string[] = [];
  let failed = 0;
  for (const row of claimed.rows) {
    try {
      await queue.add(row.topic, { outboxId: row.id }, jobOptions(row.id, maxAttempts, backoffMs));
      ids.push(row.id);
    } catch (error) {
      failed += 1;
      const message = `Could not enqueue outbox job: ${truncateError(error)}`;
      logger.warn('outbox.enqueue_failed', { outboxId: row.id, error: message });
      try {
        await pool.query(
          `UPDATE outbox_messages
              SET status = 'PENDING', enqueued_at = NULL, last_error = $2
            WHERE id = $1 AND status = 'ENQUEUED'`,
          [row.id, message.slice(0, 1000)],
        );
      } catch (resetError) {
        logger.error('outbox.enqueue_reset_failed', {
          outboxId: row.id,
          error: truncateError(resetError),
        });
      }
    }
  }
  return { enqueued: ids.length, failed, ids };
}

export interface RecoverStaleResult {
  stale: number;
  requeued: number;
  existing: number;
  failed: number;
}

/**
 * Recovers rows whose queue job was lost or whose worker died:
 * - stale ENQUEUED rows get enqueued_at refreshed and a missing/terminal job re-added;
 * - stale PROCESSING rows return to ENQUEUED (attempts preserved) and are re-queued.
 * Deterministic job ids prevent duplicates when the original job still exists.
 */
export async function recoverStaleOutbox(
  pool: Pool,
  queue: OutboxQueue,
  options: DispatchOptions = {},
): Promise<RecoverStaleResult> {
  const limit = options.limit ?? 100;
  const maxAttempts = options.maxAttempts ?? config.outboxMaxAttempts;
  const backoffMs = options.backoffMs ?? config.outboxRetryBackoffMs;
  const enqueuedStaleSeconds = options.enqueuedStaleSeconds ?? config.outboxEnqueuedStaleSeconds;
  const claimTimeoutSeconds = options.claimTimeoutSeconds ?? config.outboxClaimTimeoutSeconds;

  const staleRows = await pool.query<Pick<OutboxRow, 'id' | 'topic'>>(
    `WITH stale AS (
       SELECT id
         FROM outbox_messages
        WHERE (status = 'ENQUEUED'
               AND enqueued_at <= now() - make_interval(secs => $1))
           OR (status = 'PROCESSING'
               AND (processing_started_at IS NULL
                    OR processing_started_at <= now() - make_interval(secs => $2)))
        ORDER BY COALESCE(processing_started_at, enqueued_at), id
        LIMIT $3
        FOR UPDATE SKIP LOCKED
     )
     UPDATE outbox_messages o
        SET status = 'ENQUEUED',
            enqueued_at = now(),
            processing_started_at = NULL,
            last_error = CASE
              WHEN o.status = 'PROCESSING'
                THEN COALESCE(o.last_error, 'Recovered stale processing claim.')
              ELSE o.last_error
            END
       FROM stale
      WHERE o.id = stale.id
     RETURNING o.id, o.topic`,
    [enqueuedStaleSeconds, claimTimeoutSeconds, limit],
  );

  const result: RecoverStaleResult = {
    stale: staleRows.rows.length,
    requeued: 0,
    existing: 0,
    failed: 0,
  };

  for (const row of staleRows.rows) {
    const jobId = outboxJobId(row.id);
    try {
      const existing = await queue.getJob(jobId);
      if (existing) {
        const state = await existing.getState();
        if (state === 'completed' || state === 'failed') {
          await existing.remove();
        } else if (state !== 'unknown') {
          // The original job is still waiting/delayed/active; do not add a
          // duplicate. Refreshing the row timestamps defers the next check.
          result.existing += 1;
          continue;
        }
      }
      await queue.add(row.topic, { outboxId: row.id }, jobOptions(row.id, maxAttempts, backoffMs));
      result.requeued += 1;
    } catch (error) {
      result.failed += 1;
      logger.warn('outbox.recovery_failed', { outboxId: row.id, error: truncateError(error) });
    }
  }

  return result;
}

export interface DispatchResult extends EnqueueDueResult {
  recovery: RecoverStaleResult;
}

/** One dispatcher tick: recover stale claims/jobs, then enqueue newly due rows. */
export async function dispatchOutbox(
  pool: Pool,
  queue: OutboxQueue,
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  const recovery = await recoverStaleOutbox(pool, queue, options);
  const due = await enqueueDueOutbox(pool, queue, options);
  return { recovery, ...due };
}

export type ProcessOutboxStatus = 'sent' | 'skipped' | 'cancelled' | 'failed' | 'retry';

export interface ProcessOutboxResult {
  status: ProcessOutboxStatus;
  outboxId: string;
  topic: string | null;
  attempts: number;
  error?: string;
}

async function claimOutboxRow(
  pool: Pool,
  outboxId: string,
  options: ProcessOutboxOptions,
): Promise<{ kind: 'missing' } | { kind: 'skipped'; row: OutboxRow } | { kind: 'claimed'; row: OutboxRow }> {
  const claimTimeoutMs = options.claimTimeoutMs ?? config.outboxClaimTimeoutSeconds * 1000;
  return withTransaction(pool, async (client) => {
    const nowResult = await client.query<{ db_now: Date }>('SELECT now() AS db_now');
    const dbNow = nowResult.rows[0]?.db_now;
    if (!dbNow) throw new Error('Database did not return now()');

    const existing = await client.query<OutboxRow>(
      `SELECT ${OUTBOX_COLUMNS} FROM outbox_messages WHERE id = $1 FOR UPDATE`,
      [outboxId],
    );
    const row = existing.rows[0];
    if (!row) return { kind: 'missing' };

    if (row.status === 'SENT' || row.status === 'FAILED' || row.status === 'CANCELLED') {
      return { kind: 'skipped', row };
    }
    if (row.status === 'PROCESSING') {
      const startedMs = row.processing_started_at?.getTime() ?? null;
      const stale = startedMs === null || dbNow.getTime() - startedMs >= claimTimeoutMs;
      if (!stale && options.allowProcessingReclaim !== true) {
        return { kind: 'skipped', row };
      }
    } else if (row.status === 'PENDING') {
      if (row.scheduled_for.getTime() > dbNow.getTime()) {
        return { kind: 'skipped', row };
      }
    } else if (row.status !== 'ENQUEUED') {
      return { kind: 'skipped', row };
    }

    const updated = await client.query<OutboxRow>(
      `UPDATE outbox_messages
          SET status = 'PROCESSING',
              processing_started_at = now(),
              attempts = attempts + 1,
              enqueued_at = COALESCE(enqueued_at, now()),
              last_error = NULL
        WHERE id = $1
        RETURNING ${OUTBOX_COLUMNS}`,
      [outboxId],
    );
    const claimed = updated.rows[0];
    if (!claimed) throw new Error(`Outbox row ${outboxId} disappeared during claim`);
    return { kind: 'claimed', row: claimed };
  });
}

type ReminderCheck = { ok: true } | { ok: false; permanent: boolean; reason: string };

async function checkReminderDeliverable(pool: Pool, row: OutboxRow): Promise<ReminderCheck> {
  const bookingId = row.payload.bookingId;
  if (typeof bookingId !== 'string' || !UUID_PATTERN.test(bookingId)) {
    return { ok: false, permanent: true, reason: 'Reminder payload has no valid bookingId.' };
  }
  const result = await pool.query<{ status: string; future: boolean }>(
    `SELECT status, (start_at > now()) AS future FROM reservations WHERE id = $1`,
    [bookingId],
  );
  const booking = result.rows[0];
  if (!booking) {
    return { ok: false, permanent: false, reason: 'Booking no longer exists.' };
  }
  if (booking.status !== 'CONFIRMED') {
    return { ok: false, permanent: false, reason: `Booking is ${booking.status}, not CONFIRMED.` };
  }
  if (!booking.future) {
    return { ok: false, permanent: false, reason: 'Booking has already started.' };
  }
  return { ok: true };
}

/**
 * Processes one outbox job deterministically. Returns 'retry' after a
 * retryable SMTP failure while attempts remain; the BullMQ wrapper throws in
 * that case so BullMQ applies backoff. The durable row is the source of truth:
 * SENT, FAILED (terminal), CANCELLED (reminder no longer applicable), or
 * ENQUEUED (waiting for a retry).
 */
export async function processOutboxMessage(
  pool: Pool,
  mailer: EmailMailer,
  outboxId: string,
  options: ProcessOutboxOptions = {},
): Promise<ProcessOutboxResult> {
  const maxAttempts = options.maxAttempts ?? config.outboxMaxAttempts;
  const claim = await claimOutboxRow(pool, outboxId, options);
  if (claim.kind === 'missing') {
    return { status: 'skipped', outboxId, topic: null, attempts: 0 };
  }
  if (claim.kind === 'skipped') {
    return { status: 'skipped', outboxId, topic: claim.row.topic, attempts: claim.row.attempts };
  }

  const row = claim.row;
  let rendered: ReturnType<typeof renderOutboxEmail>;
  try {
    rendered = renderOutboxEmail(row.topic, row.payload, { appOrigin: options.appOrigin });
  } catch (error) {
    const message = truncateError(error);
    await pool.query(
      `UPDATE outbox_messages
          SET status = 'FAILED', processing_started_at = NULL, last_error = $2
        WHERE id = $1 AND status = 'PROCESSING'`,
      [row.id, message],
    );
    return { status: 'failed', outboxId, topic: row.topic, attempts: row.attempts, error: message };
  }

  if (REMINDER_TOPICS.has(row.topic)) {
    const check = await checkReminderDeliverable(pool, row);
    if (!check.ok) {
      await pool.query(
        `UPDATE outbox_messages
            SET status = $3, processing_started_at = NULL, last_error = $2
          WHERE id = $1 AND status = 'PROCESSING'`,
        [row.id, check.reason, check.permanent ? 'FAILED' : 'CANCELLED'],
      );
      return {
        status: check.permanent ? 'failed' : 'cancelled',
        outboxId,
        topic: row.topic,
        attempts: row.attempts,
        error: check.reason,
      };
    }
  }

  try {
    await mailer.send({
      to: row.recipient_email,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
  } catch (error) {
    const message = truncateError(error);
    const terminal = row.attempts >= maxAttempts;
    await pool.query(
      `UPDATE outbox_messages
          SET status = $3,
              processing_started_at = NULL,
              last_error = $2
        WHERE id = $1 AND status = 'PROCESSING'`,
      [row.id, message, terminal ? 'FAILED' : 'ENQUEUED'],
    );
    return {
      status: terminal ? 'failed' : 'retry',
      outboxId,
      topic: row.topic,
      attempts: row.attempts,
      error: message,
    };
  }

  await pool.query(
    `UPDATE outbox_messages
        SET status = 'SENT', sent_at = now(), processing_started_at = NULL, last_error = NULL
      WHERE id = $1 AND status = 'PROCESSING'`,
    [row.id],
  );
  return { status: 'sent', outboxId, topic: row.topic, attempts: row.attempts };
}
