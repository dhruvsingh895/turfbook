import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runRefundExecutor } from '../src/services/refund-executor.service';
import {
  createConfirmedBooking,
  createHoldFixture,
  createOwnerAgent,
  createPaymentOrderFor,
  createPublishedTurf,
  createTestContext,
  expireHoldInDb,
  futureDate,
  newIdempotencyKey,
  paymentWebhookEvent,
  refundWebhookEvent,
  registerPlayer,
  resetState,
  sendWebhook,
  slotStartAt,
  TEST_ORIGIN,
  TEST_RAZORPAY_WEBHOOK_SECRET,
  type TestContext,
} from './helpers';
import { GatewayError } from '../src/services/payment-gateway';
import { hmacSha256Hex } from '../src/services/payment-signatures';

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
  return { owner, turf, startAt: slotStartAt(startDate, slot) };
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const result = await ctx.pool.query<{ count: string }>(sql, params);
  return Number(result.rows[0]?.count ?? 0);
}

describe('POST /api/v1/webhooks/razorpay security and inbox', () => {
  it('rejects missing or invalid signatures before writing anything', async () => {
    const payload = paymentWebhookEvent({
      eventId: 'evt_bad_sig',
      orderId: 'order_x',
      paymentId: 'pay_x',
      amountMinor: 100000,
    });

    const missing = await sendWebhook(ctx, payload, { signature: null });
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const wrong = await sendWebhook(ctx, payload, { signature: 'b'.repeat(64) });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const malformed = await sendWebhook(ctx, 'not json', { signature: 'c'.repeat(64) });
    expect(malformed.status).toBe(401);

    expect(await countRows('SELECT count(*)::text AS count FROM webhook_events')).toBe(0);
  });

  it('verifies the signature over the exact raw bytes', async () => {
    const payload = paymentWebhookEvent({
      eventId: 'evt_raw_bytes',
      orderId: 'order_x',
      paymentId: 'pay_x',
      amountMinor: 100000,
    });
    const pretty = JSON.stringify(payload, null, 2);
    const signatureOverMinified = hmacSha256Hex(TEST_RAZORPAY_WEBHOOK_SECRET, JSON.stringify(payload));

    const rejected = await sendWebhook(ctx, pretty, { signature: signatureOverMinified });
    expect(rejected.status).toBe(401);

    const accepted = await sendWebhook(ctx, payload);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ received: true });
  });

  it('rejects a structurally invalid event with a valid signature and stores nothing', async () => {
    const noId = await sendWebhook(ctx, { event: 'payment.captured', payload: {} });
    expect(noId.status).toBe(400);
    expect(noId.body.error.code).toBe('VALIDATION_ERROR');

    const noEvent = await sendWebhook(ctx, { id: 'evt_no_event', payload: {} });
    expect(noEvent.status).toBe(400);
    expect(noEvent.body.error.code).toBe('VALIDATION_ERROR');

    expect(await countRows('SELECT count(*)::text AS count FROM webhook_events')).toBe(0);
  });

  it('stores unknown event types once as IGNORED and acknowledges duplicates', async () => {
    const event = { id: 'evt_unknown_type', event: 'subscription.charged', payload: { subscription: { entity: { id: 'sub_1' } } } };
    const first = await sendWebhook(ctx, event);
    expect(first.status).toBe(200);
    const second = await sendWebhook(ctx, event);
    expect(second.status).toBe(200);

    const rows = await ctx.pool.query(
      'SELECT provider, provider_event_id, event_type, status, attempts FROM webhook_events',
    );
    expect(rows.rows).toEqual([
      {
        provider: 'razorpay',
        provider_event_id: 'evt_unknown_type',
        event_type: 'subscription.charged',
        status: 'IGNORED',
        attempts: 1,
      },
    ]);
  });

  it('stores the event id from the header when the payload has none', async () => {
    const event = { event: 'unknown.headerless', payload: {} };
    const res = await sendWebhook(ctx, event, { eventIdHeader: 'evt_from_header' });
    expect(res.status).toBe(200);
    const rows = await ctx.pool.query('SELECT provider_event_id, status FROM webhook_events');
    expect(rows.rows).toEqual([{ provider_event_id: 'evt_from_header', status: 'IGNORED' }]);
  });
});

