import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepExpiredHolds } from '../src/services/waitlist.service';
import {
  captureAndVerifyPayment,
  createConfirmedBooking,
  createHoldFixture,
  createOwnerAgent,
  createPaymentOrderFor,
  createPublishedTurf,
  createTestContext,
  expireHoldInDb,
  futureDate,
  newIdempotencyKey,
  registerPlayer,
  resetState,
  slotStartAt,
  TEST_ORIGIN,
  validTurfInput,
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

type Agent = ReturnType<typeof request.agent>;

function joinWaitlist(agent: Agent, turfId: string, startAt: string, key = newIdempotencyKey()) {
  return agent
    .post('/api/v1/waitlist')
    .set('Origin', TEST_ORIGIN)
    .set('Idempotency-Key', key)
    .send({ turfId, startAt });
}

function withdraw(agent: Agent, entryId: string) {
  return agent.delete(`/api/v1/waitlist/${entryId}`).set('Origin', TEST_ORIGIN);
}

async function entryRow(entryId: string) {
  const result = await ctx.pool.query(
    `SELECT status, offer_reservation_id, offer_expires_at, offered_at
       FROM waitlist_entries WHERE id = $1`,
    [entryId],
  );
  return result.rows[0] as {
    status: string;
    offer_reservation_id: string | null;
    offer_expires_at: Date | null;
    offered_at: Date | null;
  };
}

describe('POST /waitlist', () => {
  it('enforces join rules: free, off-grid, inactive, blocked, own booking, and duplicate entries', async () => {
    const { owner, turf } = await setupTurf();
    const player = await registerPlayer(ctx);
    const other = await registerPlayer(ctx);
    const third = await registerPlayer(ctx);
    const startAt = slotStartAt(futureDate(7), '10:00');

    const unauthenticated = await request(ctx.app)
      .post('/api/v1/waitlist')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ turfId: turf.id, startAt });
    expect(unauthenticated.status).toBe(401);

    const missingKey = await player.agent
      .post('/api/v1/waitlist')
      .set('Origin', TEST_ORIGIN)
      .send({ turfId: turf.id, startAt });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('VALIDATION_ERROR');

    const unknownTurf = await joinWaitlist(player.agent, '00000000-0000-4000-8000-000000000000', startAt);
    expect(unknownTurf.status).toBe(404);

    const free = await joinWaitlist(player.agent, turf.id, startAt);
    expect(free.status).toBe(409);
    expect(free.body.error.code).toBe('SLOT_AVAILABLE');
    expect(free.body.error.details).toEqual({ turfId: turf.id, startAt });

    const offGrid = await joinWaitlist(player.agent, turf.id, slotStartAt(futureDate(7), '10:30'));
    expect(offGrid.status).toBe(422);
    expect(offGrid.body.error.code).toBe('WAITLIST_NOT_ALLOWED');

    // A draft (not yet ACTIVE) turf cannot take waitlist entries.
    const draftRes = await owner.agent
      .post('/api/v1/owner/turfs')
      .set('Origin', TEST_ORIGIN)
      .send(validTurfInput({ name: 'Draft Turf' }));
    expect(draftRes.status).toBe(201);
    const draftJoin = await joinWaitlist(player.agent, draftRes.body.data.id, startAt);
    expect(draftJoin.status).toBe(422);
    expect(draftJoin.body.error.code).toBe('WAITLIST_NOT_ALLOWED');

    // A blocked local date cannot take waitlist entries either.
    const blockDate = futureDate(9);
    const blockedSlot = slotStartAt(blockDate, '10:00');
    const block = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: blockDate, endDate: blockDate, note: 'Tournament' });
    expect(block.status).toBe(201);
    const blockedJoin = await joinWaitlist(player.agent, turf.id, blockedSlot);
    expect(blockedJoin.status).toBe(422);
    expect(blockedJoin.body.error.code).toBe('WAITLIST_NOT_ALLOWED');

    // The player holding the slot cannot waitlist it.
    const hold = await createHoldFixture(ctx, player.agent, turf.id, startAt);
    const ownHold = await joinWaitlist(player.agent, turf.id, startAt);
    expect(ownHold.status).toBe(409);
    expect(ownHold.body.error.code).toBe('ALREADY_HAS_SLOT');

    // Another player can waitlist a held slot; joining is idempotent on replay
    // and FIFO order is reflected in position.
    const firstKey = newIdempotencyKey();
    const first = await joinWaitlist(other.agent, turf.id, startAt, firstKey);
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({
      turfId: turf.id,
      startAt,
      status: 'WAITING',
      position: 1,
      offer: null,
    });
    const replay = await joinWaitlist(other.agent, turf.id, startAt, firstKey);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);

    const duplicate = await joinWaitlist(other.agent, turf.id, startAt);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('ALREADY_WAITLISTED');

    const second = await joinWaitlist(third.agent, turf.id, startAt);
    expect(second.status).toBe(201);
    expect(second.body.data).toMatchObject({ status: 'WAITING', position: 2 });

    const joinOrder = await ctx.pool.query(
      `SELECT player_id, status FROM waitlist_entries WHERE turf_id = $1 ORDER BY created_at, id`,
      [turf.id],
    );
    expect(joinOrder.rows).toEqual([
      { player_id: other.user.id, status: 'WAITING' },
      { player_id: third.user.id, status: 'WAITING' },
    ]);
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(0);

    // A direct booking on the held slot is still protected by the holder's HELD row.
    const rival = await registerPlayer(ctx);
    const direct = await rival.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey())
      .send({ turfId: turf.id, startAt });
    expect(direct.status).toBe(409);
    expect(direct.body.error.code).toBe('SLOT_UNAVAILABLE');
    expect(hold.bookingId).toBeTruthy();
  });

  it('rate limits waitlist writes to 20 per minute per user across join and withdraw', async () => {
    const { turf } = await setupTurf();
    const holder = await registerPlayer(ctx);
    const player = await registerPlayer(ctx);
    const startAt = slotStartAt(futureDate(7), '10:00');
    await createHoldFixture(ctx, holder.agent, turf.id, startAt);

    const joined = await joinWaitlist(player.agent, turf.id, startAt);
    expect(joined.status).toBe(201);
    const entryId = joined.body.data.id as string;

    // 1 join + 19 withdraw calls = 20 writes in this window.
    for (let index = 0; index < 19; index += 1) {
      const res = await withdraw(player.agent, entryId);
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('CANCELLED');
    }
    const limited = await withdraw(player.agent, entryId);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');

    const limitedJoin = await joinWaitlist(player.agent, turf.id, slotStartAt(futureDate(7), '11:00'));
    expect(limitedJoin.status).toBe(429);

    // Another user has a separate bucket.
    const other = await registerPlayer(ctx);
    const otherJoin = await joinWaitlist(other.agent, turf.id, startAt);
    expect(otherJoin.status).toBe(201);
  });
});

