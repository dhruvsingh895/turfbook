import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GatewayError } from '../src/services/payment-gateway';
import {
  captureAndVerifyPayment,
  checkoutSignature,
  createConfirmedBooking,
  createHoldFixture,
  createOwnerAgent,
  createPaymentOrderFor,
  createPublishedTurf,
  createTestContext,
  expireHoldInDb,
  futureDate,
  registerPlayer,
  resetState,
  sendWebhook,
  slotStartAt,
  TEST_ORIGIN,
  TEST_RAZORPAY_KEY_ID,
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

describe('POST /bookings/:id/payment-order', () => {
  it('creates one Razorpay order and repeats it for a PENDING payment', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx, { fullName: 'Asha Rao' });
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);

    const first = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({
      bookingId: hold.bookingId,
      razorpayKeyId: TEST_RAZORPAY_KEY_ID,
      amountMinor: hold.amountMinor,
      currency: 'INR',
      prefill: { name: 'Asha Rao', email: player.email },
    });
    expect(first.body.data.holdExpiresAt).toBe(hold.booking.holdExpiresAt);
    expect(first.body.data.razorpayOrderId).toMatch(/^order_fake_/);
    expect(ctx.gateway.calls('createOrder')).toBe(1);

    const second = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(second.status).toBe(200);
    expect(second.body.data.razorpayOrderId).toBe(first.body.data.razorpayOrderId);
    expect(ctx.gateway.calls('createOrder')).toBe(1);

    const row = await ctx.pool.query('SELECT status, provider_order_id FROM payments WHERE id = $1', [hold.paymentId]);
    expect(row.rows[0]).toMatchObject({ status: 'PENDING', provider_order_id: first.body.data.razorpayOrderId });
  });

  it('leaves the payment CREATED on a gateway error and succeeds on retry', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);

    ctx.gateway.queueFailure('createOrder', new GatewayError('gateway down', { httpStatus: 503 }));
    const failed = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(failed.status).toBe(502);
    expect(failed.body.error.code).toBe('PAYMENT_GATEWAY_ERROR');
    expect(failed.body.error.details).toEqual({ retryable: true });

    const afterFailure = await ctx.pool.query('SELECT status, provider_order_id FROM payments WHERE id = $1', [
      hold.paymentId,
    ]);
    expect(afterFailure.rows[0]).toEqual({ status: 'CREATED', provider_order_id: null });

    const retry = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(retry.status).toBe(200);
    expect(retry.body.data.razorpayOrderId).toBeTruthy();
    expect(ctx.gateway.calls('createOrder')).toBe(2);
  });

  it('hides other players bookings and rejects expired, paid, and unknown bookings', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const other = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);

    const foreign = await other.agent
      .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(foreign.status).toBe(404);

    const unknown = await player.agent
      .post('/api/v1/bookings/00000000-0000-4000-8000-000000000000/payment-order')
      .set('Origin', TEST_ORIGIN);
    expect(unknown.status).toBe(404);

    await expireHoldInDb(ctx, hold.bookingId);
    const expired = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(expired.status).toBe(409);
    expect(expired.body.error.code).toBe('HOLD_EXPIRED');

    const secondStart = slotStartAt(futureDate(7), '11:00');
    const confirmed = await createConfirmedBooking(ctx, player.agent, turf.id, secondStart);
    const alreadyPaid = await player.agent
      .post(`/api/v1/bookings/${confirmed.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(alreadyPaid.status).toBe(409);
    expect(alreadyPaid.body.error.code).toBe('ALREADY_PROCESSED');
    expect(alreadyPaid.body.error.details).toMatchObject({
      bookingId: confirmed.bookingId,
      bookingStatus: 'CONFIRMED',
      paymentStatus: 'PAID',
    });
    expect(ctx.gateway.calls('createOrder')).toBe(1);
  });

  it('rate limits payment-order creation to 20 per minute per user', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);

    for (let index = 0; index < 20; index += 1) {
      const res = await player.agent
        .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
        .set('Origin', TEST_ORIGIN);
      expect(res.status).toBe(200);
    }
    const limited = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/payment-order`)
      .set('Origin', TEST_ORIGIN);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('POST /payments/razorpay/verify', () => {
  it('confirms a captured payment once and is idempotent on repeats and double clicks', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const gatewayPayment = ctx.gateway.captureOrder(order.razorpayOrderId);
    const body = {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: gatewayPayment.id,
      razorpaySignature: checkoutSignature(order.razorpayOrderId, gatewayPayment.id),
    };

    const [first, second] = await Promise.all([
      player.agent.post('/api/v1/payments/razorpay/verify').set('Origin', TEST_ORIGIN).send(body),
      player.agent.post('/api/v1/payments/razorpay/verify').set('Origin', TEST_ORIGIN).send(body),
    ]);
    for (const res of [first, second]) {
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        bookingId: hold.bookingId,
        bookingStatus: 'CONFIRMED',
        paymentStatus: 'PAID',
        refund: null,
      });
    }

    const booking = await ctx.pool.query('SELECT status, hold_expires_at FROM reservations WHERE id = $1', [
      hold.bookingId,
    ]);
    expect(booking.rows[0]).toEqual({ status: 'CONFIRMED', hold_expires_at: null });
    const payment = await ctx.pool.query(
      'SELECT status, provider_payment_id, paid_at FROM payments WHERE id = $1',
      [hold.paymentId],
    );
    expect(payment.rows[0].status).toBe('PAID');
    expect(payment.rows[0].provider_payment_id).toBe(gatewayPayment.id);
    expect(payment.rows[0].paid_at).not.toBeNull();
    expect(
      await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'booking_confirmed'`),
    ).toBe(1);
    expect(
      await countRows(`SELECT count(*)::text AS count FROM audit_logs WHERE action = 'booking.confirmed'`),
    ).toBe(1);

    const repeat = await player.agent.post('/api/v1/payments/razorpay/verify').set('Origin', TEST_ORIGIN).send(body);
    expect(repeat.status).toBe(200);
    expect(repeat.body.data.bookingStatus).toBe('CONFIRMED');
    expect(
      await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'booking_confirmed'`),
    ).toBe(1);
  });

  it('rejects a bad signature, a foreign order, and an unknown gateway payment without changing state', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const other = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const gatewayPayment = ctx.gateway.captureOrder(order.razorpayOrderId);
    const signature = checkoutSignature(order.razorpayOrderId, gatewayPayment.id);

    const badSig = await player.agent
      .post('/api/v1/payments/razorpay/verify')
      .set('Origin', TEST_ORIGIN)
      .send({
        razorpayOrderId: order.razorpayOrderId,
        razorpayPaymentId: gatewayPayment.id,
        razorpaySignature: 'a'.repeat(64),
      });
    expect(badSig.status).toBe(400);
    expect(badSig.body.error.code).toBe('PAYMENT_NOT_VERIFIED');

    const foreign = await other.agent
      .post('/api/v1/payments/razorpay/verify')
      .set('Origin', TEST_ORIGIN)
      .send({
        razorpayOrderId: order.razorpayOrderId,
        razorpayPaymentId: gatewayPayment.id,
        razorpaySignature: signature,
      });
    expect(foreign.status).toBe(404);

    const unknownOrder = await player.agent
      .post('/api/v1/payments/razorpay/verify')
      .set('Origin', TEST_ORIGIN)
      .send({
        razorpayOrderId: 'order_does_not_exist',
        razorpayPaymentId: gatewayPayment.id,
        razorpaySignature: signature,
      });
    expect(unknownOrder.status).toBe(404);

    const unknownPayment = await player.agent
      .post('/api/v1/payments/razorpay/verify')
      .set('Origin', TEST_ORIGIN)
      .send({
        razorpayOrderId: order.razorpayOrderId,
        razorpayPaymentId: 'pay_missing',
        razorpaySignature: checkoutSignature(order.razorpayOrderId, 'pay_missing'),
      });
    expect(unknownPayment.status).toBe(400);
    expect(unknownPayment.body.error.code).toBe('PAYMENT_NOT_VERIFIED');

    const extraField = await player.agent
      .post('/api/v1/payments/razorpay/verify')
      .set('Origin', TEST_ORIGIN)
      .send({ razorpayOrderId: order.razorpayOrderId, razorpayPaymentId: gatewayPayment.id, razorpaySignature: signature, extra: true });
    expect(extraField.status).toBe(400);
    expect(extraField.body.error.code).toBe('VALIDATION_ERROR');

    const booking = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(booking.rows[0].status).toBe('HELD');
    const payment = await ctx.pool.query('SELECT status FROM payments WHERE id = $1', [hold.paymentId]);
    expect(payment.rows[0].status).toBe('PENDING');
    expect(await countRows(`SELECT count(*)::text AS count FROM reconciliation_issues`)).toBe(0);
  });

  it('returns 202 for an uncaptured payment and keeps the hold payable', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const pending = ctx.gateway.recordPayment({
      orderId: order.razorpayOrderId,
      amountMinor: hold.amountMinor,
      status: 'created',
      capturedAt: null,
    });

    const res = await player.agent
      .post('/api/v1/payments/razorpay/verify')
      .set('Origin', TEST_ORIGIN)
      .send({
        razorpayOrderId: order.razorpayOrderId,
        razorpayPaymentId: pending.id,
        razorpaySignature: checkoutSignature(order.razorpayOrderId, pending.id),
      });
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual({
      bookingId: hold.bookingId,
      bookingStatus: 'HELD',
      paymentStatus: 'PENDING',
      refund: null,
    });
    const booking = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(booking.rows[0].status).toBe('HELD');

    // A later captured payment on the same order still confirms the booking.
    const verified = await captureAndVerifyPayment(ctx, player.agent, order.razorpayOrderId);
    expect(verified.res.status).toBe(200);
    expect(verified.res.body.data.bookingStatus).toBe('CONFIRMED');
  });

  it('refuses an amount mismatch, records an open issue, and never confirms', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const wrongAmount = ctx.gateway.captureOrder(order.razorpayOrderId, { amountMinor: hold.amountMinor - 100 });

    const res = await player.agent
      .post('/api/v1/payments/razorpay/verify')
      .set('Origin', TEST_ORIGIN)
      .send({
        razorpayOrderId: order.razorpayOrderId,
        razorpayPaymentId: wrongAmount.id,
        razorpaySignature: checkoutSignature(order.razorpayOrderId, wrongAmount.id),
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('PAYMENT_NOT_VERIFIED');

    const booking = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(booking.rows[0].status).toBe('HELD');
    const payment = await ctx.pool.query('SELECT status, provider_payment_id FROM payments WHERE id = $1', [
      hold.paymentId,
    ]);
    expect(payment.rows[0]).toEqual({ status: 'PENDING', provider_payment_id: null });

    const issue = await ctx.pool.query('SELECT type, provider_ref, status, payment_id FROM reconciliation_issues');
    expect(issue.rows).toEqual([
      {
        type: 'AMOUNT_MISMATCH',
        provider_ref: wrongAmount.id,
        status: 'OPEN',
        payment_id: hold.paymentId,
      },
    ]);
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'booking_confirmed'`)).toBe(0);
  });

  it('turns a late capture after hold expiry into UNALLOCATED with one full LATE_PAYMENT refund', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    await expireHoldInDb(ctx, hold.bookingId);

    const { res } = await captureAndVerifyPayment(ctx, player.agent, order.razorpayOrderId);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      bookingId: hold.bookingId,
      bookingStatus: 'EXPIRED',
      paymentStatus: 'UNALLOCATED',
      refund: { amountMinor: hold.amountMinor, status: 'PENDING', reason: 'LATE_PAYMENT' },
    });
    expect(res.body.data.refund.id).toBeTruthy();

    const booking = await ctx.pool.query('SELECT status, hold_expires_at FROM reservations WHERE id = $1', [
      hold.bookingId,
    ]);
    expect(booking.rows[0]).toEqual({ status: 'EXPIRED', hold_expires_at: null });
    const payment = await ctx.pool.query('SELECT status, closed_at FROM payments WHERE id = $1', [hold.paymentId]);
    expect(payment.rows[0]).toEqual({ status: 'UNALLOCATED', closed_at: null });
    const refund = await ctx.pool.query(
      'SELECT id, payment_id, amount_minor, reason, status, idempotency_key FROM refunds',
    );
    expect(refund.rows).toHaveLength(1);
    expect(refund.rows[0]).toMatchObject({
      payment_id: hold.paymentId,
      amount_minor: hold.amountMinor,
      reason: 'LATE_PAYMENT',
      status: 'PENDING',
      idempotency_key: `late_capture_${hold.paymentId}`,
    });

    const outbox = await ctx.pool.query('SELECT topic, dedupe_key FROM outbox_messages ORDER BY topic');
    expect(outbox.rows.map((row) => row.topic)).toEqual(['payment_unallocated']);
    const audits = await ctx.pool.query(
      `SELECT action FROM audit_logs WHERE action IN ('payment.unallocated', 'refund.created') ORDER BY action`,
    );
    expect(audits.rows.map((row) => row.action)).toEqual(['payment.unallocated', 'refund.created']);

    // A webhook for the same payment afterwards is a strict duplicate no-op.
    const hook = await sendWebhook(
      ctx,
      {
        id: 'evt_duplicate_after_verify',
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: res.body.data.refund ? (await ctx.pool.query('SELECT provider_payment_id FROM payments WHERE id = $1', [hold.paymentId])).rows[0].provider_payment_id : '',
              order_id: order.razorpayOrderId,
              amount: hold.amountMinor,
              currency: 'INR',
              status: 'captured',
              created_at: Math.floor(Date.now() / 1000),
              captured_at: Math.floor(Date.now() / 1000),
            },
          },
        },
      },
    );
    expect(hook.status).toBe(200);
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(1);
  });

  it('keeps the demo confirm route disabled when a non-demo gateway is configured', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);

    const res = await player.agent
      .post('/api/v1/payments/demo/confirm')
      .set('Origin', TEST_ORIGIN)
      .send({ orderId: order.razorpayOrderId });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');

    const payment = await ctx.pool.query(
      'SELECT status, provider, provider_payment_id FROM payments WHERE id = $1',
      [hold.paymentId],
    );
    expect(payment.rows[0]).toEqual({
      status: 'PENDING',
      provider: 'razorpay',
      provider_payment_id: null,
    });
  });
});