describe('payment webhooks and applyCapture', () => {
  it('confirms a hold on payment.captured and ignores duplicate order.paid deliveries', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const gatewayPayment = ctx.gateway.captureOrder(order.razorpayOrderId);

    const captured = paymentWebhookEvent({
      eventId: 'evt_captured_1',
      orderId: order.razorpayOrderId,
      paymentId: gatewayPayment.id,
      amountMinor: hold.amountMinor,
      capturedAt: gatewayPayment.capturedAt ?? new Date(),
    });
    const first = await sendWebhook(ctx, captured);
    expect(first.status).toBe(200);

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
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'booking_confirmed'`)).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM audit_logs WHERE action = 'booking.confirmed'`)).toBe(1);

    // Exact redelivery of the same event is acknowledged without reprocessing.
    const duplicate = await sendWebhook(ctx, captured);
    expect(duplicate.status).toBe(200);

    // The companion order.paid event with a new event id is also idempotent.
    const orderPaid = paymentWebhookEvent({
      eventId: 'evt_order_paid_1',
      orderId: order.razorpayOrderId,
      paymentId: gatewayPayment.id,
      amountMinor: hold.amountMinor,
      orderPaid: true,
    });
    const companion = await sendWebhook(ctx, orderPaid);
    expect(companion.status).toBe(200);

    const events = await ctx.pool.query(
      'SELECT provider_event_id, status, attempts FROM webhook_events ORDER BY provider_event_id',
    );
    expect(events.rows).toEqual([
      { provider_event_id: 'evt_captured_1', status: 'PROCESSED', attempts: 1 },
      { provider_event_id: 'evt_order_paid_1', status: 'PROCESSED', attempts: 1 },
    ]);
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'booking_confirmed'`)).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM audit_logs WHERE action = 'booking.confirmed'`)).toBe(1);
  });

  it('confirms on order.paid even when the payment entity is missing by querying the gateway', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const gatewayPayment = ctx.gateway.captureOrder(order.razorpayOrderId);

    const orderPaid = {
      id: 'evt_order_paid_no_payment',
      event: 'order.paid',
      payload: {
        order: {
          entity: { id: order.razorpayOrderId, amount: hold.amountMinor, currency: 'INR', status: 'paid' },
        },
      },
    };
    const res = await sendWebhook(ctx, orderPaid);
    expect(res.status).toBe(200);
    const payment = await ctx.pool.query('SELECT status, provider_payment_id FROM payments WHERE id = $1', [
      hold.paymentId,
    ]);
    expect(payment.rows[0]).toEqual({ status: 'PAID', provider_payment_id: gatewayPayment.id });
    expect(ctx.gateway.calls('listOrderPayments')).toBe(1);
  });

  it('records a processing failure as FAILED with 500 and processes the redelivery exactly once', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const gatewayPayment = ctx.gateway.captureOrder(order.razorpayOrderId);

    const orderPaid = {
      id: 'evt_order_paid_retry_1',
      event: 'order.paid',
      payload: {
        order: {
          entity: { id: order.razorpayOrderId, amount: hold.amountMinor, currency: 'INR', status: 'paid' },
        },
      },
    };
    ctx.gateway.queueFailure('listOrderPayments', new GatewayError('Gateway unavailable', { httpStatus: 503 }));
    const failed = await sendWebhook(ctx, orderPaid);
    expect(failed.status).toBe(500);
    expect(failed.body.error.code).toBe('INTERNAL_ERROR');

    const afterFailure = await ctx.pool.query(
      'SELECT status, attempts, last_error FROM webhook_events WHERE provider_event_id = $1',
      ['evt_order_paid_retry_1'],
    );
    expect(afterFailure.rows[0]).toEqual({ status: 'FAILED', attempts: 1, last_error: 'Gateway unavailable' });
    const bookingAfterFailure = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(bookingAfterFailure.rows[0].status).toBe('HELD');
    const paymentAfterFailure = await ctx.pool.query('SELECT status FROM payments WHERE id = $1', [hold.paymentId]);
    expect(paymentAfterFailure.rows[0].status).toBe('PENDING');

    // Razorpay redelivers the same event; the stored FAILED row is reclaimed and completed.
    const retried = await sendWebhook(ctx, orderPaid);
    expect(retried.status).toBe(200);
    const afterRetry = await ctx.pool.query(
      'SELECT status, attempts, last_error, processed_at FROM webhook_events WHERE provider_event_id = $1',
      ['evt_order_paid_retry_1'],
    );
    expect(afterRetry.rows[0].status).toBe('PROCESSED');
    expect(afterRetry.rows[0].attempts).toBe(2);
    expect(afterRetry.rows[0].last_error).toBeNull();
    expect(afterRetry.rows[0].processed_at).not.toBeNull();
    const bookingAfterRetry = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(bookingAfterRetry.rows[0].status).toBe('CONFIRMED');
    const paymentAfterRetry = await ctx.pool.query('SELECT status, provider_payment_id FROM payments WHERE id = $1', [
      hold.paymentId,
    ]);
    expect(paymentAfterRetry.rows[0]).toEqual({ status: 'PAID', provider_payment_id: gatewayPayment.id });
    expect(await countRows(`SELECT count(*)::text AS count FROM webhook_events`)).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'booking_confirmed'`)).toBe(1);

    // The next duplicate delivery is acknowledged with no further attempts.
    const duplicate = await sendWebhook(ctx, orderPaid);
    expect(duplicate.status).toBe(200);
    const attempts = await ctx.pool.query(
      'SELECT attempts FROM webhook_events WHERE provider_event_id = $1',
      ['evt_order_paid_retry_1'],
    );
    expect(attempts.rows[0].attempts).toBe(2);
  });

  it('records payment.failed without releasing the hold or closing the payment', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);

    const failed = {
      id: 'evt_payment_failed_1',
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_failed_attempt',
            order_id: order.razorpayOrderId,
            amount: hold.amountMinor,
            currency: 'INR',
            status: 'failed',
            error_code: 'BAD_REQUEST_ERROR',
            error_description: 'Insufficient funds',
          },
        },
      },
    };
    const res = await sendWebhook(ctx, failed);
    expect(res.status).toBe(200);

    const payment = await ctx.pool.query(
      'SELECT status, last_failure_code, last_failure_reason FROM payments WHERE id = $1',
      [hold.paymentId],
    );
    expect(payment.rows[0]).toEqual({
      status: 'PENDING',
      last_failure_code: 'BAD_REQUEST_ERROR',
      last_failure_reason: 'Insufficient funds',
    });
    const booking = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(booking.rows[0].status).toBe('HELD');
    const event = await ctx.pool.query('SELECT status FROM webhook_events WHERE provider_event_id = $1', [
      'evt_payment_failed_1',
    ]);
    expect(event.rows[0].status).toBe('PROCESSED');
  });

  it('never confirms an unknown order or a mismatched amount and opens deduplicated issues', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);

    const unknownOrder = paymentWebhookEvent({
      eventId: 'evt_unknown_order_1',
      orderId: 'order_unknown',
      paymentId: 'pay_unknown',
      amountMinor: 100000,
    });
    expect((await sendWebhook(ctx, unknownOrder)).status).toBe(200);

    const wrongAmount1 = paymentWebhookEvent({
      eventId: 'evt_amount_mismatch_1',
      orderId: order.razorpayOrderId,
      paymentId: 'pay_wrong_amount',
      amountMinor: hold.amountMinor - 1,
    });
    expect((await sendWebhook(ctx, wrongAmount1)).status).toBe(200);

    const wrongAmount2 = paymentWebhookEvent({
      eventId: 'evt_amount_mismatch_2',
      orderId: order.razorpayOrderId,
      paymentId: 'pay_wrong_amount',
      amountMinor: hold.amountMinor - 2,
    });
    expect((await sendWebhook(ctx, wrongAmount2)).status).toBe(200);

    const booking = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(booking.rows[0].status).toBe('HELD');
    const payment = await ctx.pool.query('SELECT status, provider_payment_id FROM payments WHERE id = $1', [
      hold.paymentId,
    ]);
    expect(payment.rows[0]).toEqual({ status: 'PENDING', provider_payment_id: null });

    const issues = await ctx.pool.query(
      'SELECT type, provider_ref, payment_id, status FROM reconciliation_issues ORDER BY type::text',
    );
    expect(issues.rows).toEqual([
      { type: 'AMOUNT_MISMATCH', provider_ref: 'pay_wrong_amount', payment_id: hold.paymentId, status: 'OPEN' },
      { type: 'MISSING_LOCAL_PAYMENT', provider_ref: 'pay_unknown', payment_id: null, status: 'OPEN' },
    ]);
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'booking_confirmed'`)).toBe(0);
  });

  it('expires a stale hold on a late capture, refunds it in full, and offers the slot to the next waiter', async () => {
    const { turf, startAt } = await setupTurf();
    const holder = await registerPlayer(ctx);
    const waiter = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, holder.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(holder.agent, hold.bookingId);

    const joined = await waiter.agent
      .post('/api/v1/waitlist')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ turfId: turf.id, startAt });
    expect(joined.status).toBe(201);

    await expireHoldInDb(ctx, hold.bookingId);
    const gatewayPayment = ctx.gateway.captureOrder(order.razorpayOrderId);
    const late = paymentWebhookEvent({
      eventId: 'evt_late_capture_1',
      orderId: order.razorpayOrderId,
      paymentId: gatewayPayment.id,
      amountMinor: hold.amountMinor,
    });
    expect((await sendWebhook(ctx, late)).status).toBe(200);

    const reservation = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(reservation.rows[0].status).toBe('EXPIRED');
    const payment = await ctx.pool.query('SELECT status FROM payments WHERE id = $1', [hold.paymentId]);
    expect(payment.rows[0].status).toBe('UNALLOCATED');
    const refund = await ctx.pool.query('SELECT reason, amount_minor, status FROM refunds');
    expect(refund.rows).toEqual([{ reason: 'LATE_PAYMENT', amount_minor: hold.amountMinor, status: 'PENDING' }]);

    const entry = await ctx.pool.query(
      'SELECT status, offer_reservation_id, offer_expires_at FROM waitlist_entries WHERE player_id = $1',
      [waiter.user.id],
    );
    expect(entry.rows[0].status).toBe('OFFERED');
    expect(entry.rows[0].offer_reservation_id).toBeTruthy();
    expect(entry.rows[0].offer_expires_at).not.toBeNull();
    const offer = await ctx.pool.query('SELECT status, player_id, start_at, end_at FROM reservations WHERE id = $1', [
      entry.rows[0].offer_reservation_id,
    ]);
    expect(offer.rows[0]).toMatchObject({
      status: 'HELD',
      player_id: waiter.user.id,
      start_at: new Date(startAt),
    });
  });
});

