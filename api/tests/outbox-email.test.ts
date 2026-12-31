import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EmailTemplateError, renderOutboxEmail } from '../src/services/email-templates';
import {
  dispatchOutbox,
  enqueueDueOutbox,
  outboxJobId,
  processOutboxMessage,
  type OutboxQueue,
} from '../src/services/email-outbox';
import {
  createOutboxQueue,
  createOutboxWorker,
  parseRedisConnection,
} from '../src/services/email-queue';
import type { EmailMailer, EmailMessage } from '../src/services/mailer';
import {
  createConfirmedBooking,
  createOwnerAgent,
  createPublishedTurf,
  createTestContext,
  futureDate,
  IST,
  newIdempotencyKey,
  registerPlayer,
  resetState,
  slotStartAt,
  TEST_ORIGIN,
  type TestContext,
} from './helpers';

const APP_ORIGIN = 'http://localhost:5173';

const samplePayload = {
  bookingId: '11111111-1111-4111-8111-111111111111',
  paymentId: '22222222-2222-4222-8222-222222222222',
  turfId: '33333333-3333-4333-8333-333333333333',
  turfName: 'Green Field Turf',
  turfCity: 'Pune',
  timezone: IST,
  playerName: 'Asha Rao',
  // 20:00 UTC on Jan 3 is 01:30 IST on Jan 4 — the email must show the local date.
  startAt: '2027-01-03T20:00:00.000Z',
  endAt: '2027-01-03T21:00:00.000Z',
  amountMinor: 150000,
  currency: 'INR',
  paidAt: '2027-01-02T10:00:00.000Z',
};

// Exact shape produced by cancellations.service.ts: no top-level amountMinor/currency.
const {
  amountMinor: _cancelledAmount,
  currency: _cancelledCurrency,
  paidAt: _cancelledPaidAt,
  paymentId: _cancelledPaymentId,
  ...cancellationBase
} = samplePayload;

type TopicCase = { topic: string; payload: Record<string, unknown>; subject: RegExp; text: string[] };

