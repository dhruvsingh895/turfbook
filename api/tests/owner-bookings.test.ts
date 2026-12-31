import { DateTime } from 'luxon';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sweepExpiredHolds } from '../src/services/waitlist.service';
import {
  createConfirmedBooking,
  createHoldFixture,
  createOwnerAgent,
  createPublishedTurf,
  createTestContext,
  expireHoldInDb,
  futureDate,
  IST,
  newIdempotencyKey,
  registerPlayer,
  resetState,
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

describe('GET /owner/turfs/:id/bookings', () => {
  it('lists bookings in the local date range with player details, filters, and pagination', async () => {
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const otherTurf = await createPublishedTurf(ctx, owner.agent, { name: 'Second Turf' });
    const p1 = await registerPlayer(ctx, { fullName: 'Asha Rao' });
    const p2 = await registerPlayer(ctx, { fullName: 'Bilal Khan' });
    const p3 = await registerPlayer(ctx, { fullName: 'Chitra Iyer' });
    const p4 = await registerPlayer(ctx, { fullName: 'Dev Mehta' });

    const day = futureDate(10);
    const nextDay = futureDate(11);

    const confirmed = await createConfirmedBooking(ctx, p1.agent, turf.id, slotStartAt(day, '10:00'));
    const held = await createHoldFixture(ctx, p2.agent, turf.id, slotStartAt(day, '11:00'));
    const cancelled = await createConfirmedBooking(ctx, p3.agent, turf.id, slotStartAt(day, '18:00'));
    const cancelRes = await p3.agent
      .post(`/api/v1/bookings/${cancelled.bookingId}/cancel`)
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', newIdempotencyKey());
    expect(cancelRes.status).toBe(200);
    const expiredHold = await createHoldFixture(ctx, p4.agent, turf.id, slotStartAt(day, '19:00'));
    await expireHoldInDb(ctx, expiredHold.bookingId);
    const sweep = await sweepExpiredHolds(ctx.pool);
    expect(sweep.expiredHolds).toBe(1);

    // Same owner's other turf booking and an owner block must not appear.
    const otherTurfBooking = await createHoldFixture(ctx, p1.agent, otherTurf.id, slotStartAt(day, '10:00'));
    expect(otherTurfBooking.bookingId).toBeTruthy();
    const block = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: nextDay, endDate: nextDay, note: 'Maintenance' });
    expect(block.status).toBe(201);

    const list = await owner.agent
      .get(`/api/v1/owner/turfs/${turf.id}/bookings`)
      .query({ from: day, to: nextDay })
      .set('Origin', TEST_ORIGIN);
    expect(list.status).toBe(200);
    expect(list.body.pagination).toEqual({ page: 1, limit: 20, total: 4, totalPages: 1 });
    expect(list.body.data.map((booking: any) => booking.id)).toEqual([
      expiredHold.bookingId,
      cancelled.bookingId,
      held.bookingId,
      confirmed.bookingId,
    ]);
    const byId = new Map<string, any>(list.body.data.map((booking: any) => [booking.id, booking]));
    expect(byId.get(confirmed.bookingId)).toMatchObject({
      status: 'CONFIRMED',
      startAt: new Date(slotStartAt(day, '10:00')).toISOString(),
      holdExpiresAt: null,
      payment: { status: 'PAID', amountMinor: confirmed.amountMinor },
      refunds: [],
      player: { id: p1.user.id, fullName: 'Asha Rao', email: p1.email },
    });
    expect(byId.get(held.bookingId)).toMatchObject({
      status: 'HELD',
      payment: { status: 'CREATED' },
      player: { id: p2.user.id, fullName: 'Bilal Khan', email: p2.email },
    });
    expect(byId.get(held.bookingId).holdExpiresAt).not.toBeNull();
    expect(byId.get(cancelled.bookingId)).toMatchObject({
      status: 'CANCELLED',
      cancellationReason: 'PLAYER_CANCELLED',
      payment: { status: 'PAID' },
      player: { id: p3.user.id, fullName: 'Chitra Iyer', email: p3.email },
    });
    expect(byId.get(cancelled.bookingId).refunds).toHaveLength(1);
    expect(byId.get(cancelled.bookingId).refunds[0]).toMatchObject({
      amountMinor: cancelled.amountMinor,
      status: 'PENDING',
      reason: 'PLAYER_CANCELLED',
    });
    expect(byId.get(expiredHold.bookingId)).toMatchObject({
      status: 'EXPIRED',
      payment: { status: 'CLOSED' },
      player: { id: p4.user.id, fullName: 'Dev Mehta', email: p4.email },
    });

    const byStatus = async (status: string) => {
      const res = await owner.agent
        .get(`/api/v1/owner/turfs/${turf.id}/bookings`)
        .query({ from: day, to: nextDay, status })
        .set('Origin', TEST_ORIGIN);
      expect(res.status).toBe(200);
      return res.body.data.map((booking: any) => booking.id);
    };
    expect(await byStatus('CONFIRMED')).toEqual([confirmed.bookingId]);
    expect(await byStatus('HELD')).toEqual([held.bookingId]);
    expect(await byStatus('CANCELLED')).toEqual([cancelled.bookingId]);
    expect(await byStatus('EXPIRED')).toEqual([expiredHold.bookingId]);

    const page2 = await owner.agent
      .get(`/api/v1/owner/turfs/${turf.id}/bookings`)
      .query({ from: day, to: nextDay, page: 2, limit: 2 })
      .set('Origin', TEST_ORIGIN);
    expect(page2.status).toBe(200);
    expect(page2.body.pagination).toEqual({ page: 2, limit: 2, total: 4, totalPages: 2 });
    expect(page2.body.data.map((booking: any) => booking.id)).toEqual([held.bookingId, confirmed.bookingId]);
  });

  it('defaults to the current local month of the turf and validates query parameters', async () => {
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const player = await registerPlayer(ctx);

    const now = DateTime.now().setZone(IST);
    const currentMonthSlot = now.startOf('month').set({ hour: 10, minute: 0, second: 0, millisecond: 0 });
    const nextMonthSlot = now.plus({ months: 1 }).startOf('month').set({ hour: 10, minute: 0, second: 0, millisecond: 0 });

    const inCurrentMonth = await createConfirmedBooking(
      ctx,
      player.agent,
      turf.id,
      slotStartAt(futureDate(10), '10:00'),
    );
    await ctx.pool.query('UPDATE reservations SET start_at = $2, end_at = $3 WHERE id = $1', [
      inCurrentMonth.bookingId,
      currentMonthSlot.toUTC().toISO(),
      currentMonthSlot.plus({ hours: 1 }).toUTC().toISO(),
    ]);
    const inNextMonth = await createHoldFixture(ctx, player.agent, turf.id, slotStartAt(futureDate(10), '11:00'));
    await ctx.pool.query('UPDATE reservations SET start_at = $2, end_at = $3 WHERE id = $1', [
      inNextMonth.bookingId,
      nextMonthSlot.toUTC().toISO(),
      nextMonthSlot.plus({ hours: 1 }).toUTC().toISO(),
    ]);

    const defaultList = await owner.agent
      .get(`/api/v1/owner/turfs/${turf.id}/bookings`)
      .set('Origin', TEST_ORIGIN);
    expect(defaultList.status).toBe(200);
    expect(defaultList.body.pagination.total).toBe(1);
    expect(defaultList.body.data[0].id).toBe(inCurrentMonth.bookingId);

    const explicit = await owner.agent
      .get(`/api/v1/owner/turfs/${turf.id}/bookings`)
      .query({ from: currentMonthSlot.toISODate(), to: nextMonthSlot.toISODate() })
      .set('Origin', TEST_ORIGIN);
    expect(explicit.status).toBe(200);
    expect(explicit.body.pagination.total).toBe(2);
    expect(explicit.body.data.map((booking: any) => booking.id)).toEqual([
      inNextMonth.bookingId,
      inCurrentMonth.bookingId,
    ]);

    const invalidQueries: Array<Record<string, string>> = [
      { from: futureDate(10) },
      { to: futureDate(10) },
      { from: futureDate(11), to: futureDate(10) },
      { from: futureDate(10), to: futureDate(400) },
      { from: '2026-13-40', to: futureDate(10) },
      { from: futureDate(10), to: futureDate(11), status: 'BLOCKED' },
      { from: futureDate(10), to: futureDate(11), limit: '101' },
    ];
    for (const query of invalidQueries) {
      const res = await owner.agent
        .get(`/api/v1/owner/turfs/${turf.id}/bookings`)
        .query(query)
        .set('Origin', TEST_ORIGIN);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('enforces the OWNER role and turf ownership', async () => {
    const owner = await createOwnerAgent(ctx);
    const otherOwner = await createOwnerAgent(ctx);
    const player = await registerPlayer(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);

    const asPlayer = await player.agent
      .get(`/api/v1/owner/turfs/${turf.id}/bookings`)
      .set('Origin', TEST_ORIGIN);
    expect(asPlayer.status).toBe(403);
    expect(asPlayer.body.error.code).toBe('FORBIDDEN');

    const unauthenticated = await request(ctx.app)
      .get(`/api/v1/owner/turfs/${turf.id}/bookings`)
      .set('Origin', TEST_ORIGIN);
    expect(unauthenticated.status).toBe(401);

    const asOtherOwner = await otherOwner.agent
      .get(`/api/v1/owner/turfs/${turf.id}/bookings`)
      .set('Origin', TEST_ORIGIN);
    expect(asOtherOwner.status).toBe(404);

    const unknown = await owner.agent
      .get('/api/v1/owner/turfs/00000000-0000-4000-8000-000000000000/bookings')
      .set('Origin', TEST_ORIGIN);
    expect(unknown.status).toBe(404);

    const badId = await owner.agent.get('/api/v1/owner/turfs/not-a-uuid/bookings').set('Origin', TEST_ORIGIN);
    expect(badId.status).toBe(400);
  });
});