describe('refund webhooks', () => {
  it('marks a processing refund SUCCEEDED on refund.processed and is idempotent', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);
    const cancelKey = newIdempotencyKey();
    const cancelled = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', cancelKey);
    expect(cancelled.status).toBe(200);
    const refundId = cancelled.body.data.refund.id as string;

    const tick = await runRefundExecutor(ctx.pool, ctx.gateway);
    expect(tick).toMatchObject({ attempted: 1, pending: 1 });
    const processing = await ctx.pool.query('SELECT status, provider_refund_id FROM refunds WHERE id = $1', [refundId]);
    expect(processing.rows[0].status).toBe('PROCESSING');
    const providerRefundId = processing.rows[0].provider_refund_id as string;
    expect(providerRefundId).toMatch(/^rfnd_fake_/);

    const event = refundWebhookEvent({
      eventId: 'evt_refund_processed_1',
      event: 'refund.processed',
      refundId: providerRefundId,
      paymentId: booking.gatewayPaymentId,
      amountMinor: booking.amountMinor,
    });
    expect((await sendWebhook(ctx, event)).status).toBe(200);
    expect((await sendWebhook(ctx, event)).status).toBe(200);

    const succeeded = await ctx.pool.query(
      'SELECT status, provider_refund_id, processed_at, last_error FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(succeeded.rows[0].status).toBe('SUCCEEDED');
    expect(succeeded.rows[0].provider_refund_id).toBe(providerRefundId);
    expect(succeeded.rows[0].processed_at).not.toBeNull();
    expect(succeeded.rows[0].last_error).toBeNull();
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'refund_succeeded'`)).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM audit_logs WHERE action = 'refund.succeeded'`)).toBe(1);
  });

  it('marks a refund FAILED on refund.failed, opens a REFUND_FAILED issue, and never downgrades SUCCEEDED', async () => {
    const { turf, startAt } = await setupTurf('10:00');
    const player = await registerPlayer(ctx);
    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);
    const cancelled = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    const refundId = cancelled.body.data.refund.id as string;
    await runRefundExecutor(ctx.pool, ctx.gateway);
    const processing = await ctx.pool.query('SELECT provider_refund_id FROM refunds WHERE id = $1', [refundId]);
    const providerRefundId = processing.rows[0].provider_refund_id as string;

    const failedEvent = refundWebhookEvent({
      eventId: 'evt_refund_failed_1',
      event: 'refund.failed',
      refundId: providerRefundId,
      paymentId: booking.gatewayPaymentId,
      amountMinor: booking.amountMinor,
      errorDescription: 'Beneficiary bank rejected the credit',
    });
    expect((await sendWebhook(ctx, failedEvent)).status).toBe(200);

    const failed = await ctx.pool.query(
      'SELECT status, last_error, processed_at FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(failed.rows[0].status).toBe('FAILED');
    expect(failed.rows[0].last_error).toContain('Beneficiary bank rejected');
    expect(failed.rows[0].processed_at).toBeNull();
    const issue = await ctx.pool.query(
      'SELECT type, provider_ref, refund_id, payment_id, status, details FROM reconciliation_issues',
    );
    expect(issue.rows).toHaveLength(1);
    expect(issue.rows[0]).toMatchObject({
      type: 'REFUND_FAILED',
      provider_ref: providerRefundId,
      refund_id: refundId,
      payment_id: booking.paymentId,
      status: 'OPEN',
    });
    expect(issue.rows[0].details.reason).toBeUndefined();
    expect(issue.rows[0].details.error).toContain('Beneficiary bank rejected');
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'refund_failed'`)).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM audit_logs WHERE action = 'refund.failed'`)).toBe(1);

    // A late "processed" webhook for a refund we already marked FAILED re-checks
    // the invariant, succeeds if the sum still fits (paid -> refunded), and
    // never leaves two non-failed refunds over the captured amount.
    const processedEvent = refundWebhookEvent({
      eventId: 'evt_refund_processed_after_failed',
      event: 'refund.processed',
      refundId: providerRefundId,
      paymentId: booking.gatewayPaymentId,
      amountMinor: booking.amountMinor,
    });
    expect((await sendWebhook(ctx, processedEvent)).status).toBe(200);
    const recovered = await ctx.pool.query('SELECT status FROM refunds WHERE id = $1', [refundId]);
    expect(recovered.rows[0].status).toBe('SUCCEEDED');

    // Further failure events never downgrade a SUCCEEDED refund; they open a
    // mismatch issue instead.
    const regressed = refundWebhookEvent({
      eventId: 'evt_refund_failed_after_success',
      event: 'refund.failed',
      refundId: providerRefundId,
      paymentId: booking.gatewayPaymentId,
      amountMinor: booking.amountMinor,
      errorDescription: 'Late failure webhook',
    });
    expect((await sendWebhook(ctx, regressed)).status).toBe(200);
    const stillSucceeded = await ctx.pool.query('SELECT status FROM refunds WHERE id = $1', [refundId]);
    expect(stillSucceeded.rows[0].status).toBe('SUCCEEDED');
    const mismatch = await ctx.pool.query(
      `SELECT type, provider_ref, status FROM reconciliation_issues WHERE type = 'REFUND_STATUS_MISMATCH'`,
    );
    expect(mismatch.rows).toEqual([
      { type: 'REFUND_STATUS_MISMATCH', provider_ref: providerRefundId, status: 'OPEN' },
    ]);
  });

  it('matches a refund webhook by notes.refundId when no provider refund id is saved yet', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);
    const cancelled = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    const refundId = cancelled.body.data.refund.id as string;

    const event = refundWebhookEvent({
      eventId: 'evt_refund_notes_match',
      event: 'refund.processed',
      refundId: 'rfnd_from_early_webhook',
      paymentId: booking.gatewayPaymentId,
      amountMinor: booking.amountMinor,
      notes: { refundId },
    });
    expect((await sendWebhook(ctx, event)).status).toBe(200);
    const refund = await ctx.pool.query(
      'SELECT status, provider_refund_id, processed_at FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(refund.rows[0].status).toBe('SUCCEEDED');
    expect(refund.rows[0].provider_refund_id).toBe('rfnd_from_early_webhook');
    expect(refund.rows[0].processed_at).not.toBeNull();
  });

  it('ignores refund webhooks with mismatched amount or unknown refund and records an issue without flipping state', async () => {
    const { turf, startAt } = await setupTurf();
    const player = await registerPlayer(ctx);
    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);
    const cancelled = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    const refundId = cancelled.body.data.refund.id as string;
    await runRefundExecutor(ctx.pool, ctx.gateway);
    const processing = await ctx.pool.query('SELECT provider_refund_id FROM refunds WHERE id = $1', [refundId]);
    const providerRefundId = processing.rows[0].provider_refund_id as string;

    const wrongAmount = refundWebhookEvent({
      eventId: 'evt_refund_wrong_amount',
      event: 'refund.processed',
      refundId: providerRefundId,
      paymentId: booking.gatewayPaymentId,
      amountMinor: booking.amountMinor - 50,
    });
    expect((await sendWebhook(ctx, wrongAmount)).status).toBe(200);

    const unknownRefund = refundWebhookEvent({
      eventId: 'evt_refund_unknown',
      event: 'refund.processed',
      refundId: 'rfnd_unknown',
      paymentId: booking.gatewayPaymentId,
      amountMinor: booking.amountMinor,
    });
    expect((await sendWebhook(ctx, unknownRefund)).status).toBe(200);

    const refund = await ctx.pool.query('SELECT status FROM refunds WHERE id = $1', [refundId]);
    expect(refund.rows[0].status).toBe('PROCESSING');
    const issues = await ctx.pool.query(
      'SELECT type, provider_ref, refund_id, status FROM reconciliation_issues ORDER BY type',
    );
    expect(issues.rows).toEqual([
      {
        type: 'MISSING_LOCAL_REFUND',
        provider_ref: 'rfnd_unknown',
        refund_id: null,
        status: 'OPEN',
      },
      {
        type: 'REFUND_STATUS_MISMATCH',
        provider_ref: providerRefundId,
        refund_id: refundId,
        status: 'OPEN',
      },
    ]);
  });
});