const TOPIC_CASES: TopicCase[] = [
  {
    topic: 'booking_confirmed',
    payload: samplePayload,
    subject: /Booking confirmed: Green Field Turf/,
    text: ['Mon, 4 Jan 2027, 1:30 AM', 'Booking ID: 11111111', '₹1,500.00', `${APP_ORIGIN}/bookings/11111111`],
  },
  {
    topic: 'booking_reminder_24h',
    payload: samplePayload,
    subject: /starts in 24 hours/,
    text: ['starts in about 24 hours', 'Green Field Turf, Pune'],
  },
  {
    topic: 'booking_reminder_2h',
    payload: samplePayload,
    subject: /starts in 2 hours/,
    text: ['starts in about 2 hours', '₹1,500.00'],
  },
  {
    topic: 'booking_cancelled',
    payload: {
      ...cancellationBase,
      cancelledBy: 'PLAYER',
      cancellationReason: 'PLAYER_CANCELLED',
      ownerReason: null,
      refundEligible: true,
      refund: {
        id: '44444444-4444-4444-8444-444444444444',
        amountMinor: 150000,
        currency: 'INR',
        status: 'PENDING',
        reason: 'PLAYER_CANCELLED',
      },
    },
    subject: /Booking cancelled: Green Field Turf/,
    text: ['Cancelled by: you', 'Refund: ₹1,500.00', 'The refund is being processed'],
  },
  {
    topic: 'booking_cancelled',
    payload: {
      ...cancellationBase,
      cancelledBy: 'OWNER',
      cancellationReason: 'OWNER_CANCELLED',
      ownerReason: 'Waterlogged pitch <urgent>',
      refundEligible: false,
      refund: null,
    },
    subject: /Booking cancelled/,
    text: ["Owner's note: Waterlogged pitch <urgent>", 'not eligible for a refund'],
  },
  {
    topic: 'booking_cancelled',
    payload: {
      ...cancellationBase,
      cancelledBy: 'PLAYER',
      cancellationReason: 'PLAYER_CANCELLED',
      ownerReason: null,
      refundEligible: true,
      refund: null,
    },
    subject: /Booking cancelled/,
    text: ['nothing to refund'],
  },
  {
    topic: 'payment_unallocated',
    payload: {
      ...samplePayload,
      bookingStatus: 'EXPIRED',
      refundId: '44444444-4444-4444-8444-444444444444',
      refundStatus: 'PENDING',
      refundReason: 'LATE_PAYMENT',
    },
    subject: /Payment received after your slot closed/,
    text: ['automatic refund has been started', 'Refund reason: Late payment'],
  },
  {
    topic: 'waitlist_offer',
    payload: {
      entryId: '55555555-5555-4555-8555-555555555555',
      bookingId: samplePayload.bookingId,
      turfId: samplePayload.turfId,
      turfName: 'Green Field Turf',
      timezone: IST,
      startAt: '2027-01-03T20:00:00.000Z',
      endAt: '2027-01-03T21:00:00.000Z',
      amountMinor: 150000,
      currency: 'INR',
      holdExpiresAt: '2027-01-02T10:15:00.000Z',
    },
    subject: /A slot opened up at Green Field Turf/,
    text: ['Mon, 4 Jan 2027, 1:30 AM', 'Pay before: Sat, 2 Jan 2027, 3:45 PM', '/bookings/11111111'],
  },
  {
    topic: 'refund_succeeded',
    payload: {
      ...samplePayload,
      refundId: '44444444-4444-4444-8444-444444444444',
      reason: 'OWNER_CANCELLED',
      status: 'SUCCEEDED',
      processedAt: '2027-01-05T10:00:00.000Z',
    },
    subject: /Refund processed: ₹1,500.00 for Green Field Turf/,
    text: ['Reason: Owner cancellation', 'Processed at: Tue, 5 Jan 2027, 3:30 PM'],
  },
  {
    topic: 'refund_failed',
    payload: {
      ...samplePayload,
      refundId: '44444444-4444-4444-8444-444444444444',
      reason: 'LATE_PAYMENT',
      status: 'FAILED',
      error: 'gateway timeout',
    },
    subject: /Refund needs attention/,
    text: ['Error: gateway timeout', 'Original slot: Mon, 4 Jan 2027, 1:30 AM'],
  },
  {
    topic: 'owner_application_approved',
    payload: { recipientName: 'Asha Rao', businessName: 'Asha Sports' },
    subject: /owner account is approved/,
    text: ['Asha Sports has been approved', `${APP_ORIGIN}/owner`],
  },
  {
    topic: 'owner_application_rejected',
    payload: { recipientName: 'Asha Rao', businessName: 'Asha Sports', reason: 'Incomplete documents' },
    subject: /Update on your TurfBook owner application/,
    text: ['Reason: Incomplete documents', 'still a player account'],
  },
];

