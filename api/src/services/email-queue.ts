import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type { Pool } from 'pg';
import { config } from '../config';
import { logger } from '../logger';
import { processOutboxMessage, type OutboxJobData, type OutboxQueue } from './email-outbox';
import type { EmailMailer } from './mailer';

export const OUTBOX_QUEUE_NAME = 'outbox-emails';

/**
 * Converts REDIS_URL into a BullMQ connection object so BullMQ owns (and closes)
 * its own clients. Workers require maxRetriesPerRequest=null; the producer queue
 * fails fast instead of holding API requests on a Redis outage.
 */
export function parseRedisConnection(redisUrl: string, forWorker: boolean): ConnectionOptions {
  let parsed: URL;
  try {
    parsed = new URL(redisUrl);
  } catch {
    throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL');
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error('REDIS_URL must use redis:// or rediss://');
  }
  const dbSegment = parsed.pathname.replace(/^\//, '');
  const db = dbSegment.length > 0 ? Number(dbSegment) : undefined;
  if (db !== undefined && (!Number.isInteger(db) || db < 0)) {
    throw new Error('REDIS_URL database index must be a non-negative integer');
  }
  const port = parsed.port.length > 0 ? Number(parsed.port) : 6379;
  return {
    host: parsed.hostname,
    port,
    username: parsed.username.length > 0 ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password.length > 0 ? decodeURIComponent(parsed.password) : undefined,
    db,
    tls: parsed.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: forWorker ? null : 1,
  };
}

export function createOutboxQueue(redisUrl: string = config.redisUrl): OutboxQueue {
  const queue = new Queue<OutboxJobData, unknown, string>(OUTBOX_QUEUE_NAME, {
    connection: parseRedisConnection(redisUrl, false),
  });
  queue.on('error', (error) => {
    logger.warn('outbox.queue_error', { error: error.message });
  });
  return queue;
}

export function createOutboxWorker(
  pool: Pool,
  mailer: EmailMailer,
  redisUrl: string = config.redisUrl,
): Worker<OutboxJobData, unknown, string> {
  const worker = new Worker<OutboxJobData, unknown, string>(
    OUTBOX_QUEUE_NAME,
    async (job) => {
      // Align the DB terminal-failure threshold with this job's own BullMQ
      // attempts budget, so the last BullMQ attempt marks the row FAILED.
      const maxAttempts =
        typeof job.opts.attempts === 'number' && job.opts.attempts > 0
          ? job.opts.attempts
          : config.outboxMaxAttempts;
      const result = await processOutboxMessage(pool, mailer, job.data.outboxId, {
        allowProcessingReclaim: job.attemptsMade > 0,
        maxAttempts,
      });
      if (result.status === 'retry') {
        // Throwing hands the failure to BullMQ for exponential backoff. The DB
        // row is already back in ENQUEUED with attempts/last_error recorded.
        throw new Error(result.error ?? 'Email delivery failed');
      }
      return result;
    },
    {
      connection: parseRedisConnection(redisUrl, true),
      concurrency: config.outboxWorkerConcurrency,
    },
  );
  worker.on('failed', (job, error) => {
    logger.warn('outbox.job_attempt_failed', {
      jobId: job?.id ?? null,
      outboxId: job?.data.outboxId ?? null,
      attemptsMade: job?.attemptsMade ?? null,
      error: error.message,
    });
  });
  worker.on('error', (error) => {
    logger.warn('outbox.worker_error', { error: error.message });
  });
  return worker;
}
