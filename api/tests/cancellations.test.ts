import { DateTime } from 'luxon';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  checkoutSignature,
  createConfirmedBooking,
  createHoldFixture,
  createOwnerAgent,
  createPaymentOrderFor,
  createPublishedTurf,
  createTestContext,
  expireHoldInDb,
  futureDate,
  IST,
  newIdempotencyKey,
  paymentWebhookEvent,
  registerPlayer,
  resetState,
  sendWebhook,
  slotStartAt,
  TEST_ORIGIN,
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

async function setupTurf(overrides: Record<string, unknown> = {}) {
  const owner = await createOwnerAgent(ctx);
  const turf = await createPublishedTurf(ctx, owner.agent, overrides);
  return { owner, turf };
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const result = await ctx.pool.query<{ count: string }>(sql, params);
  return Number(result.rows[0]?.count ?? 0);
}

/** A canonical open slot starting between 2 and 23 hours from now (inside the 24h cutoff). */
function openSlotWithin24h(): string {
  const now = DateTime.now().setZone(IST);
  for (let add = 2; add <= 23; add += 1) {
    const candidate = now.plus({ hours: add }).startOf('hour');
    if ((candidate.hour >= 6 && candidate.hour < 12) || (candidate.hour >= 18 && candidate.hour < 23)) {
      return candidate.toUTC().toISO()!;
    }
  }
  throw new Error('No open slot within 24 hours');
}

function joinWaitlistAs(agent: ReturnType<typeof request.agent>, turfId: string, startAt: string, key = newIdempotencyKey()) {
  return agent
    .post('/api/v1/waitlist')
    .set('Origin', TEST_ORIGIN)
    .set('Idempotency-Key', key)
    .send({ turfId, startAt });
}