describe('renderOutboxEmail', () => {
  it.each(TOPIC_CASES)('renders $topic ($#)', ({ topic, payload, subject, text }) => {
    const email = renderOutboxEmail(topic, payload, { appOrigin: APP_ORIGIN });
    expect(email.subject).toMatch(subject);
    for (const expected of text) {
      expect(email.text).toContain(expected);
    }
    expect(email.html).toContain('<!doctype html>');
    expect(email.html).toContain('<html lang="en">');
  });

  it('escapes HTML in user-controlled fields while keeping plain text intact', () => {
    const email = renderOutboxEmail(
      'booking_cancelled',
      {
        ...cancellationBase,
        playerName: '<script>alert(1)</script>',
        cancelledBy: 'OWNER',
        cancellationReason: 'OWNER_CANCELLED',
        ownerReason: '<img src=x onerror=alert(2)> & "quoted"',
        refundEligible: false,
        refund: null,
      },
      { appOrigin: APP_ORIGIN },
    );
    expect(email.html).not.toContain('<script>');
    expect(email.html).not.toContain('<img');
    expect(email.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(email.html).toContain('&lt;img src=x onerror=alert(2)&gt; &amp; &quot;quoted&quot;');
    expect(email.text).toContain('<img src=x onerror=alert(2)> & "quoted"');
  });

  it('rejects unknown topics and missing required payload fields', () => {
    expect(() => renderOutboxEmail('does_not_exist', {}, { appOrigin: APP_ORIGIN })).toThrow(EmailTemplateError);
    expect(() =>
      renderOutboxEmail('booking_confirmed', { ...samplePayload, turfName: '' }, { appOrigin: APP_ORIGIN }),
    ).toThrow(EmailTemplateError);
    expect(() =>
      renderOutboxEmail('booking_confirmed', { ...samplePayload, amountMinor: '150000' }, { appOrigin: APP_ORIGIN }),
    ).toThrow(EmailTemplateError);
    expect(() =>
      renderOutboxEmail(
        'booking_cancelled',
        {
          ...cancellationBase,
          cancelledBy: 'PLAYER',
          cancellationReason: 'PLAYER_CANCELLED',
          refundEligible: false,
          refund: null,
        },
        { appOrigin: APP_ORIGIN },
      ),
    ).not.toThrow();
  });
});

describe('parseRedisConnection', () => {
  it('parses host, port, db, credentials, and TLS from REDIS_URL', () => {
    expect(parseRedisConnection('redis://:secret@localhost:6379/1', false)).toEqual({
      host: 'localhost',
      port: 6379,
      username: undefined,
      password: 'secret',
      db: 1,
      tls: undefined,
      maxRetriesPerRequest: 1,
    });
    const worker = parseRedisConnection('rediss://user:pass@redis.example.com/2', true);
    expect(worker).toMatchObject({
      host: 'redis.example.com',
      port: 6379,
      username: 'user',
      password: 'pass',
      db: 2,
      maxRetriesPerRequest: null,
    });
    expect((worker as Record<string, unknown>).tls).toEqual({});
    expect(() => parseRedisConnection('http://localhost:6379', false)).toThrow(/redis/);
    expect(() => parseRedisConnection('redis://localhost:6379/abc', false)).toThrow(/database index/);
  });
});

function createFakeMailer(): {
  mailer: EmailMailer;
  messages: EmailMessage[];
  failNext: (count: number, message?: string) => void;
  setHandler: (handler: ((message: EmailMessage) => Promise<void>) | null) => void;
} {
  const messages: EmailMessage[] = [];
  let failuresRemaining = 0;
  let failureMessage = 'SMTP connection refused';
  let handler: ((message: EmailMessage) => Promise<void>) | null = null;
  return {
    messages,
    mailer: {
      async send(message) {
        if (handler) {
          await handler(message);
          messages.push(message);
          return;
        }
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw new Error(failureMessage);
        }
        messages.push(message);
      },
    },
    failNext(count, message) {
      failuresRemaining = count;
      if (message) failureMessage = message;
    },
    setHandler(next) {
      handler = next;
    },
  };
}

function confirmationPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...samplePayload, ...overrides };
}

async function insertOutboxRow(
  ctx: TestContext,
  options: {
    id?: string;
    topic?: string;
    payload?: Record<string, unknown>;
    scheduledFor?: Date | null;
    dedupeKey?: string;
    recipient?: string;
  } = {},
): Promise<string> {
  const id = options.id ?? randomUUID();
  await ctx.pool.query(
    `INSERT INTO outbox_messages (id, topic, recipient_email, payload, dedupe_key, scheduled_for)
     VALUES ($1, $2, $3, $4::jsonb, $5, COALESCE($6::timestamptz, now()))`,
    [
      id,
      options.topic ?? 'booking_confirmed',
      options.recipient ?? 'player@example.com',
      JSON.stringify(options.payload ?? confirmationPayload()),
      options.dedupeKey ?? `test:${id}`,
      options.scheduledFor ?? null,
    ],
  );
  return id;
}

