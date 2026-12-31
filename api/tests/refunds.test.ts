import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRefundExecutor } from '../src/services/refund-executor.service';
import { GatewayError } from '../src/services/payment-gateway';
import {
  createAdminAgent,
  createConfirmedBooking,
  createOwnerAgent,
  createPublishedTurf,
  createTestContext,
  futureDate,
  newIdempotencyKey,
  refundWebhookEvent,
  registerPlayer,
  resetState,
  sendWebhook,
  slotStartAt,
  TEST_ORIGIN,
  type ConfirmedBookingFixture,
  type TestContext,
} from './helpers';

let ctx: TestContext;

beforeAll(() => {
  ctx = createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await resetState(ctx);
});

type Agent = Parameters<typeof createConfirmedBooking>[1];

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const result = await ctx.pool.query<{ count: string }>(sql, params);
  return Number(result.rows[0]?.count ?? 0);
}

async function confirmedBooking(): Promise<{
  player: Awaited<ReturnType<typeof registerPlayer>>;
  booking: ConfirmedBookingFixture;
}> {
  const owner = await createOwnerAgent(ctx);
  const turf = await createPublishedTurf(ctx, owner.agent);
  const player = await registerPlayer(ctx);
  const startAt = slotStartAt(futureDate(7), '10:00');
  const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);
  return { player, booking };
}

