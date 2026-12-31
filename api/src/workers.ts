import type { Pool } from 'pg';
import { config } from './config';
import { logger } from './logger';
import { dispatchOutbox } from './services/email-outbox';
import { createOutboxQueue, createOutboxWorker } from './services/email-queue';
import type { EmailMailer } from './services/mailer';
import type { PaymentGateway } from './services/payment-gateway';
import { createScheduledReconciliationRun, processPendingReconciliationRuns } from './services/reconciliation.service';
import { runRefundExecutor } from './services/refund-executor.service';
import { sweepExpiredHolds } from './services/waitlist.service';

export interface BackgroundWorkers {
  stop: () => Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Starts the background workers: Stage 4 DB-backed polling workers plus the
 * Stage 5 outbox dispatcher (BullMQ) and SMTP email worker. Only server.ts calls
 * this; createApp() and tests never start timers/workers, so tests can call
 * dispatch/process functions directly and stay deterministic. Each polling
 * worker runs at most one tick at a time and stops cleanly before the pool closes.
 */
export function startBackgroundWorkers(deps: {
  pool: Pool;
  gateway: PaymentGateway;
  mailer: EmailMailer;
}): BackgroundWorkers {
  let stopped = false;
  const timers = new Set<ReturnType<typeof setInterval>>();
  const active = new Set<Promise<void>>();
  const outboxQueue = createOutboxQueue();
  const outboxWorker = createOutboxWorker(deps.pool, deps.mailer);

  const schedule = (
    name: string,
    intervalMs: number,
    tick: () => Promise<void>,
    runImmediately: boolean,
  ): void => {
    let running = false;
    const run = (): void => {
      if (stopped || running) return;
      running = true;
      const promise = (async () => {
        try {
          await tick();
        } catch (error) {
          logger.error('worker.tick_failed', { worker: name, error: errorMessage(error) });
        } finally {
          running = false;
        }
      })();
      active.add(promise);
      void promise.then(() => {
        active.delete(promise);
      });
    };
    if (runImmediately) run();
    const timer = setInterval(run, intervalMs);
    timer.unref();
    timers.add(timer);
  };

  // Refund executor: PENDING and retryable PROCESSING rows -> gateway.
  schedule(
    'refund_executor',
    config.refundWorkerIntervalMs,
    async () => {
      const result = await runRefundExecutor(deps.pool, deps.gateway);
      if (result.attempted > 0) logger.info('worker.refund_executor', { ...result });
    },
    true,
  );

  // Expiry sweeper: stale holds -> EXPIRED, unpaid payments -> CLOSED, next waitlist offers.
  schedule(
    'expiry_sweeper',
    config.expirySweeperIntervalSeconds * 1000,
    async () => {
      const result = await sweepExpiredHolds(deps.pool);
      if (result.expiredHolds > 0 || result.offers > 0 || result.cancelledWaiting > 0) {
        logger.info('worker.expiry_sweeper', result);
      }
    },
    true,
  );

  // Outbox dispatcher: recover stale claims/jobs, then enqueue due PENDING rows.
  schedule(
    'outbox_dispatcher',
    config.outboxDispatchIntervalMs,
    async () => {
      const result = await dispatchOutbox(deps.pool, outboxQueue);
      if (
        result.enqueued > 0 ||
        result.failed > 0 ||
        result.recovery.stale > 0 ||
        result.recovery.failed > 0
      ) {
        logger.info('worker.outbox_dispatched', {
          enqueued: result.enqueued,
          enqueueFailed: result.failed,
          staleRecovered: result.recovery.stale,
          requeued: result.recovery.requeued,
          existingJobs: result.recovery.existing,
          recoveryFailed: result.recovery.failed,
        });
      }
    },
    true,
  );

  // Reconciliation scheduler: creates one RUNNING run per interval when none is active.
  schedule(
    'reconciliation_scheduler',
    config.reconciliationIntervalMinutes * 60_000,
    async () => {
      const run = await createScheduledReconciliationRun(deps.pool, deps.gateway.provider);
      if (run) logger.info('worker.reconciliation_scheduled', { runId: run.id });
    },
    false,
  );

  // Reconciliation runner: processes admin-triggered and scheduled RUNNING runs.
  schedule(
    'reconciliation_runner',
    config.reconciliationPollIntervalMs,
    async () => {
      const processed = await processPendingReconciliationRuns(deps.pool, deps.gateway);
      if (processed.length > 0) {
        logger.info('worker.reconciliation_processed', {
          runs: processed.map((run) => ({ id: run.id, status: run.status, issuesFound: run.issuesFound })),
        });
      }
    },
    true,
  );

  return {
    async stop() {
      stopped = true;
      for (const timer of timers) clearInterval(timer);
      timers.clear();
      await Promise.allSettled([...active]);
      // Let an in-flight email job finish and release BullMQ's Redis clients.
      await Promise.allSettled([outboxWorker.close(), outboxQueue.close()]);
    },
  };
}