async function outboxRow(ctx: TestContext, id: string): Promise<Record<string, any>> {
  const result = await ctx.pool.query('SELECT * FROM outbox_messages WHERE id = $1', [id]);
  const row = result.rows[0];
  if (!row) throw new Error(`Outbox row ${id} not found`);
  return row;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

let ctx: TestContext;
let queue: OutboxQueue;

beforeAll(() => {
  ctx = createTestContext();
  queue = createOutboxQueue();
});

afterAll(async () => {
  await queue.close();
  await ctx.close();
});

beforeEach(async () => {
  await resetState(ctx);
  await queue.obliterate({ force: true });
});

describe('outbox dispatcher (BullMQ)', () => {
  it('enqueues due PENDING rows once with deterministic job ids and leaves future rows pending', async () => {
    const dueId = await insertOutboxRow(ctx, { recipient: 'Due@Example.com' });
    const futureId = await insertOutboxRow(ctx, { scheduledFor: new Date(Date.now() + 24 * 60 * 60 * 1000) });

    const first = await dispatchOutbox(ctx.pool, queue, { maxAttempts: 3, backoffMs: 100 });
    expect(first).toEqual({
      recovery: { stale: 0, requeued: 0, existing: 0, failed: 0 },
      enqueued: 1,
      failed: 0,
      ids: [dueId],
    });

    const dueRow = await outboxRow(ctx, dueId);
    expect(dueRow.status).toBe('ENQUEUED');
    expect(dueRow.enqueued_at).not.toBeNull();
    expect(dueRow.processing_started_at).toBeNull();
    expect((await outboxRow(ctx, futureId)).status).toBe('PENDING');

    const job = await queue.getJob(outboxJobId(dueId));
    expect(job).toBeTruthy();
    expect(job?.name).toBe('booking_confirmed');
    expect(job?.data).toEqual({ outboxId: dueId });
    expect(job?.opts.attempts).toBe(3);
    expect(job?.opts.backoff).toEqual({ type: 'exponential', delay: 100 });
    expect(await queue.count()).toBe(1);

    // A second tick does not enqueue the already-ENQUEUED row or the future row.
    const second = await dispatchOutbox(ctx.pool, queue, { maxAttempts: 3, backoffMs: 100 });
    expect(second.enqueued).toBe(0);
    expect(second.recovery.stale).toBe(0);
    expect(await queue.count()).toBe(1);
  });

  it('returns a row to PENDING with last_error when the queue rejects the job', async () => {
    const rowId = await insertOutboxRow(ctx);
    const brokenQueue = {
      add: async () => {
        throw new Error('Redis unavailable');
      },
    } as unknown as OutboxQueue;

    const result = await enqueueDueOutbox(ctx.pool, brokenQueue);
    expect(result).toEqual({ enqueued: 0, failed: 1, ids: [] });
    const row = await outboxRow(ctx, rowId);
    expect(row.status).toBe('PENDING');
    expect(row.enqueued_at).toBeNull();
    expect(row.last_error).toContain('Redis unavailable');
  });

  it('recovers stale ENQUEUED rows, re-adds lost jobs, and avoids duplicating live jobs', async () => {
    const lostId = await insertOutboxRow(ctx);
    const liveId = await insertOutboxRow(ctx);
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const processingId = await insertOutboxRow(ctx, { scheduledFor: tomorrow });
    const freshProcessingId = await insertOutboxRow(ctx, { scheduledFor: tomorrow });

    await dispatchOutbox(ctx.pool, queue, { maxAttempts: 2, backoffMs: 100 });
    expect(await queue.count()).toBe(2);

    // Move timestamps into the past and simulate a lost job for lostId.
    await ctx.pool.query(
      `UPDATE outbox_messages SET enqueued_at = now() - interval '10 minutes' WHERE id = ANY($1::uuid[])`,
      [[lostId, liveId]],
    );
    const lostJob = await queue.getJob(outboxJobId(lostId));
    expect(lostJob).toBeTruthy();
    await lostJob!.remove();

    // processingId died mid-send; freshProcessingId is still within the claim timeout.
    await ctx.pool.query(
      `UPDATE outbox_messages
          SET status = 'PROCESSING', processing_started_at = now() - interval '10 minutes', attempts = 1
        WHERE id = $1`,
      [processingId],
    );
    await ctx.pool.query(
      `UPDATE outbox_messages
          SET status = 'PROCESSING', processing_started_at = now(), attempts = 1
        WHERE id = $1`,
      [freshProcessingId],
    );

    const result = await dispatchOutbox(ctx.pool, queue, {
      maxAttempts: 2,
      backoffMs: 100,
      enqueuedStaleSeconds: 120,
      claimTimeoutSeconds: 300,
    });
    expect(result.recovery).toEqual({ stale: 3, requeued: 2, existing: 1, failed: 0 });

    const lostJobAfter = await queue.getJob(outboxJobId(lostId));
    expect(lostJobAfter).toBeTruthy();
    expect(await lostJobAfter!.getState()).toBe('waiting');
    expect(await queue.getJob(outboxJobId(liveId))).toBeTruthy();
    expect((await outboxRow(ctx, processingId)).status).toBe('ENQUEUED');
    expect((await outboxRow(ctx, processingId)).processing_started_at).toBeNull();
    expect(await queue.getJob(outboxJobId(processingId))).toBeTruthy();
    // Fresh PROCESSING row is untouched.
    expect((await outboxRow(ctx, freshProcessingId)).status).toBe('PROCESSING');
    expect(await queue.getJob(outboxJobId(freshProcessingId))).toBeUndefined();
    expect(await queue.count()).toBe(3);
  });
});

describe('processOutboxMessage', () => {
  it('sends once, marks SENT with attempts/sent_at, and skips already-sent or freshly-processing rows', async () => {
    const fake = createFakeMailer();
    const rowId = await insertOutboxRow(ctx, { recipient: 'Asha@Example.com' });

    const first = await processOutboxMessage(ctx.pool, fake.mailer, rowId);
    expect(first).toMatchObject({ status: 'sent', outboxId: rowId, topic: 'booking_confirmed', attempts: 1 });
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]).toMatchObject({ to: 'Asha@Example.com' });
    expect(fake.messages[0]!.subject).toContain('Booking confirmed: Green Field Turf');

    const row = await outboxRow(ctx, rowId);
    expect(row).toMatchObject({ status: 'SENT', attempts: 1, last_error: null, processing_started_at: null });
    expect(row.sent_at).not.toBeNull();

    const second = await processOutboxMessage(ctx.pool, fake.mailer, rowId);
    expect(second.status).toBe('skipped');
    expect(fake.messages).toHaveLength(1);

    const processingId = await insertOutboxRow(ctx);
    await ctx.pool.query(
      `UPDATE outbox_messages
          SET status = 'PROCESSING', processing_started_at = now(), attempts = 1
        WHERE id = $1`,
      [processingId],
    );
    const locked = await processOutboxMessage(ctx.pool, fake.mailer, processingId);
    expect(locked.status).toBe('skipped');
    expect(fake.messages).toHaveLength(1);

    const reclaimed = await processOutboxMessage(ctx.pool, fake.mailer, processingId, {
      allowProcessingReclaim: true,
    });
    expect(reclaimed).toMatchObject({ status: 'sent', attempts: 2 });
    expect(fake.messages).toHaveLength(2);
  });

  it('retries retryable SMTP failures while attempts remain, then fails terminally', async () => {
    const fake = createFakeMailer();
    fake.failNext(5, 'SMTP connect ECONNREFUSED');
    const rowId = await insertOutboxRow(ctx);

    const first = await processOutboxMessage(ctx.pool, fake.mailer, rowId, { maxAttempts: 3 });
    expect(first).toMatchObject({ status: 'retry', attempts: 1 });
    expect(first.error).toContain('ECONNREFUSED');
    const afterFirst = await outboxRow(ctx, rowId);
    expect(afterFirst.status).toBe('ENQUEUED');
    expect(afterFirst.attempts).toBe(1);
    expect(afterFirst.processing_started_at).toBeNull();
    expect(afterFirst.last_error).toContain('ECONNREFUSED');

    const second = await processOutboxMessage(ctx.pool, fake.mailer, rowId, { maxAttempts: 3 });
    expect(second).toMatchObject({ status: 'retry', attempts: 2 });

    const third = await processOutboxMessage(ctx.pool, fake.mailer, rowId, { maxAttempts: 3 });
    expect(third).toMatchObject({ status: 'failed', attempts: 3 });
    const afterThird = await outboxRow(ctx, rowId);
    expect(afterThird.status).toBe('FAILED');
    expect(afterThird.attempts).toBe(3);
    expect(afterThird.last_error).toContain('ECONNREFUSED');

    const fourth = await processOutboxMessage(ctx.pool, fake.mailer, rowId, { maxAttempts: 3 });
    expect(fourth.status).toBe('skipped');
    expect(fake.messages).toHaveLength(0);
  });

  it('marks malformed templates as terminal FAILED without calling the mailer', async () => {
    const fake = createFakeMailer();
    const unknownTopicId = await insertOutboxRow(ctx, { topic: 'not_a_topic' });
    const badPayloadId = await insertOutboxRow(ctx, { payload: { bookingId: 'x' } });

    const unknown = await processOutboxMessage(ctx.pool, fake.mailer, unknownTopicId);
    expect(unknown.status).toBe('failed');
    expect(unknown.error).toContain('Unknown email topic');
    expect((await outboxRow(ctx, unknownTopicId)).status).toBe('FAILED');

    const bad = await processOutboxMessage(ctx.pool, fake.mailer, badPayloadId);
    expect(bad.status).toBe('failed');
    expect((await outboxRow(ctx, badPayloadId)).status).toBe('FAILED');
    expect(fake.messages).toHaveLength(0);

    const missing = await processOutboxMessage(ctx.pool, fake.mailer, randomUUID());
    expect(missing.status).toBe('skipped');
  });
});