async function cancelForRefund(agent: Agent, bookingId: string): Promise<string> {
  const res = await agent
    .post(`/api/v1/bookings/${bookingId}/cancel`)
    .set('Origin', TEST_ORIGIN)
    .set('Idempotency-Key', newIdempotencyKey());
  if (res.status !== 200 || !res.body.data.refund?.id) {
    throw new Error(`cancelForRefund failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.data.refund.id as string;
}

describe('runRefundExecutor', () => {
  it('submits a PENDING refund once, stores the provider id, and does not submit it again', async () => {
    const { player, booking } = await confirmedBooking();
    const refundId = await cancelForRefund(player.agent, booking.bookingId);

    const first = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(first).toEqual({ attempted: 1, succeeded: 0, pending: 1, failed: 0, unknown: 0 });
    expect(ctx.gateway.calls('createRefund')).toBe(1);

    const refund = await ctx.pool.query(
      'SELECT status, provider_refund_id, last_error, processed_at, idempotency_key FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(refund.rows[0].status).toBe('PROCESSING');
    expect(refund.rows[0].provider_refund_id).toMatch(/^rfnd_fake_/);
    expect(refund.rows[0].last_error).toBeNull();
    expect(refund.rows[0].processed_at).toBeNull();
    expect(refund.rows[0].idempotency_key).toBe(`player_cancel_${booking.bookingId}`);

    const gatewayRefund = ctx.gateway.getRefund(refund.rows[0].provider_refund_id as string);
    expect(gatewayRefund).toMatchObject({
      paymentId: booking.gatewayPaymentId,
      amountMinor: booking.amountMinor,
      currency: 'INR',
      status: 'pending',
      notes: {
        refundId,
        paymentId: booking.paymentId,
        bookingId: booking.bookingId,
        reason: 'PLAYER_CANCELLED',
      },
    });

    const second = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(second).toEqual({ attempted: 0, succeeded: 0, pending: 0, failed: 0, unknown: 0 });
    expect(ctx.gateway.calls('createRefund')).toBe(1);
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(1);
  });

  it('marks a definite gateway rejection FAILED with an issue, outbox row, and audit, and stops retrying it', async () => {
    const { player, booking } = await confirmedBooking();
    const refundId = await cancelForRefund(player.agent, booking.bookingId);
    ctx.gateway.queueFailure(
      'createRefund',
      new GatewayError('Refund rejected by bank', { httpStatus: 400, gatewayCode: 'BAD_REQUEST_ERROR' }),
    );

    const tick = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(tick).toEqual({ attempted: 1, succeeded: 0, pending: 0, failed: 1, unknown: 0 });

    const refund = await ctx.pool.query(
      'SELECT status, provider_refund_id, last_error, processed_at FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(refund.rows[0]).toEqual({
      status: 'FAILED',
      provider_refund_id: null,
      last_error: 'Refund rejected by bank',
      processed_at: null,
    });

    const issue = await ctx.pool.query(
      'SELECT run_id, type, provider_ref, payment_id, refund_id, status, details FROM reconciliation_issues',
    );
    expect(issue.rows).toHaveLength(1);
    expect(issue.rows[0]).toMatchObject({
      run_id: null,
      type: 'REFUND_FAILED',
      provider_ref: `local:${refundId}`,
      payment_id: booking.paymentId,
      refund_id: refundId,
      status: 'OPEN',
    });
    expect(issue.rows[0].details).toMatchObject({
      providerRefundId: null,
      localRefundId: refundId,
      paymentId: booking.paymentId,
      amountMinor: booking.amountMinor,
      error: 'Refund rejected by bank',
      source: 'executor',
      phase: 'create',
      gatewayCode: 'BAD_REQUEST_ERROR',
      httpStatus: 400,
    });

    const outbox = await ctx.pool.query(
      `SELECT dedupe_key, payload FROM outbox_messages WHERE topic = 'refund_failed'`,
    );
    expect(outbox.rows).toHaveLength(1);
    expect(outbox.rows[0].dedupe_key).toBe(`refund_failed:${refundId}`);
    expect(outbox.rows[0].payload).toMatchObject({
      refundId,
      paymentId: booking.paymentId,
      bookingId: booking.bookingId,
      amountMinor: booking.amountMinor,
      status: 'FAILED',
      error: 'Refund rejected by bank',
    });
    expect(await countRows(`SELECT count(*)::text AS count FROM audit_logs WHERE action = 'refund.failed'`)).toBe(1);

    const again = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(again.attempted).toBe(0);
    expect(ctx.gateway.calls('createRefund')).toBe(1);
  });

  it('keeps an unknown/timeout outcome PROCESSING and retries with the same idempotency key without double-refunding', async () => {
    const { player, booking } = await confirmedBooking();
    const refundId = await cancelForRefund(player.agent, booking.bookingId);
    ctx.gateway.queueFailure(
      'createRefund',
      new GatewayError('Request timed out', { httpStatus: 503 }),
    );

    const first = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(first).toEqual({ attempted: 1, succeeded: 0, pending: 0, failed: 0, unknown: 1 });
    const afterTimeout = await ctx.pool.query(
      'SELECT status, provider_refund_id, last_error FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(afterTimeout.rows[0].status).toBe('PROCESSING');
    expect(afterTimeout.rows[0].provider_refund_id).toBeNull();
    expect(afterTimeout.rows[0].last_error).toContain('outcome unknown');
    expect(await countRows('SELECT count(*)::text AS count FROM reconciliation_issues')).toBe(0);

    const second = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(second).toEqual({ attempted: 1, succeeded: 0, pending: 1, failed: 0, unknown: 0 });
    expect(ctx.gateway.calls('createRefund')).toBe(2);
    const afterRetry = await ctx.pool.query(
      'SELECT status, provider_refund_id, last_error, idempotency_key FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(afterRetry.rows[0].status).toBe('PROCESSING');
    expect(afterRetry.rows[0].provider_refund_id).toMatch(/^rfnd_fake_/);
    expect(afterRetry.rows[0].last_error).toBeNull();
    expect(afterRetry.rows[0].idempotency_key).toBe(`player_cancel_${booking.bookingId}`);
    // The gateway deduplicated by idempotency key: only one refund exists there.
    const gatewayRefunds = await ctx.gateway.listPaymentRefunds(booking.gatewayPaymentId);
    expect(gatewayRefunds).toHaveLength(1);
    expect(gatewayRefunds[0]?.notes.refundId).toBe(refundId);

    const third = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(third.attempted).toBe(0);
    expect(ctx.gateway.calls('createRefund')).toBe(2);
  });

  it('records a REFUND_STATUS_MISMATCH issue and retries when the gateway response does not match the local refund', async () => {
    const { player, booking } = await confirmedBooking();
    const refundId = await cancelForRefund(player.agent, booking.bookingId);
    const original = ctx.gateway.createRefund.bind(ctx.gateway);
    const spy = vi
      .spyOn(ctx.gateway, 'createRefund')
      .mockImplementationOnce(async (input) => ({
        ...(await original(input)),
        amountMinor: input.amountMinor - 1,
      }));

    const first = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(first).toEqual({ attempted: 1, succeeded: 0, pending: 0, failed: 0, unknown: 1 });
    const afterMismatch = await ctx.pool.query(
      'SELECT status, provider_refund_id, last_error FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(afterMismatch.rows[0].status).toBe('PROCESSING');
    expect(afterMismatch.rows[0].provider_refund_id).toBeNull();
    expect(afterMismatch.rows[0].last_error).toContain('did not match');

    const issue = await ctx.pool.query(
      'SELECT type, provider_ref, payment_id, refund_id, status, details FROM reconciliation_issues',
    );
    expect(issue.rows).toHaveLength(1);
    expect(issue.rows[0]).toMatchObject({
      type: 'REFUND_STATUS_MISMATCH',
      payment_id: booking.paymentId,
      refund_id: refundId,
      status: 'OPEN',
    });
    expect(issue.rows[0].provider_ref).toMatch(/^rfnd_fake_/);
    expect(issue.rows[0].details).toMatchObject({
      reason: 'gateway_refund_response_does_not_match_local_refund',
      source: 'executor',
      localRefundId: refundId,
      localAmountMinor: booking.amountMinor,
      gatewayAmountMinor: booking.amountMinor - 1,
    });

    // Next tick reuses the same key; the gateway returns the original matching refund.
    const second = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(second).toEqual({ attempted: 1, succeeded: 0, pending: 1, failed: 0, unknown: 0 });
    expect(spy).toHaveBeenCalledTimes(2);
    const afterRetry = await ctx.pool.query(
      'SELECT status, provider_refund_id, last_error FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(afterRetry.rows[0].status).toBe('PROCESSING');
    expect(afterRetry.rows[0].provider_refund_id).toMatch(/^rfnd_fake_/);
    expect(afterRetry.rows[0].last_error).toBeNull();
    const gatewayRefunds = await ctx.gateway.listPaymentRefunds(booking.gatewayPaymentId);
    expect(gatewayRefunds).toHaveLength(1);
    expect(gatewayRefunds[0]?.id).toBe(afterRetry.rows[0].provider_refund_id);
    // The existing mismatch issue was refreshed, not duplicated.
    expect(await countRows('SELECT count(*)::text AS count FROM reconciliation_issues')).toBe(1);
  });
});

describe('admin retry of failed refunds', () => {
  async function failRefundFor(
    player: Awaited<ReturnType<typeof registerPlayer>>,
    booking: ConfirmedBookingFixture,
  ): Promise<string> {
    const refundId = await cancelForRefund(player.agent, booking.bookingId);
    ctx.gateway.queueFailure(
      'createRefund',
      new GatewayError('Bank account closed', { httpStatus: 400, gatewayCode: 'BAD_REQUEST_ERROR' }),
    );
    const tick = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(tick.failed).toBe(1);
    return refundId;
  }

  it('creates a new PENDING refund with a fresh key, audits it, and runs it to SUCCEEDED', async () => {
    const { player, booking } = await confirmedBooking();
    const admin = await createAdminAgent(ctx);
    const failedId = await failRefundFor(player, booking);

    const retried = await admin.agent
      .post(`/api/v1/admin/refunds/${failedId}/retry`)
      .set('Origin', TEST_ORIGIN);
    expect(retried.status).toBe(202);
    expect(retried.body.data).toMatchObject({
      amountMinor: booking.amountMinor,
      status: 'PENDING',
      reason: 'PLAYER_CANCELLED',
      processedAt: null,
    });
    const newId = retried.body.data.id as string;
    expect(newId).not.toBe(failedId);
    expect(retried.body.data.createdAt).toBeTruthy();

    const rows = await ctx.pool.query(
      `SELECT id, status, amount_minor, reason, idempotency_key, note, requested_by_user_id, provider_refund_id
         FROM refunds ORDER BY created_at, id`,
    );
    expect(rows.rows).toHaveLength(2);
    const oldRow = rows.rows.find((row) => row.id === failedId);
    const newRow = rows.rows.find((row) => row.id === newId);
    expect(oldRow).toMatchObject({ status: 'FAILED', idempotency_key: `player_cancel_${booking.bookingId}` });
    expect(newRow).toMatchObject({
      status: 'PENDING',
      amount_minor: booking.amountMinor,
      reason: 'PLAYER_CANCELLED',
      requested_by_user_id: admin.user.id,
      provider_refund_id: null,
    });
    expect(newRow.idempotency_key).toMatch(new RegExp(`^retry_${failedId}_[0-9a-f-]{36}$`));
    expect(newRow.idempotency_key).toMatch(/^[A-Za-z0-9_-]{10,}$/);
    expect(newRow.note).toBe(`Admin retry of failed refund ${failedId}.`);

    const audit = await ctx.pool.query(
      `SELECT actor_user_id, actor_role, entity_id, metadata FROM audit_logs WHERE action = 'refund.retry_requested'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_user_id: admin.user.id,
      actor_role: 'ADMIN',
      entity_id: newId,
      metadata: {
        refundId: newId,
        previousRefundId: failedId,
        paymentId: booking.paymentId,
        bookingId: booking.bookingId,
        amountMinor: booking.amountMinor,
        reason: 'PLAYER_CANCELLED',
        status: 'PENDING',
      },
    });

    const tick = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(tick).toEqual({ attempted: 1, succeeded: 0, pending: 1, failed: 0, unknown: 0 });
    const processing = await ctx.pool.query('SELECT status, provider_refund_id FROM refunds WHERE id = $1', [newId]);
    expect(processing.rows[0].status).toBe('PROCESSING');
    const providerRefundId = processing.rows[0].provider_refund_id as string;
    expect(providerRefundId).toMatch(/^rfnd_fake_/);

    const processed = refundWebhookEvent({
      eventId: 'evt_retry_refund_processed',
      event: 'refund.processed',
      refundId: providerRefundId,
      paymentId: booking.gatewayPaymentId,
      amountMinor: booking.amountMinor,
    });
    expect((await sendWebhook(ctx, processed)).status).toBe(200);
    const succeeded = await ctx.pool.query('SELECT status, processed_at FROM refunds WHERE id = $1', [newId]);
    expect(succeeded.rows[0].status).toBe('SUCCEEDED');
    expect(succeeded.rows[0].processed_at).not.toBeNull();
    const oldStillFailed = await ctx.pool.query('SELECT status FROM refunds WHERE id = $1', [failedId]);
    expect(oldStillFailed.rows[0].status).toBe('FAILED');

    // Now that a non-failed refund covers the full payment, retrying the old
    // failed row again must be refused by the refund sum invariant.
    const twice = await admin.agent
      .post(`/api/v1/admin/refunds/${failedId}/retry`)
      .set('Origin', TEST_ORIGIN);
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('REFUND_NOT_ALLOWED');
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(2);
  });

  it('rejects retries for non-failed and unknown refunds and requires an admin', async () => {
    const { player, booking } = await confirmedBooking();
    const admin = await createAdminAgent(ctx);
    const owner = await createOwnerAgent(ctx);
    const refundId = await cancelForRefund(player.agent, booking.bookingId);

    const pendingRetry = await admin.agent
      .post(`/api/v1/admin/refunds/${refundId}/retry`)
      .set('Origin', TEST_ORIGIN);
    expect(pendingRetry.status).toBe(422);
    expect(pendingRetry.body.error.code).toBe('REFUND_NOT_RETRYABLE');
    expect(pendingRetry.body.error.details).toEqual({ refundId, status: 'PENDING' });

    await runRefundExecutor(ctx.pool, ctx.gateway);
    const processingRetry = await admin.agent
      .post(`/api/v1/admin/refunds/${refundId}/retry`)
      .set('Origin', TEST_ORIGIN);
    expect(processingRetry.status).toBe(422);
    expect(processingRetry.body.error.details).toEqual({ refundId, status: 'PROCESSING' });

    const unknown = await admin.agent
      .post('/api/v1/admin/refunds/00000000-0000-4000-8000-000000000000/retry')
      .set('Origin', TEST_ORIGIN);
    expect(unknown.status).toBe(404);

    const asPlayer = await player.agent
      .post(`/api/v1/admin/refunds/${refundId}/retry`)
      .set('Origin', TEST_ORIGIN);
    expect(asPlayer.status).toBe(403);
    const asOwner = await owner.agent
      .post(`/api/v1/admin/refunds/${refundId}/retry`)
      .set('Origin', TEST_ORIGIN);
    expect(asOwner.status).toBe(403);

    const invalidId = await admin.agent
      .post('/api/v1/admin/refunds/not-a-uuid/retry')
      .set('Origin', TEST_ORIGIN);
    expect(invalidId.status).toBe(400);
    expect(invalidId.body.error.code).toBe('VALIDATION_ERROR');
  });
});