describe('waitlist offers, decline, withdraw, and fulfilment', () => {
  it('offers FIFO on cancellation, passes the offer on decline, and fulfils on payment', async () => {
    const { turf } = await setupTurf();
    const holder = await registerPlayer(ctx);
    const waiter1 = await registerPlayer(ctx);
    const waiter2 = await registerPlayer(ctx);
    const waiter3 = await registerPlayer(ctx);
    const startAt = slotStartAt(futureDate(7), '10:00');
    const booking = await createConfirmedBooking(ctx, holder.agent, turf.id, startAt);

    const join1 = await joinWaitlist(waiter1.agent, turf.id, startAt);
    const join2 = await joinWaitlist(waiter2.agent, turf.id, startAt);
    const join3 = await joinWaitlist(waiter3.agent, turf.id, startAt);
    expect(join1.status).toBe(201);
    expect(join2.status).toBe(201);
    expect(join3.status).toBe(201);

    const cancel = await holder.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancel.status).toBe(200);

    const entriesBefore = await ctx.pool.query(
      `SELECT player_id, status, offer_reservation_id, offered_at, offer_expires_at
         FROM waitlist_entries ORDER BY created_at, id`,
    );
    expect(entriesBefore.rows.map((row) => [row.player_id, row.status])).toEqual([
      [waiter1.user.id, 'OFFERED'],
      [waiter2.user.id, 'WAITING'],
      [waiter3.user.id, 'WAITING'],
    ]);
    const firstOfferId = entriesBefore.rows[0].offer_reservation_id as string;
    expect(firstOfferId).toBeTruthy();
    expect(entriesBefore.rows[0].offered_at).not.toBeNull();
    expect(entriesBefore.rows[0].offer_expires_at).not.toBeNull();
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(1);

    // Each player sees only their own entries with correct positions/offers.
    const list1 = await waiter1.agent.get('/api/v1/waitlist/me').set('Origin', TEST_ORIGIN);
    expect(list1.status).toBe(200);
    expect(list1.body.data).toHaveLength(1);
    expect(list1.body.data[0]).toMatchObject({
      id: join1.body.data.id,
      status: 'OFFERED',
      position: null,
      offer: { bookingId: firstOfferId, amountMinor: 100000, currency: 'INR' },
    });
    expect(list1.body.data[0].offer.holdExpiresAt).toBeTruthy();
    const list2 = await waiter2.agent.get('/api/v1/waitlist/me').set('Origin', TEST_ORIGIN);
    expect(list2.body.data[0]).toMatchObject({ status: 'WAITING', position: 1, offer: null });
    const list3 = await waiter3.agent.get('/api/v1/waitlist/me').set('Origin', TEST_ORIGIN);
    expect(list3.body.data[0]).toMatchObject({ status: 'WAITING', position: 2, offer: null });

    // Waiter 1 declines: offer hold is cancelled, its payment closed, and the
    // next waiter receives a fresh hold in the same transaction.
    const decline = await withdraw(waiter1.agent, join1.body.data.id);
    expect(decline.status).toBe(200);
    expect(decline.body.data).toMatchObject({ status: 'DECLINED', offer: null, position: null });
    const offer1 = await ctx.pool.query(
      `SELECT r.status, r.cancellation_reason, r.hold_expires_at, p.status AS payment_status
         FROM reservations r JOIN payments p ON p.reservation_id = r.id WHERE r.id = $1`,
      [firstOfferId],
    );
    expect(offer1.rows[0]).toEqual({
      status: 'CANCELLED',
      cancellation_reason: 'WAITLIST_DECLINED',
      hold_expires_at: null,
      payment_status: 'CLOSED',
    });
    const secondEntry = await entryRow(join2.body.data.id);
    expect(secondEntry.status).toBe('OFFERED');
    expect(secondEntry.offer_reservation_id).toBeTruthy();
    expect(secondEntry.offer_reservation_id).not.toBe(firstOfferId);
    const thirdEntry = await entryRow(join3.body.data.id);
    expect(thirdEntry.status).toBe('WAITING');
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(2);

    // A repeated decline is an idempotent no-op and never creates a new offer.
    const declineAgain = await withdraw(waiter1.agent, join1.body.data.id);
    expect(declineAgain.status).toBe(200);
    expect(declineAgain.body.data.status).toBe('DECLINED');
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(2);
    expect((await entryRow(join2.body.data.id)).status).toBe('OFFERED');
    expect((await entryRow(join3.body.data.id)).status).toBe('WAITING');
    expect(
      await countRows(`SELECT count(*)::text AS count FROM reservations WHERE kind = 'BOOKING' AND status = 'HELD'`),
    ).toBe(1);
    expect(await countRows(`SELECT count(*)::text AS count FROM reservations WHERE kind = 'BOOKING'`)).toBe(3);

    // Waiter 2 pays for the offer hold through the normal payment flow.
    const offerBookingId = secondEntry.offer_reservation_id as string;
    const order = await createPaymentOrderFor(waiter2.agent, offerBookingId);
    const { res: verified } = await captureAndVerifyPayment(ctx, waiter2.agent, order.razorpayOrderId);
    expect(verified.status).toBe(200);
    expect(verified.body.data).toMatchObject({ bookingId: offerBookingId, bookingStatus: 'CONFIRMED', paymentStatus: 'PAID' });
    const fulfilled = await ctx.pool.query(
      'SELECT status FROM waitlist_entries WHERE id = $1',
      [join2.body.data.id],
    );
    expect(fulfilled.rows[0].status).toBe('FULFILLED');
    expect((await entryRow(join3.body.data.id)).status).toBe('WAITING');
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(2);

    // When the fulfilled booking is later cancelled, the last waiter gets the offer.
    const cancelConfirmed = await waiter2.agent
      .post(`/api/v1/bookings/${offerBookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancelConfirmed.status).toBe(200);
    expect(cancelConfirmed.body.data.refundEligible).toBe(true);
    const thirdOffer = await entryRow(join3.body.data.id);
    expect(thirdOffer.status).toBe('OFFERED');
    expect(thirdOffer.offer_reservation_id).toBeTruthy();
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(3);
  });

  it('withdraws a WAITING entry, hides other users entries, and never offers a slot with no waiters', async () => {
    const { turf } = await setupTurf();
    const holder = await registerPlayer(ctx);
    const waiter1 = await registerPlayer(ctx);
    const waiter2 = await registerPlayer(ctx);
    const outsider = await registerPlayer(ctx);
    const startAt = slotStartAt(futureDate(7), '10:00');
    const booking = await createConfirmedBooking(ctx, holder.agent, turf.id, startAt);

    const join1 = await joinWaitlist(waiter1.agent, turf.id, startAt);
    const join2 = await joinWaitlist(waiter2.agent, turf.id, startAt);
    expect(join1.status).toBe(201);
    expect(join2.status).toBe(201);

    const foreign = await withdraw(outsider.agent, join1.body.data.id);
    expect(foreign.status).toBe(404);
    const unknown = await withdraw(waiter1.agent, '00000000-0000-4000-8000-000000000000');
    expect(unknown.status).toBe(404);

    const withdraw1 = await withdraw(waiter1.agent, join1.body.data.id);
    expect(withdraw1.status).toBe(200);
    expect(withdraw1.body.data).toMatchObject({ id: join1.body.data.id, status: 'CANCELLED', position: null, offer: null });
    // The remaining waiter moves up to position 1.
    const list2 = await waiter2.agent.get('/api/v1/waitlist/me').set('Origin', TEST_ORIGIN);
    expect(list2.body.data[0]).toMatchObject({ position: 1, status: 'WAITING' });

    const withdraw1Again = await withdraw(waiter1.agent, join1.body.data.id);
    expect(withdraw1Again.status).toBe(200);
    expect(withdraw1Again.body.data.status).toBe('CANCELLED');

    const withdraw2 = await withdraw(waiter2.agent, join2.body.data.id);
    expect(withdraw2.status).toBe(200);
    expect(withdraw2.body.data.status).toBe('CANCELLED');

    const cancel = await holder.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancel.status).toBe(200);
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(0);
    expect(await countRows(`SELECT count(*)::text AS count FROM waitlist_entries WHERE status = 'OFFERED'`)).toBe(0);
    expect(await countRows(`SELECT count(*)::text AS count FROM reservations WHERE status = 'HELD'`)).toBe(0);
  });

  it('projects stale OFFERED entries as EXPIRED on read without mutating or offering, then the sweeper advances the queue', async () => {
    const { turf } = await setupTurf();
    const holder = await registerPlayer(ctx);
    const waiter1 = await registerPlayer(ctx);
    const waiter2 = await registerPlayer(ctx);
    const startAt = slotStartAt(futureDate(7), '10:00');
    const booking = await createConfirmedBooking(ctx, holder.agent, turf.id, startAt);
    const join1 = await joinWaitlist(waiter1.agent, turf.id, startAt);
    const join2 = await joinWaitlist(waiter2.agent, turf.id, startAt);

    await holder.agent
      .post(`/api/v1/bookings/${booking.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    const offered = await entryRow(join1.body.data.id);
    expect(offered.status).toBe('OFFERED');
    const offerReservationId = offered.offer_reservation_id as string;

    // Make the offer hold stale the way time passing would. Both deadlines are
    // created equal; move both into the past.
    await expireHoldInDb(ctx, offerReservationId);
    await ctx.pool.query(
      `UPDATE waitlist_entries SET offer_expires_at = now() - interval '1 second' WHERE id = $1`,
      [join1.body.data.id],
    );

    const projected = await waiter1.agent.get('/api/v1/waitlist/me').set('Origin', TEST_ORIGIN);
    expect(projected.status).toBe(200);
    expect(projected.body.data[0]).toMatchObject({ id: join1.body.data.id, status: 'EXPIRED', offer: null });

    // The read did not mutate the row or create the next offer.
    const stillOffered = await entryRow(join1.body.data.id);
    expect(stillOffered.status).toBe('OFFERED');
    const holdReservation = await ctx.pool.query(
      `SELECT r.status, p.status AS payment_status
         FROM reservations r JOIN payments p ON p.reservation_id = r.id WHERE r.id = $1`,
      [offerReservationId],
    );
    expect(holdReservation.rows[0]).toEqual({ status: 'HELD', payment_status: 'CREATED' });
    expect((await entryRow(join2.body.data.id)).status).toBe('WAITING');
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(1);

    // The expiry sweeper owns the real transition and passes the offer on.
    const swept = await sweepExpiredHolds(ctx.pool);
    expect(swept).toEqual({ expiredHolds: 1, offers: 1, cancelledWaiting: 0 });

    const expiredEntry = await entryRow(join1.body.data.id);
    expect(expiredEntry.status).toBe('EXPIRED');
    const expiredHold = await ctx.pool.query(
      `SELECT r.status, r.hold_expires_at, p.status AS payment_status
         FROM reservations r JOIN payments p ON p.reservation_id = r.id WHERE r.id = $1`,
      [offerReservationId],
    );
    expect(expiredHold.rows[0]).toEqual({ status: 'EXPIRED', hold_expires_at: null, payment_status: 'CLOSED' });

    const nextOffer = await entryRow(join2.body.data.id);
    expect(nextOffer.status).toBe('OFFERED');
    expect(nextOffer.offer_reservation_id).toBeTruthy();
    expect(await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`)).toBe(2);
    const list1 = await waiter1.agent.get('/api/v1/waitlist/me').set('Origin', TEST_ORIGIN);
    expect(list1.body.data[0]).toMatchObject({ status: 'EXPIRED', offer: null });
  });

  it('sweeper cancels waiting entries whose slot started or whose turf is no longer ACTIVE and offers next on expiry', async () => {
    const { turf } = await setupTurf();
    const holder = await registerPlayer(ctx);
    const waiter = await registerPlayer(ctx);
    const startAt = slotStartAt(futureDate(7), '10:00');
    const hold = await createHoldFixture(ctx, holder.agent, turf.id, startAt);

    const joined = await joinWaitlist(waiter.agent, turf.id, startAt);
    expect(joined.status).toBe(201);
    await expireHoldInDb(ctx, hold.bookingId);

    const firstSweep = await sweepExpiredHolds(ctx.pool);
    expect(firstSweep).toEqual({ expiredHolds: 1, offers: 1, cancelledWaiting: 0 });
    const entry = await entryRow(joined.body.data.id);
    expect(entry.status).toBe('OFFERED');

    // A WAITING entry whose slot has already started is cancelled by the sweep.
    const holder2 = await registerPlayer(ctx);
    const waiter2 = await registerPlayer(ctx);
    const waiter3 = await registerPlayer(ctx);
    const secondSlot = slotStartAt(futureDate(7), '11:00');
    await createConfirmedBooking(ctx, holder2.agent, turf.id, secondSlot);
    const startedJoin = await joinWaitlist(waiter2.agent, turf.id, secondSlot);
    expect(startedJoin.status).toBe(201);
    await ctx.pool.query(
      `UPDATE waitlist_entries SET start_at = now() - interval '2 hours', end_at = now() - interval '1 hour' WHERE id = $1`,
      [startedJoin.body.data.id],
    );

    // A WAITING entry on an INACTIVE turf is cancelled by the sweep.
    // Use a second turf so the first turf's offer stays intact.
    const second = await setupTurf({ name: 'Second Turf' });
    const inactiveSlot = slotStartAt(futureDate(7), '10:00');
    await createConfirmedBooking(ctx, holder2.agent, second.turf.id, inactiveSlot);
    const inactiveEntry = await joinWaitlist(waiter3.agent, second.turf.id, inactiveSlot);
    expect(inactiveEntry.status).toBe(201);
    await ctx.pool.query(`UPDATE turfs SET status = 'INACTIVE' WHERE id = $1`, [second.turf.id]);

    const secondSweep = await sweepExpiredHolds(ctx.pool);
    expect(secondSweep.cancelledWaiting).toBe(2);
    expect(secondSweep.offers).toBe(0);
    const cancelledSlots = await ctx.pool.query(
      `SELECT id, status FROM waitlist_entries WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[startedJoin.body.data.id, inactiveEntry.body.data.id].sort()],
    );
    expect(cancelledSlots.rows.map((row) => row.status)).toEqual(['CANCELLED', 'CANCELLED']);
    // The first offer is untouched.
    expect((await entryRow(joined.body.data.id)).status).toBe('OFFERED');
  });
});