describe('BullMQ worker end-to-end', () => {
  it('delivers a dispatched email, retries a transient SMTP failure, and ends SENT', async () => {
    const fake = createFakeMailer();
    fake.failNext(1, '421 temporary SMTP failure');
    const rowId = await insertOutboxRow(ctx);
    await dispatchOutbox(ctx.pool, queue, { maxAttempts: 3, backoffMs: 80 });

    const worker = createOutboxWorker(ctx.pool, fake.mailer);
    try {
      await worker.waitUntilReady();
      await dispatchOutbox(ctx.pool, queue, { maxAttempts: 3, backoffMs: 80 });
      await waitFor(async () => (await outboxRow(ctx, rowId)).status === 'SENT', 15_000, 'email SENT');
    } finally {
      await worker.close();
    }

    const row = await outboxRow(ctx, rowId);
    expect(row.status).toBe('SENT');
    expect(row.attempts).toBe(2);
    expect(row.last_error).toBeNull();
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]!.to).toBe('player@example.com');
    // Wait until the successful BullMQ job reaches completed before assertions on count.
    await waitFor(async () => {
      const [completed] = await queue.getCompleted();
      return completed !== undefined;
    }, 5000, 'completed job');
  });

  it('marks the row FAILED after the final BullMQ attempt fails', async () => {
    const fake = createFakeMailer();
    fake.failNext(10, '550 mailbox unavailable');
    const rowId = await insertOutboxRow(ctx);
    await dispatchOutbox(ctx.pool, queue, { maxAttempts: 2, backoffMs: 80 });

    const worker = createOutboxWorker(ctx.pool, fake.mailer);
    try {
      await worker.waitUntilReady();
      await waitFor(async () => (await outboxRow(ctx, rowId)).status === 'FAILED', 15_000, 'terminal FAILED');
    } finally {
      await worker.close();
    }

    const row = await outboxRow(ctx, rowId);
    expect(row.attempts).toBe(2);
    expect(row.last_error).toContain('550 mailbox unavailable');
    expect(fake.messages).toHaveLength(0);
  });

  it('recovers a stale PROCESSING row and delivers it with the next attempt', async () => {
    const fake = createFakeMailer();
    const rowId = await insertOutboxRow(ctx);
    await ctx.pool.query(
      `UPDATE outbox_messages
          SET status = 'PROCESSING', processing_started_at = now() - interval '10 minutes',
              enqueued_at = now() - interval '10 minutes', attempts = 1
        WHERE id = $1`,
      [rowId],
    );

    const recovered = await dispatchOutbox(ctx.pool, queue, {
      maxAttempts: 3,
      backoffMs: 80,
      claimTimeoutSeconds: 300,
    });
    expect(recovered.recovery).toMatchObject({ stale: 1, requeued: 1, existing: 0, failed: 0 });
    expect((await outboxRow(ctx, rowId)).status).toBe('ENQUEUED');

    const worker = createOutboxWorker(ctx.pool, fake.mailer);
    try {
      await worker.waitUntilReady();
      await waitFor(async () => (await outboxRow(ctx, rowId)).status === 'SENT', 15_000, 'recovered email SENT');
    } finally {
      await worker.close();
    }
    const row = await outboxRow(ctx, rowId);
    expect(row.attempts).toBe(2);
    expect(fake.messages).toHaveLength(1);
  });
});