describe('POST /bookings/:id/cancel (player)', () => {
  it('refunds in full before the cutoff and offers the slot to the next waiter in the same transaction', async () => {
    const { turf } = await setupTurf();
    const startAt = slotStartAt(futureDate(7), '10:00');
    const player = await registerPlayer(ctx, { fullName: 'Asha Rao' });
    const waiter = await registerPlayer(ctx);
    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);

    const joined = await joinWaitlistAs(waiter.agent, turf.id, startAt);
    expect(joined.status).toBe(201);
    expect(joined.body.data).toMatchObject({ status: 'WAITING', position: 1, offer: null });

    const key = newIdempotencyKey();
    const cancelled = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', key);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.refundEligible).toBe(true);
    expect(cancelled.body.data.booking).toMatchObject({
      id: booking.bookingId,
      status: 'CANCELLED',
      holdExpiresAt: null,
      cancellationReason: 'PLAYER_CANCELLED',
    });
    expect(cancelled.body.data.booking.cancelledAt).not.toBeNull();
    expect(cancelled.body.data.booking.player).toBeUndefined();
    expect(cancelled.body.data.refund).toMatchObject({
      amountMinor: booking.amountMinor,
      status: 'PENDING',
      reason: 'PLAYER_CANCELLED',
      processedAt: null,
    });
    const refundId = cancelled.body.data.refund.id as string;

    const refundRow = await ctx.pool.query(
      'SELECT payment_id, amount_minor, reason, status, idempotency_key, requested_by_user_id FROM refunds WHERE id = $1',
      [refundId],
    );
    expect(refundRow.rows[0]).toEqual({
      payment_id: booking.paymentId,
      amount_minor: booking.amountMinor,
      reason: 'PLAYER_CANCELLED',
      status: 'PENDING',
      idempotency_key: `player_cancel_${booking.bookingId}`,
      requested_by_user_id: player.user.id,
    });
    const payment = await ctx.pool.query('SELECT status FROM payments WHERE id = $1', [booking.paymentId]);
    expect(payment.rows[0].status).toBe('PAID');

    // The waiter now has a 15-minute offer hold with its own CREATED payment.
    const entry = await ctx.pool.query(
      'SELECT status, offer_reservation_id, offer_expires_at FROM waitlist_entries WHERE id = $1',
      [joined.body.data.id],
    );
    expect(entry.rows[0].status).toBe('OFFERED');
    expect(entry.rows[0].offer_reservation_id).toBeTruthy();
    const offerId = entry.rows[0].offer_reservation_id as string;
    expect(offerId).not.toBe(booking.bookingId);
    const offer = await ctx.pool.query(
      `SELECT r.status, r.player_id, r.kind, r.start_at, r.end_at, r.amount_minor,
              EXTRACT(EPOCH FROM (r.hold_expires_at - now())) AS ttl_seconds,
              p.status AS payment_status, p.amount_minor AS payment_amount
         FROM reservations r JOIN payments p ON p.reservation_id = r.id
        WHERE r.id = $1`,
      [offerId],
    );
    expect(offer.rows[0]).toMatchObject({
      status: 'HELD',
      player_id: waiter.user.id,
      kind: 'BOOKING',
      start_at: new Date(startAt),
      amount_minor: 100000,
      payment_status: 'CREATED',
      payment_amount: 100000,
    });
    expect(Number(offer.rows[0].ttl_seconds)).toBeGreaterThan(840);
    expect(Number(offer.rows[0].ttl_seconds)).toBeLessThanOrEqual(900);

    const outbox = await ctx.pool.query(
      `SELECT topic, dedupe_key, recipient_email FROM outbox_messages
        WHERE topic IN ('booking_cancelled', 'waitlist_offer') ORDER BY topic`,
    );
    expect(outbox.rows).toEqual([
      { topic: 'booking_cancelled', dedupe_key: `booking_cancelled:${booking.bookingId}`, recipient_email: player.email },
      { topic: 'waitlist_offer', dedupe_key: `waitlist_offer:${joined.body.data.id}`, recipient_email: waiter.email },
    ]);
    expect(await countRows(`SELECT count(*)::text AS count FROM audit_logs WHERE action = 'booking.cancelled'`)).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM audit_logs WHERE action = 'refund.created'`)).toBe(1);

    // Replaying the same idempotency key returns the stored response.
    const replay = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', key);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(cancelled.body);
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(1);

    // A later cancel with a fresh key is an idempotent read of the same state.
    const again = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(again.status).toBe(200);
    expect(again.body.data.refundEligible).toBe(true);
    expect(again.body.data.refund.id).toBe(refundId);
    expect(again.body.data.booking.status).toBe('CANCELLED');
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM reservations WHERE kind = 'BOOKING' AND status = 'HELD'`)).toBe(1);
  });

  it('does not refund a confirmed booking cancelled inside the cutoff', async () => {
    const { turf } = await setupTurf();
    const startAt = openSlotWithin24h();
    const player = await registerPlayer(ctx);
    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);

    const cancelled = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.refundEligible).toBe(false);
    expect(cancelled.body.data.refund).toBeNull();
    expect(cancelled.body.data.booking).toMatchObject({
      status: 'CANCELLED',
      cancellationReason: 'PLAYER_CANCELLED_NO_REFUND',
    });

    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(0);
    const outbox = await ctx.pool.query(`SELECT payload FROM outbox_messages WHERE topic = 'booking_cancelled'`);
    expect(outbox.rows[0].payload).toMatchObject({ refundEligible: false, refund: null, cancellationReason: 'PLAYER_CANCELLED_NO_REFUND' });

    const again = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(again.status).toBe(200);
    expect(again.body.data.refundEligible).toBe(false);
    expect(again.body.data.refund).toBeNull();
  });

  it('cancels an unpaid hold, closes its payment without refund, and releases the slot', async () => {
    const { turf } = await setupTurf();
    const startAt = slotStartAt(futureDate(7), '11:00');
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    await createPaymentOrderFor(player.agent, hold.bookingId);

    const cancelled = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.refundEligible).toBe(false);
    expect(cancelled.body.data.refund).toBeNull();
    expect(cancelled.body.data.booking).toMatchObject({
      status: 'CANCELLED',
      cancellationReason: 'PLAYER_CANCELLED',
      holdExpiresAt: null,
      payment: { status: 'CLOSED' },
    });
    const payment = await ctx.pool.query('SELECT status, closed_at, provider_order_id FROM payments WHERE id = $1', [
      hold.paymentId,
    ]);
    expect(payment.rows[0].status).toBe('CLOSED');
    expect(payment.rows[0].closed_at).not.toBeNull();
    expect(payment.rows[0].provider_order_id).toBeTruthy();
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(0);

    // The freed slot can be booked directly again.
    const rebook = await registerPlayer(ctx);
    const secondHold = await createHoldFixture(ctx, rebook.agent, turf.id, startAt);
    expect(secondHold.bookingId).toBeTruthy();
  });

  it('turns a capture that arrives after the hold was cancelled into UNALLOCATED with a full refund', async () => {
    const { turf } = await setupTurf();
    const startAt = slotStartAt(futureDate(7), '10:00');
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);

    const cancelled = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancelled.status).toBe(200);

    const gatewayPayment = ctx.gateway.captureOrder(order.razorpayOrderId);
    const hook = paymentWebhookEvent({
      eventId: 'evt_late_capture_after_cancel',
      orderId: order.razorpayOrderId,
      paymentId: gatewayPayment.id,
      amountMinor: hold.amountMinor,
    });
    expect((await sendWebhook(ctx, hook)).status).toBe(200);

    const booking = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(booking.rows[0].status).toBe('CANCELLED');
    const payment = await ctx.pool.query('SELECT status, closed_at, provider_payment_id FROM payments WHERE id = $1', [
      hold.paymentId,
    ]);
    expect(payment.rows[0].status).toBe('UNALLOCATED');
    expect(payment.rows[0].closed_at).toBeNull();
    expect(payment.rows[0].provider_payment_id).toBe(gatewayPayment.id);
    const refund = await ctx.pool.query('SELECT amount_minor, reason, status, idempotency_key FROM refunds');
    expect(refund.rows).toEqual([
      {
        amount_minor: hold.amountMinor,
        reason: 'LATE_PAYMENT',
        status: 'PENDING',
        idempotency_key: `late_capture_${hold.paymentId}`,
      },
    ]);
  });

  it('serializes a capture racing a cancel on the reservation row and never double-refunds', async () => {
    const { turf } = await setupTurf();
    const startAt = slotStartAt(futureDate(7), '10:00');
    const player = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const order = await createPaymentOrderFor(player.agent, hold.bookingId);
    const gatewayPayment = ctx.gateway.captureOrder(order.razorpayOrderId);

    const [verifyRes, cancelRes] = await Promise.all([
      player.agent
        .post('/api/v1/payments/razorpay/verify')
        .set('Origin', TEST_ORIGIN)
        .send({
          razorpayOrderId: order.razorpayOrderId,
          razorpayPaymentId: gatewayPayment.id,
          razorpaySignature: checkoutSignature(order.razorpayOrderId, gatewayPayment.id),
        }),
      player.agent
        .post(`/api/v1/bookings/${hold.bookingId}/cancel`)
        .set('Origin', TEST_ORIGIN)
        .set('Idempotency-Key', newIdempotencyKey()),
    ]);
    expect(verifyRes.status).toBe(200);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.booking.status).toBe('CANCELLED');

    const booking = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [hold.bookingId]);
    expect(booking.rows[0].status).toBe('CANCELLED');
    const payment = await ctx.pool.query('SELECT status, provider_payment_id FROM payments WHERE id = $1', [
      hold.paymentId,
    ]);
    const refunds = await ctx.pool.query('SELECT amount_minor, reason, status, idempotency_key FROM refunds');

    if (payment.rows[0].status === 'PAID') {
      // Capture won the lock first; the cancel then refunded the confirmed booking.
      expect(verifyRes.body.data).toMatchObject({ bookingStatus: 'CONFIRMED', paymentStatus: 'PAID' });
      expect(refunds.rows).toEqual([
        {
          amount_minor: hold.amountMinor,
          reason: 'PLAYER_CANCELLED',
          status: 'PENDING',
          idempotency_key: `player_cancel_${hold.bookingId}`,
        },
      ]);
    } else {
      // Cancel won first and closed the unpaid hold; the capture became unallocated.
      expect(payment.rows[0]).toMatchObject({ status: 'UNALLOCATED', provider_payment_id: gatewayPayment.id });
      expect(verifyRes.body.data).toMatchObject({ bookingStatus: 'CANCELLED', paymentStatus: 'UNALLOCATED' });
      expect(refunds.rows).toEqual([
        {
          amount_minor: hold.amountMinor,
          reason: 'LATE_PAYMENT',
          status: 'PENDING',
          idempotency_key: `late_capture_${hold.paymentId}`,
        },
      ]);
    }
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(1);
  });

  it('rejects expired, started, foreign, and unknown bookings', async () => {
    const { turf } = await setupTurf();
    const startAt = slotStartAt(futureDate(7), '10:00');
    const player = await registerPlayer(ctx);
    const other = await registerPlayer(ctx);

    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const foreign = await other.agent
      .post(`/api/v1/bookings/${hold.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(foreign.status).toBe(404);
    const unknown = await player.agent
      .post('/api/v1/bookings/00000000-0000-4000-8000-000000000000/cancel')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(unknown.status).toBe(404);

    const missingKey = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN);
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('VALIDATION_ERROR');

    await expireHoldInDb(ctx, hold.bookingId);
    const expired = await player.agent
      .post(`/api/v1/bookings/${hold.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(expired.status).toBe(409);
    expect(expired.body.error.code).toBe('BOOKING_NOT_CANCELLABLE');
    expect(expired.body.error.details).toEqual({ bookingId: hold.bookingId, status: 'HELD' });

    const confirmed = await createConfirmedBooking(ctx, player.agent, turf.id, slotStartAt(futureDate(7), '11:00'));
    await ctx.pool.query(
      `UPDATE reservations SET start_at = now() - interval '2 hours', end_at = now() - interval '1 hour' WHERE id = $1`,
      [confirmed.bookingId],
    );
    const started = await player.agent
      .post(`/api/v1/bookings/${confirmed.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(started.status).toBe(409);
    expect(started.body.error.code).toBe('BOOKING_STARTED');
  });
});

describe('POST /owner/bookings/:id/cancel (owner)', () => {
  it('always refunds a paid booking in full even inside the cutoff, and includes player details', async () => {
    const { owner, turf } = await setupTurf();
    const startAt = openSlotWithin24h();
    const player = await registerPlayer(ctx, { fullName: 'Rohan Patil' });
    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);

    const cancelled = await owner.agent
      .post(`/api/v1/owner/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ reason: 'Maintenance needed on the turf' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.booking).toMatchObject({
      id: booking.bookingId,
      status: 'CANCELLED',
      cancellationReason: 'OWNER_CANCELLED',
      player: { id: player.user.id, fullName: 'Rohan Patil', email: player.email },
    });
    expect(cancelled.body.data.refund).toMatchObject({
      amountMinor: booking.amountMinor,
      status: 'PENDING',
      reason: 'OWNER_CANCELLED',
    });

    const refund = await ctx.pool.query(
      'SELECT reason, idempotency_key, requested_by_user_id FROM refunds WHERE payment_id = $1',
      [booking.paymentId],
    );
    expect(refund.rows).toEqual([
      {
        reason: 'OWNER_CANCELLED',
        idempotency_key: `owner_cancel_${booking.bookingId}`,
        requested_by_user_id: owner.user.id,
      },
    ]);
    const audit = await ctx.pool.query(
      `SELECT actor_user_id, actor_role, metadata FROM audit_logs WHERE action = 'booking.cancelled'`,
    );
    expect(audit.rows[0]).toMatchObject({
      actor_user_id: owner.user.id,
      actor_role: 'OWNER',
      metadata: { cancellationReason: 'OWNER_CANCELLED', ownerReason: 'Maintenance needed on the turf', refundEligible: true },
    });
  });

  it('closes an unpaid hold without refund and offers the slot to the next waiter', async () => {
    const { owner, turf } = await setupTurf();
    const startAt = slotStartAt(futureDate(7), '10:00');
    const holder = await registerPlayer(ctx);
    const waiter = await registerPlayer(ctx);
    const hold = await createHoldFixture(ctx, holder.agent, turf.id, startAt);
    expect((await joinWaitlistAs(waiter.agent, turf.id, startAt)).status).toBe(201);

    const cancelled = await owner.agent
      .post(`/api/v1/owner/bookings/${hold.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ reason: 'Private event' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.refund).toBeNull();
    expect(cancelled.body.data.booking).toMatchObject({
      status: 'CANCELLED',
      cancellationReason: 'OWNER_CANCELLED',
      payment: { status: 'CLOSED' },
    });
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(0);
    expect(await countRows(`SELECT count(*)::text AS count FROM waitlist_entries WHERE status = 'OFFERED'`)).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM reservations WHERE player_id = $1 AND status = 'HELD'`, [waiter.user.id])).toBe(1);
  });

  it('validates the reason, scopes ownership, and requires the OWNER role', async () => {
    const { owner, turf } = await setupTurf();
    const otherOwner = await createOwnerAgent(ctx, 'Other Owner');
    const player = await registerPlayer(ctx);
    const startAt = slotStartAt(futureDate(7), '10:00');
    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);

    const missingReason = await owner.agent
      .post(`/api/v1/owner/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({});
    expect(missingReason.status).toBe(400);
    expect(missingReason.body.error.code).toBe('VALIDATION_ERROR');

    const blankReason = await owner.agent
      .post(`/api/v1/owner/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ reason: '   ' });
    expect(blankReason.status).toBe(400);
    expect(blankReason.body.error.code).toBe('VALIDATION_ERROR');

    const extraField = await owner.agent
      .post(`/api/v1/owner/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ reason: 'Valid', extra: true });
    expect(extraField.status).toBe(400);
    expect(extraField.body.error.code).toBe('VALIDATION_ERROR');

    const foreign = await otherOwner.agent
      .post(`/api/v1/owner/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ reason: 'Not my turf' });
    expect(foreign.status).toBe(404);

    const unknown = await owner.agent
      .post('/api/v1/owner/bookings/00000000-0000-4000-8000-000000000000/cancel')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ reason: 'Unknown' });
    expect(unknown.status).toBe(404);

    const asPlayer = await player.agent
      .post(`/api/v1/owner/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ reason: 'Not allowed' });
    expect(asPlayer.status).toBe(403);
    expect(asPlayer.body.error.code).toBe('FORBIDDEN');

    const unchanged = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [booking.bookingId]);
    expect(unchanged.rows[0].status).toBe('CONFIRMED');
    expect(await countRows('SELECT count(*)::text AS count FROM refunds')).toBe(0);
  });

  it('share a per-user rate limit of 10 cancellation requests per minute', async () => {
    const { owner, turf } = await setupTurf();
    const player = await registerPlayer(ctx);
    const startAt = slotStartAt(futureDate(7), '10:00');
    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);

    for (let index = 0; index < 10; index += 1) {
      const res = await player.agent
        .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
        .set('Origin', TEST_ORIGIN)
        .set('Idempotency-Key', newIdempotencyKey());
      expect(res.status).toBe(200);
    }
    const limited = await player.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeTruthy();

    // The owner's own limiter bucket is separate from the player's.
    const ownerRes = await owner.agent
      .post(`/api/v1/owner/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ reason: 'Owner unaffected by player limiter' });
    expect(ownerRes.status).toBe(200);
  });
});
