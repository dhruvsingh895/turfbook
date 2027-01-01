import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runRefundExecutor } from '../src/services/refund-executor.service';
import { processReconciliationRun } from '../src/services/reconciliation.service';
import {
  createAdminAgent,
  createDemoTestContext,
  createHoldFixture,
  createOwnerAgent,
  createPaymentOrderFor,
  createPublishedTurf,
  expireHoldInDb,
  futureDate,
  newIdempotencyKey,
  registerPlayer,
  resetDemoState,
  slotStartAt,
  TEST_ORIGIN,
  type DemoTestContext,
} from './helpers';

let ctx: DemoTestContext;

beforeAll(() => {
  ctx = createDemoTestContext();
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await resetDemoState(ctx);
});

async function setupTurf(slot = '10:00', startDate = futureDate(7)) {
  const owner = await createOwnerAgent(ctx);
  const turf = await createPublishedTurf(ctx, owner.agent);
  const startAt = slotStartAt(startDate, slot);
  return { owner, turf, startAt };
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const result = await ctx.pool.query<{ count: string }>(sql, params);
  return Number(result.rows[0]?.count ?? 0);
}

describe('simulated demo payment gateway', () => {
  it('creates one deterministic demo order and marks it as simulated', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx, { fullName: 'Asha Rao' });
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);

    const first = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({
      bookingId: hold.bookingId,
      provider: 'demo',
      simulated: true,
      razorpayOrderId: `order_demo_${hold.paymentId}`,
      razorpayKeyId: '',
      amountMinor: hold.amountMinor,
      currency: 'INR',
      prefill: { name: 'Asha Rao', email: player.email },
    });
    expect(first.body.data.holdExpiresAt).toBe(hold.booking.holdExpiresAt);

    const second = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual(first.body.data);

    const row = await ctx.pool.query(
      'SELECT status, provider, provider_order_id FROM payments WHERE id = $1',
      [hold.paymentId],
    );
    expect(row.rows[0]).toEqual({
      status: 'PENDING',
      provider: 'demo',
      provider_order_id: `order_demo_${hold.paymentId}`,
    });
  });

  it('confirms a simulated payment idempotently through the shared capture transaction', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx, { fullName: 'Asha Rao' });
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);

    const confirm = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId });
    expect(confirm.status).toBe(200);
    expect(confirm.body.data).toMatchObject({
      bookingId: hold.bookingId,
      bookingStatus: 'CONFIRMED',
      paymentStatus: 'PAID',
      refund: null,
    });

    const payment = await ctx.pool.query(
      'SELECT status, provider, provider_payment_id, paid_at FROM payments WHERE id = $1',
      [hold.paymentId],
    );
    expect(payment.rows[0]).toMatchObject({
      status: 'PAID',
      provider: 'demo',
      provider_payment_id: `pay_demo_${hold.paymentId}`,
    });
    expect(payment.rows[0].paid_at).not.toBeNull();

    const reservation = await ctx.pool.query(
      'SELECT status, hold_expires_at FROM reservations WHERE id = $1',
      [hold.bookingId],
    );
    expect(reservation.rows[0]).toEqual({ status: 'CONFIRMED', hold_expires_at: null });

    const audit = await ctx.pool.query(
      `SELECT actor_user_id, metadata->>'source' AS source
         FROM audit_logs
        WHERE action = 'booking.confirmed' AND entity_id = $1`,
      [hold.bookingId],
    );
    expect(audit.rows).toEqual([{ actor_user_id: player.user.id, source: 'demo' }]);
    expect(
      await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'booking_confirmed'`),
    ).toBe(1);

    const gatewayPayment = await ctx.gateway.fetchPayment(`pay_demo_${hold.paymentId}`);
    expect(gatewayPayment).toMatchObject({
      id: `pay_demo_${hold.paymentId}`,
      orderId: order.razorpayOrderId,
      amountMinor: hold.amountMinor,
      currency: 'INR',
      status: 'captured',
    });
    const orderPayments = await ctx.gateway.listOrderPayments(order.razorpayOrderId);
    expect(orderPayments.map((item) => item.id)).toEqual([`pay_demo_${hold.paymentId}`]);

    // A repeated confirm (double click / retry) is a strict no-op.
    const again = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({
      bookingId: hold.bookingId,
      bookingStatus: 'CONFIRMED',
      paymentStatus: 'PAID',
      refund: null,
    });
    expect(
      await countRows(
        `SELECT count(*)::text AS count FROM audit_logs WHERE action = 'booking.confirmed' AND entity_id = $1`,
        [hold.bookingId],
      ),
    ).toBe(1);
    expect(
      await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'booking_confirmed'`),
    ).toBe(1);
  });

  it('rejects foreign, unknown, non-demo, malformed, and unauthenticated confirmations', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const other = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);

    const foreign = await other.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId });
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe('NOT_FOUND');

    const unknown = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: 'order_demo_00000000-0000-4000-8000-000000000000' });
    expect(unknown.status).toBe(404);

    const missing = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({});
    expect(missing.status).toBe(400);
    const extra = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId, extra: true });
    expect(extra.status).toBe(400);

    const anonymous = await request(ctx.app)
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId });
    expect(anonymous.status).toBe(401);

    // The Razorpay verification endpoint is disabled while demo mode is active.
    const verify = await player.agent
      .post('/api/v1/payments/razorpay/verify')
      .set('Origin', TEST_ORIGIN)
      .send({
        razorpayOrderId: order.razorpayOrderId,
        razorpayPaymentId: `pay_demo_${hold.paymentId}`,
        razorpaySignature: 'not-a-real-signature',
      });
    expect(verify.status).toBe(404);
    expect(verify.body.error.code).toBe('NOT_FOUND');

    // Even a row with a fake/razorpay provider order id cannot use demo confirm.
    const secondStart = slotStartAt(futureDate(7), '11:00');
    const otherHold = await createHoldFixture(ctx, player.agent, turf.id, secondStart);
    await ctx.pool.query(
      `UPDATE payments SET status = 'PENDING', provider = 'razorpay', provider_order_id = $2 WHERE id = $1`,
      [otherHold.paymentId, 'order_fake_manual'],
    );
    const nonDemo = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: 'order_fake_manual' });
    expect(nonDemo.status).toBe(404);

    const untouched = await ctx.pool.query(
      'SELECT status, provider_payment_id FROM payments WHERE id = $1',
      [hold.paymentId],
    );
    expect(untouched.rows[0]).toEqual({ status: 'PENDING', provider_payment_id: null });
  });

  it('turns a demo confirmation after hold expiry into UNALLOCATED with a refund settled by the executor', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    await expireHoldInDb(ctx, hold.bookingId);

    const confirm = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId });
    expect(confirm.status).toBe(200);
    expect(confirm.body.data).toMatchObject({
      bookingId: hold.bookingId,
      bookingStatus: 'EXPIRED',
      paymentStatus: 'UNALLOCATED',
      refund: { amountMinor: hold.amountMinor, status: 'PENDING', reason: 'LATE_PAYMENT' },
    });
    const refundId = confirm.body.data.refund.id as string;

    const booking = await ctx.pool.query('SELECT status, hold_expires_at FROM reservations WHERE id = $1', [
      hold.bookingId,
    ]);
    expect(booking.rows[0]).toEqual({ status: 'EXPIRED', hold_expires_at: null });
    const payment = await ctx.pool.query(
      'SELECT status, provider_payment_id, closed_at FROM payments WHERE id = $1',
      [hold.paymentId],
    );
    expect(payment.rows[0]).toEqual({
      status: 'UNALLOCATED',
      provider_payment_id: `pay_demo_${hold.paymentId}`,
      closed_at: null,
    });

    const executed = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(executed).toEqual({ attempted: 1, succeeded: 1, pending: 0, failed: 0, unknown: 0 });

    const refund = await ctx.pool.query(
      'SELECT status, provider_refund_id, processed_at, last_error FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(refund.rows[0]).toMatchObject({
      status: 'SUCCEEDED',
      provider_refund_id: `rfnd_demo_${refundId}`,
      last_error: null,
    });
    expect(refund.rows[0].processed_at).not.toBeNull();

    const fetched = await ctx.gateway.fetchRefund(`rfnd_demo_${refundId}`);
    expect(fetched).toMatchObject({
      id: `rfnd_demo_${refundId}`,
      paymentId: `pay_demo_${hold.paymentId}`,
      amountMinor: hold.amountMinor,
      currency: 'INR',
      status: 'processed',
    });

    const again = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(again).toEqual({ attempted: 0, succeeded: 0, pending: 0, failed: 0, unknown: 0 });

    const duplicateConfirm = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId });
    expect(duplicateConfirm.status).toBe(200);
    expect(duplicateConfirm.body.data).toMatchObject({
      bookingStatus: 'EXPIRED',
      paymentStatus: 'UNALLOCATED',
    });
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(1);
  });

  it('settles a player cancellation refund through the demo gateway and lists it for reconciliation', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const confirmed = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId });
    expect(confirmed.status).toBe(200);

    const cancelled = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.refund).toMatchObject({
      amountMinor: hold.amountMinor,
      status: 'PENDING',
      reason: 'PLAYER_CANCELLED',
    });
    const refundId = cancelled.body.data.refund.id as string;

    const executed = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(executed).toEqual({ attempted: 1, succeeded: 1, pending: 0, failed: 0, unknown: 0 });

    const list = await ctx.gateway.listPaymentRefunds(`pay_demo_${hold.paymentId}`);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: `rfnd_demo_${refundId}`,
      paymentId: `pay_demo_${hold.paymentId}`,
      amountMinor: hold.amountMinor,
      currency: 'INR',
      status: 'processed',
    });
    const fetched = await ctx.gateway.fetchRefund(`rfnd_demo_${refundId}`);
    expect(fetched).toMatchObject({ id: `rfnd_demo_${refundId}`, status: 'processed' });
  });

  it('runs admin reconciliation with provider demo and reports zero issues for settled demo traffic', async () => {
    const { turf, startAt } = await setupTurf();
    const admin = await createAdminAgent(ctx);
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const confirmed = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId });
    expect(confirmed.status).toBe(200);
    const cancelled = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancelled.status).toBe(200);
    const executed = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(executed).toEqual({ attempted: 1, succeeded: 1, pending: 0, failed: 0, unknown: 0 });

    const created = await admin.agent
      .post('/api/v1/admin/reconciliation/runs')
      .set('Origin', TEST_ORIGIN);
    expect(created.status).toBe(202);
    const runId = created.body.data.runId as string;

    const running = await admin.agent
      .get(`/api/v1/admin/reconciliation/runs/${runId}`)
      .set('Origin', TEST_ORIGIN);
    expect(running.status).toBe(200);
    expect(running.body.data).toMatchObject({ id: runId, provider: 'demo', status: 'RUNNING' });

    const completed = await processReconciliationRun(ctx.pool, ctx.gateway, runId);
    expect(completed).toMatchObject({
      id: runId,
      provider: 'demo',
      status: 'COMPLETED',
      paymentsChecked: 1,
      refundsChecked: 1,
      issuesFound: 0,
      errorMessage: null,
    });
    expect(completed?.finishedAt).not.toBeNull();
    expect(await countRows('SELECT count(*)::text AS count FROM reconciliation_issues')).toBe(0);

    const done = await admin.agent
      .get(`/api/v1/admin/reconciliation/runs/${runId}`)
      .set('Origin', TEST_ORIGIN);
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({
      id: runId,
      provider: 'demo',
      status: 'COMPLETED',
      issuesFound: 0,
    });
  });
});