describe('reminder lifecycle', () => {
  it('cancels pending reminders on booking cancellation and re-checks CONFIRMED/start_at before sending', async () => {
    const fake = createFakeMailer();
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const p1 = await registerPlayer(ctx);
    const p2 = await registerPlayer(ctx);
    const p3 = await registerPlayer(ctx);

    const day = futureDate(5);
    const booking1 = await createConfirmedBooking(ctx, p1.agent, turf.id, slotStartAt(day, '10:00'));

    const rowsAfterConfirm = await ctx.pool.query<{ topic: string; status: string; scheduled_for: Date }>(
      `SELECT topic, status, scheduled_for FROM outbox_messages ORDER BY topic`,
    );
    expect(rowsAfterConfirm.rows.map((row) => [row.topic, row.status])).toEqual([
      ['booking_confirmed', 'PENDING'],
      ['booking_reminder_24h', 'PENDING'],
      ['booking_reminder_2h', 'PENDING'],
    ]);
    const now = Date.now();
    const reminder24 = rowsAfterConfirm.rows.find((row) => row.topic === 'booking_reminder_24h')!;
    const reminder2 = rowsAfterConfirm.rows.find((row) => row.topic === 'booking_reminder_2h')!;
    expect(reminder24.scheduled_for.getTime()).toBe(new Date(slotStartAt(day, '10:00')).getTime() - 24 * 3600_000);
    expect(reminder2.scheduled_for.getTime()).toBe(new Date(slotStartAt(day, '10:00')).getTime() - 2 * 3600_000);
    expect(reminder24.scheduled_for.getTime()).toBeGreaterThan(now);

    // The real producer payload for booking_confirmed renders and sends.
    const confirmedRow = (await ctx.pool.query<{ id: string }>(
      'SELECT id FROM outbox_messages WHERE dedupe_key = $1',
      [`booking_confirmed:${booking1.bookingId}`],
    )).rows[0]!;
    const confirmedSent = await processOutboxMessage(ctx.pool, fake.mailer, confirmedRow.id);
    expect(confirmedSent.status).toBe('sent');
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]!.subject).toMatch(/Booking confirmed: Green Field Turf/);
    expect(fake.messages[0]!.text).toContain('Amount paid: ₹1,000.00');

    // Player cancels -> pending reminders become CANCELLED in the same transaction.
    const cancel = await p1.agent
      .post(`/api/v1/bookings/${booking1.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancel.status).toBe(200);

    const afterCancel = await ctx.pool.query<{ topic: string; dedupe_key: string; status: string }>(
      `SELECT topic, dedupe_key, status FROM outbox_messages ORDER BY dedupe_key`,
    );
    const statusByKey = new Map(afterCancel.rows.map((row) => [row.dedupe_key, row.status]));
    expect(statusByKey.get(`booking_confirmed:${booking1.bookingId}`)).toBe('SENT');
    expect(statusByKey.get(`booking_cancelled:${booking1.bookingId}`)).toBe('PENDING');
    expect(statusByKey.get(`reminder_24h:${booking1.bookingId}`)).toBe('CANCELLED');
    expect(statusByKey.get(`reminder_2h:${booking1.bookingId}`)).toBe('CANCELLED');

    // The real producer payload for booking_cancelled renders and sends.
    const cancelledRow = (await ctx.pool.query<{ id: string }>(
      'SELECT id FROM outbox_messages WHERE dedupe_key = $1',
      [`booking_cancelled:${booking1.bookingId}`],
    )).rows[0]!;
    const cancelledSent = await processOutboxMessage(ctx.pool, fake.mailer, cancelledRow.id);
    expect(cancelledSent.status).toBe('sent');
    expect(fake.messages).toHaveLength(2);
    expect(fake.messages[1]!.text).toContain('Cancelled by: you');
    expect(fake.messages[1]!.text).toContain('Refund: ₹1,000.00');

    // Race: a reminder was already ENQUEUED/PROCESSING when the cancellation
    // committed. The worker must re-check the booking and refuse to send.
    await ctx.pool.query(
      `UPDATE outbox_messages
          SET status = 'ENQUEUED', enqueued_at = now()
        WHERE dedupe_key = $1`,
      [`reminder_2h:${booking1.bookingId}`],
    );
    const raced = await processOutboxMessage(ctx.pool, fake.mailer, (
      await ctx.pool.query<{ id: string }>('SELECT id FROM outbox_messages WHERE dedupe_key = $1', [
        `reminder_2h:${booking1.bookingId}`,
      ])
    ).rows[0]!.id);
    expect(raced.status).toBe('cancelled');
    expect(raced.error).toContain('CANCELLED');
    expect(fake.messages).toHaveLength(2);
    const racedRow = (await ctx.pool.query('SELECT * FROM outbox_messages WHERE dedupe_key = $1', [
      `reminder_2h:${booking1.bookingId}`,
    ])).rows[0];
    expect(racedRow.status).toBe('CANCELLED');
    expect(racedRow.processing_started_at).toBeNull();

    // A confirmed future booking's reminder is not sent before it is due...
    const booking2 = await createConfirmedBooking(ctx, p2.agent, turf.id, slotStartAt(day, '11:00'));
    const reminder2Row = (await ctx.pool.query<{ id: string }>(
      'SELECT id FROM outbox_messages WHERE dedupe_key = $1',
      [`reminder_2h:${booking2.bookingId}`],
    )).rows[0]!;
    const early = await processOutboxMessage(ctx.pool, fake.mailer, reminder2Row.id);
    expect(early.status).toBe('skipped');
    expect(fake.messages).toHaveLength(2);

    // ...and is delivered once the dispatcher marks it due (simulated here by
    // setting status ENQUEUED with scheduled_for now).
    await ctx.pool.query(
      `UPDATE outbox_messages SET status = 'ENQUEUED', enqueued_at = now(), scheduled_for = now() WHERE id = $1`,
      [reminder2Row.id],
    );
    const sent = await processOutboxMessage(ctx.pool, fake.mailer, reminder2Row.id);
    expect(sent).toMatchObject({ status: 'sent', topic: 'booking_reminder_2h', attempts: 1 });
    expect(fake.messages).toHaveLength(3);
    expect(fake.messages[2]!.subject).toMatch(/Reminder: Green Field Turf booking starts in 2 hours/);

    // A reminder whose booking already started is cancelled, not sent.
    const booking3 = await createConfirmedBooking(ctx, p3.agent, turf.id, slotStartAt(day, '09:00'));
    await ctx.pool.query(
      `UPDATE reservations
          SET start_at = now() - interval '90 minutes', end_at = now() - interval '30 minutes'
        WHERE id = $1`,
      [booking3.bookingId],
    );
    const reminder3Row = (await ctx.pool.query<{ id: string }>(
      'SELECT id FROM outbox_messages WHERE dedupe_key = $1',
      [`reminder_24h:${booking3.bookingId}`],
    )).rows[0]!;
    await ctx.pool.query(
      `UPDATE outbox_messages SET status = 'ENQUEUED', enqueued_at = now(), scheduled_for = now() WHERE id = $1`,
      [reminder3Row.id],
    );
    const started = await processOutboxMessage(ctx.pool, fake.mailer, reminder3Row.id);
    expect(started.status).toBe('cancelled');
    expect(started.error).toContain('already started');
    expect(fake.messages).toHaveLength(3);
  });
});
