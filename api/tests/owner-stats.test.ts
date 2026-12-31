import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { currentMonthBoundsInZone } from '../src/services/time';
import {
  createConfirmedBooking,
  createHoldFixture,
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

async function getStats(
  agent: ReturnType<typeof request.agent>,
  turfId: string,
  query: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const req = agent.get(`/api/v1/owner/turfs/${turfId}/stats`).set('Origin', TEST_ORIGIN);
  if (Object.keys(query).length > 0) req.query(query);
  const res = await req;
  return { status: res.status, body: res.body };
}

describe('GET /owner/turfs/:id/stats', () => {
  it('computes gross, refunds, net earnings, booked/scheduled slots and occupancy for an owned turf', async () => {
    const owner = await createOwnerAgent(ctx);
    const otherOwner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const otherTurf = await createPublishedTurf(ctx, otherOwner.agent, { name: 'Other Turf' });
    const p1 = await registerPlayer(ctx);
    const p2 = await registerPlayer(ctx);
    const p3 = await registerPlayer(ctx);
    const p4 = await registerPlayer(ctx);
    const p5 = await registerPlayer(ctx);

    const day = futureDate(10);
    const nextDay = futureDate(11);
    const blockDay = futureDate(12);
    const rangeEnd = blockDay;
    const farDay = futureDate(25);

    // In range: 10:00 (100000) and 18:00 peak (150000) on day, 11:00 (100000) on nextDay.
    const p1Booking = await createConfirmedBooking(ctx, p1.agent, turf.id, slotStartAt(day, '10:00'));
    const p2Booking = await createConfirmedBooking(ctx, p2.agent, turf.id, slotStartAt(day, '18:00'));
    const p3Booking = await createConfirmedBooking(ctx, p3.agent, turf.id, slotStartAt(nextDay, '11:00'));
    expect(p1Booking.amountMinor).toBe(100000);
    expect(p2Booking.amountMinor).toBe(150000);
    expect(p3Booking.amountMinor).toBe(100000);

    // In range but not counted as booked/gross: a HELD booking and an owner block.
    await createHoldFixture(ctx, p4.agent, turf.id, slotStartAt(nextDay, '18:00'));
    const block = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: blockDay, endDate: blockDay, note: 'Maintenance' });
    expect(block.status).toBe(201);

    // Outside the range / other turf: must not affect this turf's range.
    await createConfirmedBooking(ctx, p5.agent, turf.id, slotStartAt(farDay, '10:00'));
    await createConfirmedBooking(ctx, p1.agent, otherTurf.id, slotStartAt(day, '10:00'));

    // 3 days x (6 morning + 5 evening) = 33 scheduled slots; the owner block on
    // blockDay blocks bookings but still counts as scheduled and not booked.
    const beforeCancel = await getStats(owner.agent, turf.id, { from: day, to: rangeEnd });
    expect(beforeCancel.status).toBe(200);
    expect(beforeCancel.body).toEqual({
      data: {
        turfId: turf.id,
        from: day,
        to: rangeEnd,
        timezone: IST,
        currency: 'INR',
        grossCollectedMinor: 350000,
        refundedMinor: 0,
        refundPendingMinor: 0,
        refundFailedMinor: 0,
        netEarningsMinor: 350000,
        bookedSlots: 3,
        scheduledSlots: 33,
        occupancyPercent: 9.1,
      },
    });

    // Cancel the two day bookings (both outside a 24h cutoff since day is 10 days ahead).
    for (const agent of [p1.agent, p2.agent]) {
      const bookingId = agent === p1.agent ? p1Booking.bookingId : p2Booking.bookingId;
      const cancel = await agent
        .post(`/api/v1/bookings/${bookingId}/cancel`)
        .set('Origin', TEST_ORIGIN)
        .set('Idempotency-Key', newIdempotencyKey());
      expect(cancel.status).toBe(200);
    }

    // Gross still counts PAID payments; cancelled bookings no longer count as booked slots.
    const pending = await getStats(owner.agent, turf.id, { from: day, to: rangeEnd });
    expect(pending.status).toBe(200);
    expect(pending.body.data).toMatchObject({
      grossCollectedMinor: 350000,
      refundedMinor: 0,
      refundPendingMinor: 250000,
      refundFailedMinor: 0,
      netEarningsMinor: 350000,
      bookedSlots: 1,
      scheduledSlots: 33,
      occupancyPercent: 3,
    });

    // p1 refund succeeds, p2 refund fails terminally.
    await ctx.pool.query(
      `UPDATE refunds
          SET status = 'SUCCEEDED', provider_refund_id = 'rfnd_stats_ok', processed_at = now()
        WHERE payment_id = $1`,
      [p1Booking.paymentId],
    );
    await ctx.pool.query(
      `UPDATE refunds
          SET status = 'FAILED', last_error = 'gateway rejected refund'
        WHERE payment_id = $1`,
      [p2Booking.paymentId],
    );

    const settled = await getStats(owner.agent, turf.id, { from: day, to: rangeEnd });
    expect(settled.status).toBe(200);
    expect(settled.body.data).toEqual({
      turfId: turf.id,
      from: day,
      to: rangeEnd,
      timezone: IST,
      currency: 'INR',
      grossCollectedMinor: 350000,
      refundedMinor: 100000,
      refundPendingMinor: 0,
      refundFailedMinor: 150000,
      netEarningsMinor: 250000,
      bookedSlots: 1,
      scheduledSlots: 33,
      occupancyPercent: 3,
    });

    // Lone day ranges: nextDay holds only p3 (11:00), day holds no confirmed bookings.
    const dayOnly = await getStats(owner.agent, turf.id, { from: day, to: day });
    expect(dayOnly.body.data).toMatchObject({
      grossCollectedMinor: 250000,
      bookedSlots: 0,
      scheduledSlots: 11,
      occupancyPercent: 0,
    });
    const nextDayOnly = await getStats(owner.agent, turf.id, { from: nextDay, to: nextDay });
    expect(nextDayOnly.body.data).toMatchObject({
      grossCollectedMinor: 100000,
      refundedMinor: 0,
      refundFailedMinor: 0,
      bookedSlots: 1,
      scheduledSlots: 11,
      occupancyPercent: 9.1,
    });
  });

  it('defaults to the current local month of the turf and uses the current schedule', async () => {
    const owner = await createOwnerAgent(ctx);
    const created = await owner.agent
      .post('/api/v1/owner/turfs')
      .set('Origin', TEST_ORIGIN)
      .send(validTurfInput({ name: 'Draft Turf' }));
    expect(created.status).toBe(201);
    const turfId = created.body.data.id as string;

    const res = await getStats(owner.agent, turfId);
    expect(res.status).toBe(200);
    const bounds = currentMonthBoundsInZone(IST, new Date());
    expect(res.body.data).toMatchObject({
      turfId,
      from: bounds.from,
      to: bounds.to,
      timezone: IST,
      currency: 'INR',
      grossCollectedMinor: 0,
      refundedMinor: 0,
      refundPendingMinor: 0,
      refundFailedMinor: 0,
      netEarningsMinor: 0,
      bookedSlots: 0,
      occupancyPercent: 0,
    });
    const daysInMonth = Number(bounds.to.slice(8, 10));
    expect(res.body.data.scheduledSlots).toBe(daysInMonth * 11);

    // Draft turfs are still owned and visible to their owner; changing the
    // schedule changes scheduledSlots for the same range (current schedule).
    await owner.agent
      .put(`/api/v1/owner/turfs/${turfId}/opening-hours`)
      .set('Origin', TEST_ORIGIN)
      .send({ windows: [{ weekday: 1, opensAt: '06:00', closesAt: '08:00' }] });
    const after = await getStats(owner.agent, turfId, { from: '2027-01-04', to: '2027-01-10' });
    expect(after.status).toBe(200);
    expect(after.body.data.scheduledSlots).toBe(2); // One Monday x two 60-minute slots
    expect(after.body.data.occupancyPercent).toBe(0);

    // A range of days without any opening windows has 0 scheduled slots and 0 occupancy.
    const closedDay = await getStats(owner.agent, turfId, { from: '2027-01-05', to: '2027-01-05' });
    expect(closedDay.status).toBe(200);
    expect(closedDay.body.data).toMatchObject({ scheduledSlots: 0, bookedSlots: 0, occupancyPercent: 0 });
  });

  it('buckets bookings by local date in the turf timezone, not UTC date', async () => {
    const zone = 'America/New_York';
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent, { name: 'Liberty Turf', timezone: zone });
    const player = await registerPlayer(ctx);

    const localDay = futureDate(10, zone);
    const nextLocalDay = futureDate(11, zone);
    const startAt = slotStartAt(localDay, '20:00', zone);
    // 20:00 in New York is already the next UTC calendar date.
    expect(startAt.slice(0, 10)).toBe(nextLocalDay);

    const booking = await createConfirmedBooking(ctx, player.agent, turf.id, startAt);
    expect(booking.amountMinor).toBe(150000);

    const localRange = await getStats(owner.agent, turf.id, { from: localDay, to: localDay });
    expect(localRange.status).toBe(200);
    expect(localRange.body.data).toMatchObject({
      from: localDay,
      to: localDay,
      timezone: zone,
      grossCollectedMinor: 150000,
      bookedSlots: 1,
      scheduledSlots: 11,
      occupancyPercent: 9.1,
    });

    const utcDayRange = await getStats(owner.agent, turf.id, { from: nextLocalDay, to: nextLocalDay });
    expect(utcDayRange.status).toBe(200);
    expect(utcDayRange.body.data).toMatchObject({
      grossCollectedMinor: 0,
      bookedSlots: 0,
      scheduledSlots: 11,
      occupancyPercent: 0,
    });
  });

  it('validates query parameters and enforces authentication, role, and turf ownership', async () => {
    const owner = await createOwnerAgent(ctx);
    const otherOwner = await createOwnerAgent(ctx);
    const player = await registerPlayer(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);

    const unauth = await getStats(request.agent(ctx.app), turf.id);
    expect(unauth.status).toBe(401);
    expect(unauth.body.error.code).toBe('UNAUTHENTICATED');

    const asPlayer = await getStats(player.agent, turf.id);
    expect(asPlayer.status).toBe(403);
    expect(asPlayer.body.error.code).toBe('FORBIDDEN');

    const asOtherOwner = await getStats(otherOwner.agent, turf.id);
    expect(asOtherOwner.status).toBe(404);
    expect(asOtherOwner.body.error.code).toBe('NOT_FOUND');

    const unknownTurf = await getStats(owner.agent, '00000000-0000-4000-8000-000000000000');
    expect(unknownTurf.status).toBe(404);

    const badId = await getStats(owner.agent, 'not-a-uuid');
    expect(badId.status).toBe(400);
    expect(badId.body.error.code).toBe('VALIDATION_ERROR');

    const invalidQueries: Array<Record<string, string>> = [
      { from: '2027-01-01' },
      { to: '2027-01-31' },
      { from: '2027-02-01', to: '2027-01-01' },
      { from: '2027-02-30', to: '2027-03-01' },
      { from: '2027-01-01', to: '2028-01-02' }, // 367 days inclusive
      { from: '2027-01-01', to: 'not-a-date' },
    ];
    for (const query of invalidQueries) {
      const res = await getStats(owner.agent, turf.id, query);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }

    // 366 days inclusive is allowed (2028 is a leap year).
    const maxRange = await getStats(owner.agent, turf.id, { from: '2028-01-01', to: '2028-12-31' });
    expect(maxRange.status).toBe(200);
    expect(maxRange.body.data.scheduledSlots).toBe(366 * 11);

    // Blank query values are treated as absent (default range).
    const blank = await getStats(owner.agent, turf.id, { from: '', to: '' });
    expect(blank.status).toBe(200);
  });
});
