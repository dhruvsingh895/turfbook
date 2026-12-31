import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashRequestBody } from '../src/services/idempotency';
import { addDays } from '../src/services/time';
import {
  createAdminAgent,
  createOwnerAgent,
  createPublishedTurf,
  createTestContext,
  futureDate,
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

type Agent = ReturnType<typeof request.agent>;

function postBooking(agent: Agent, body: Record<string, unknown>, key: string) {
  return agent
    .post('/api/v1/bookings')
    .set('Origin', TEST_ORIGIN)
    .set('Idempotency-Key', key)
    .send(body);
}

async function countRows(table: string): Promise<number> {
  const result = await ctx.pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM ${table}`);
  return Number(result.rows[0]?.count ?? 0);
}

async function setupTurf() {
  const owner = await createOwnerAgent(ctx);
  const turf = await createPublishedTurf(ctx, owner.agent);
  return { owner, turf };
}

describe('creating holds', () => {
  it('creates a hold with payment row and price snapshot, and replays idempotent retries', async () => {
    const { turf } = await setupTurf();
    const player = await registerPlayer(ctx);
    const date = futureDate(7);
    const startAt = slotStartAt(date, '06:00');
    const key = randomUUID();

    const res = await postBooking(player.agent, { turfId: turf.id, startAt }, key);
    expect(res.status).toBe(201);
    const { booking, payment } = res.body.data;
    expect(booking).toMatchObject({
      turfId: turf.id,
      turf: { id: turf.id, name: turf.name, city: turf.city, timezone: turf.timezone },
      playerId: player.user.id,
      status: 'HELD',
      startAt,
      endAt: slotStartAt(date, '07:00'),
      currency: 'INR',
      amountMinor: 100000,
      priceBreakdown: [{ peak: false, priceMinor: 100000 }],
      refunds: [],
      cancelledAt: null,
      cancellationReason: null,
    });
    expect(booking).not.toHaveProperty('player');
    expect(payment).toMatchObject({ status: 'CREATED', amountMinor: 100000, currency: 'INR', paidAt: null });
    expect(typeof payment.id).toBe('string');
    expect(booking.payment).toEqual(payment);

    // Hold lifetime is the configured 600 seconds, measured against X-Server-Time.
    const serverTime = new Date(String(res.headers['x-server-time'])).getTime();
    const holdDelta = new Date(booking.holdExpiresAt).getTime() - serverTime;
    expect(holdDelta).toBeGreaterThanOrEqual(599_000);
    expect(holdDelta).toBeLessThanOrEqual(602_000);

    const reservation = await ctx.pool.query<{ status: string; ttl: string; amount_minor: number; price_breakdown: unknown }>(
      `SELECT status, EXTRACT(EPOCH FROM hold_expires_at - created_at)::text AS ttl, amount_minor, price_breakdown
         FROM reservations WHERE id = $1`,
      [booking.id],
    );
    expect(reservation.rows[0]).toMatchObject({ status: 'HELD', amount_minor: 100000 });
    expect(Number(reservation.rows[0]?.ttl)).toBe(600);
    expect(reservation.rows[0]?.price_breakdown).toEqual([{ peak: false, priceMinor: 100000 }]);

    const paymentRow = await ctx.pool.query<{ status: string; amount_minor: number; provider_order_id: string | null }>(
      'SELECT status, amount_minor, provider_order_id FROM payments WHERE reservation_id = $1',
      [booking.id],
    );
    expect(paymentRow.rows[0]).toEqual({ status: 'CREATED', amount_minor: 100000, provider_order_id: null });

    const idem = await ctx.pool.query<{ status: string; response_status: number; response_body: unknown }>(
      'SELECT status, response_status, response_body FROM idempotency_keys WHERE user_id = $1 AND scope = $2 AND key = $3',
      [player.user.id, 'POST /api/v1/bookings', key],
    );
    expect(idem.rows[0]?.status).toBe('COMPLETED');
    expect(idem.rows[0]?.response_status).toBe(201);
    expect(idem.rows[0]?.response_body).toEqual(res.body);
    expect(await countRows('outbox_messages')).toBe(0);

    // Exact replay: same status and body, no new rows.
    const replay = await postBooking(player.agent, { turfId: turf.id, startAt }, key);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(res.body);
    expect(await countRows('reservations')).toBe(1);
    expect(await countRows('payments')).toBe(1);
    expect(await countRows('idempotency_keys')).toBe(1);

    // Same key with a different body is rejected.
    const reused = await postBooking(player.agent, { turfId: turf.id, startAt: slotStartAt(date, '07:00') }, key);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(reused.body.error.details).toEqual({ reason: 'body_mismatch' });
    expect(await countRows('reservations')).toBe(1);

    // A new key for the taken slot conflicts without leaving any row behind.
    const conflict = await postBooking(player.agent, { turfId: turf.id, startAt }, randomUUID());
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('SLOT_UNAVAILABLE');
    expect(conflict.body.error.details).toEqual({ turfId: turf.id, startAt });
    expect(await countRows('reservations')).toBe(1);
    expect(await countRows('idempotency_keys')).toBe(1);

    // Peak slot uses the peak rule and snapshot; a startAt without milliseconds is accepted.
    const peakStart = slotStartAt(date, '18:00').replace('.000Z', 'Z');
    const peak = await postBooking(player.agent, { turfId: turf.id, startAt: peakStart }, randomUUID());
    expect(peak.status).toBe(201);
    expect(peak.body.data.booking).toMatchObject({
      startAt: slotStartAt(date, '18:00'),
      amountMinor: 150000,
      priceBreakdown: [{ peak: true, priceMinor: 150000 }],
      status: 'HELD',
    });
    expect(peak.body.data.payment).toMatchObject({ status: 'CREATED', amountMinor: 150000 });
  });

  it('validates auth, the idempotency header, body shape, and slot eligibility without writing rows', async () => {
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const player = await registerPlayer(ctx);
    const date = futureDate(7);
    const validBody = { turfId: turf.id, startAt: slotStartAt(date, '06:00') };

    const anon = await request(ctx.app)
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send(validBody);
    expect(anon.status).toBe(401);

    const missingKey = await player.agent.post('/api/v1/bookings').set('Origin', TEST_ORIGIN).send(validBody);
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('VALIDATION_ERROR');
    expect(missingKey.body.error.details.fields[0].path).toBe('Idempotency-Key');

    for (const badKey of ['short', 'has space 12345', 'x'.repeat(256)]) {
      const res = await postBooking(player.agent, validBody, badKey);
      expect(res.status, `key "${badKey.slice(0, 20)}"`).toBe(400);
      expect(res.body.error.details.fields[0].path).toBe('Idempotency-Key');
    }

    const bodyCases: Array<{ body: Record<string, unknown>; field: string }> = [
      { body: { ...validBody, extra: true }, field: 'extra' },
      { body: { startAt: validBody.startAt }, field: 'turfId' },
      { body: { turfId: 'not-a-uuid', startAt: validBody.startAt }, field: 'turfId' },
      { body: { turfId: turf.id }, field: 'startAt' },
      { body: { turfId: turf.id, startAt: '2027-01-04T06:00:00+05:30' }, field: 'startAt' },
      { body: { turfId: turf.id, startAt: 'tomorrow' }, field: 'startAt' },
      { body: { turfId: turf.id, startAt: validBody.startAt.replace('Z', 'z') }, field: 'startAt' },
    ];
    for (const testCase of bodyCases) {
      const res = await postBooking(player.agent, testCase.body, randomUUID());
      expect(res.status, testCase.field).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      const paths = (res.body.error.details.fields as Array<{ path: string }>).map((item) => item.path);
      expect(paths, testCase.field).toContain(testCase.field);
    }

    // Unknown turf is 404, and the failed transaction leaves no idempotency row:
    // the very same key succeeds when retried with a real turf.
    const unknownTurfKey = randomUUID();
    const unknownTurf = await postBooking(player.agent, { turfId: randomUUID(), startAt: validBody.startAt }, unknownTurfKey);
    expect(unknownTurf.status).toBe(404);
    expect(unknownTurf.body.error.code).toBe('NOT_FOUND');
    expect(await countRows('idempotency_keys')).toBe(0);

    // Draft and inactive turfs report INVALID_SLOT. A second player keeps each
    // user under the 20-per-minute hold-creation limit in this long test.
    const player2 = await registerPlayer(ctx);
    const draft = await owner.agent
      .post('/api/v1/owner/turfs')
      .set('Origin', TEST_ORIGIN)
      .send(validTurfInput({ name: 'Draft Turf' }));
    expect(draft.status).toBe(201);
    const onDraft = await postBooking(player2.agent, { turfId: draft.body.data.id, startAt: validBody.startAt }, randomUUID());
    expect(onDraft.status).toBe(422);
    expect(onDraft.body.error.code).toBe('INVALID_SLOT');

    await owner.agent.patch(`/api/v1/owner/turfs/${turf.id}`).set('Origin', TEST_ORIGIN).send({ status: 'INACTIVE' });
    const onInactive = await postBooking(player2.agent, validBody, randomUUID());
    expect(onInactive.status).toBe(422);
    expect(onInactive.body.error.code).toBe('INVALID_SLOT');
    await owner.agent.patch(`/api/v1/owner/turfs/${turf.id}`).set('Origin', TEST_ORIGIN).send({ status: 'ACTIVE' });

    // Non-canonical or past start instants.
    const badTimes = [
      slotStartAt(date, '06:30'),
      slotStartAt(date, '07:30'),
      slotStartAt(date, '05:00'),
      slotStartAt(date, '12:00'),
      slotStartAt(date, '17:00'),
      slotStartAt(addDays(date, -30), '06:00'),
      slotStartAt(date, '06:00').replace('.000Z', '.500Z'),
    ];
    for (const startAt of badTimes) {
      const res = await postBooking(player2.agent, { turfId: turf.id, startAt }, randomUUID());
      expect(res.status, startAt).toBe(422);
      expect(res.body.error.code).toBe('INVALID_SLOT');
    }

    expect(await countRows('reservations')).toBe(0);
    expect(await countRows('payments')).toBe(0);
    expect(await countRows('idempotency_keys')).toBe(0);

    // The key that hit the 404 can be reused once the request is valid.
    const retried = await postBooking(player.agent, validBody, unknownTurfKey);
    expect(retried.status).toBe(201);
    expect(await countRows('reservations')).toBe(1);
  });

  it('returns REQUEST_IN_PROGRESS for a stale in-progress record and treats expired records as fresh', async () => {
    const { turf } = await setupTurf();
    const player = await registerPlayer(ctx);
    const date = futureDate(7);
    const startAt = slotStartAt(date, '06:00');
    const normalizedStart = new Date(startAt).toISOString();

    const staleKey = randomUUID();
    await ctx.pool.query(
      `INSERT INTO idempotency_keys (user_id, scope, key, request_hash) VALUES ($1, 'POST /api/v1/bookings', $2, $3)`,
      [player.user.id, staleKey, hashRequestBody({ turfId: turf.id, startAt: normalizedStart })],
    );
    const inProgress = await postBooking(player.agent, { turfId: turf.id, startAt }, staleKey);
    expect(inProgress.status).toBe(409);
    expect(inProgress.body.error.code).toBe('REQUEST_IN_PROGRESS');
    expect(await countRows('reservations')).toBe(0);

    // Completed record past its 24h retention behaves like a brand-new key.
    const key = randomUUID();
    const first = await postBooking(player.agent, { turfId: turf.id, startAt }, key);
    expect(first.status).toBe(201);
    await ctx.pool.query(
      "UPDATE idempotency_keys SET expires_at = now() - interval '1 hour' WHERE user_id = $1 AND key = $2",
      [player.user.id, key],
    );
    const secondStart = slotStartAt(date, '07:00');
    const second = await postBooking(player.agent, { turfId: turf.id, startAt: secondStart }, key);
    expect(second.status).toBe(201);
    expect(second.body.data.booking.id).not.toBe(first.body.data.booking.id);
    expect(second.body.data.booking.startAt).toBe(secondStart);
    expect(await countRows('reservations')).toBe(2);

    // The refreshed record now replays the second response.
    const replay = await postBooking(player.agent, { turfId: turf.id, startAt: secondStart }, key);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(second.body);
    expect(await countRows('reservations')).toBe(2);
  });

  it('lets only one of two players hold the same slot concurrently, without blocking adjacent slots', async () => {
    const { turf } = await setupTurf();
    const playerA = await registerPlayer(ctx);
    const playerB = await registerPlayer(ctx);
    const date = futureDate(7);
    const startAt = slotStartAt(date, '06:00');

    const [a, b] = await Promise.all([
      postBooking(playerA.agent, { turfId: turf.id, startAt }, randomUUID()),
      postBooking(playerB.agent, { turfId: turf.id, startAt }, randomUUID()),
    ]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    expect(statuses).toEqual([201, 409]);
    const winner = a.status === 201 ? a : b;
    const loser = a.status === 201 ? b : a;
    expect(loser.body.error.code).toBe('SLOT_UNAVAILABLE');
    expect(winner.body.data.booking).toMatchObject({ startAt, status: 'HELD' });

    const held = await ctx.pool.query<{ id: string }>(
      "SELECT id FROM reservations WHERE turf_id = $1 AND start_at = $2 AND status = 'HELD'",
      [turf.id, startAt],
    );
    expect(held.rowCount).toBe(1);
    expect(await countRows('payments')).toBe(1);
    const completed = await ctx.pool.query<{ status: string }>('SELECT status FROM idempotency_keys');
    expect(completed.rows).toEqual([{ status: 'COMPLETED' }]);

    // The adjacent slot is not blocked (half-open ranges).
    const adjacent = await postBooking(playerA.agent, { turfId: turf.id, startAt: slotStartAt(date, '07:00') }, randomUUID());
    expect(adjacent.status).toBe(201);

    const availability = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${date}&to=${date}`);
    const six = availability.body.data.days[0].slots.find((slot: { localStart: string }) => slot.localStart === '06:00');
    const seven = availability.body.data.days[0].slots.find((slot: { localStart: string }) => slot.localStart === '07:00');
    expect(six).toMatchObject({ status: 'HELD', canJoinWaitlist: true });
    expect(seven).toMatchObject({ status: 'HELD', canJoinWaitlist: true });
  });

  it('replays concurrent duplicate requests with the same player and key', async () => {
    const { turf } = await setupTurf();
    const player = await registerPlayer(ctx);
    const date = futureDate(7);
    const body = { turfId: turf.id, startAt: slotStartAt(date, '06:00') };
    const key = randomUUID();

    const responses = await Promise.all([
      postBooking(player.agent, body, key),
      postBooking(player.agent, body, key),
      postBooking(player.agent, body, key),
    ]);
    expect(responses.map((res) => res.status)).toEqual([201, 201, 201]);
    const ids = new Set(responses.map((res) => res.body.data.booking.id));
    expect(ids.size).toBe(1);
    expect(responses[1]!.body).toEqual(responses[0]!.body);
    expect(responses[2]!.body).toEqual(responses[0]!.body);
    expect(await countRows('reservations')).toBe(1);
    expect(await countRows('payments')).toBe(1);
    expect(await countRows('idempotency_keys')).toBe(1);
  });

  it('expires stale holds on the target range before inserting a new hold', async () => {
    const { turf } = await setupTurf();
    const playerA = await registerPlayer(ctx);
    const playerB = await registerPlayer(ctx);
    const date = futureDate(7);

    const first = await postBooking(playerA.agent, { turfId: turf.id, startAt: slotStartAt(date, '07:00') }, randomUUID());
    expect(first.status).toBe(201);
    const oldBookingId = first.body.data.booking.id as string;
    const oldPaymentId = first.body.data.payment.id as string;
    await ctx.pool.query("UPDATE reservations SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [oldBookingId]);
    await ctx.pool.query("UPDATE payments SET status = 'PENDING', provider_order_id = 'order_stale_1' WHERE id = $1", [oldPaymentId]);

    const second = await postBooking(playerB.agent, { turfId: turf.id, startAt: slotStartAt(date, '07:00') }, randomUUID());
    expect(second.status).toBe(201);

    const oldReservation = await ctx.pool.query<{ status: string; hold_expires_at: Date | null }>(
      'SELECT status, hold_expires_at FROM reservations WHERE id = $1',
      [oldBookingId],
    );
    expect(oldReservation.rows[0]).toEqual({ status: 'EXPIRED', hold_expires_at: null });
    const oldPayment = await ctx.pool.query<{ status: string; closed_at: Date | null; provider_order_id: string | null }>(
      'SELECT status, closed_at, provider_order_id FROM payments WHERE id = $1',
      [oldPaymentId],
    );
    expect(oldPayment.rows[0]?.status).toBe('CLOSED');
    expect(oldPayment.rows[0]?.closed_at).not.toBeNull();
    expect(oldPayment.rows[0]?.provider_order_id).toBe('order_stale_1');
    expect(second.body.data.booking).toMatchObject({ status: 'HELD', startAt: slotStartAt(date, '07:00') });
    expect(await countRows('reservations')).toBe(2);

    // Stale holds outside the requested slot are left untouched.
    const elsewhere = await postBooking(playerA.agent, { turfId: turf.id, startAt: slotStartAt(date, '09:00') }, randomUUID());
    expect(elsewhere.status).toBe(201);
    const elsewhereId = elsewhere.body.data.booking.id as string;
    await ctx.pool.query("UPDATE reservations SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [elsewhereId]);
    const otherSlot = await postBooking(playerB.agent, { turfId: turf.id, startAt: slotStartAt(date, '10:00') }, randomUUID());
    expect(otherSlot.status).toBe(201);
    const stillHeld = await ctx.pool.query<{ status: string }>('SELECT status FROM reservations WHERE id = $1', [elsewhereId]);
    expect(stillHeld.rows[0]?.status).toBe('HELD');

    // Booking detail still reflects the expired hold until it is swept.
    const expiredDetail = await playerA.agent.get(`/api/v1/bookings/${oldBookingId}`);
    expect(expiredDetail.status).toBe(200);
    expect(expiredDetail.body.data.status).toBe('EXPIRED');
    expect(expiredDetail.body.data.holdExpiresAt).toBeNull();
    expect(expiredDetail.body.data.payment).toMatchObject({ status: 'CLOSED' });
  });

  it('rate limits hold creation to 20 per minute per user', async () => {
    const { turf } = await setupTurf();
    const playerA = await registerPlayer(ctx);
    const playerB = await registerPlayer(ctx);
    const date = futureDate(7);

    await ctx.redis.set(`rl:bookings_create:${playerA.user.id}`, '20', 'EX', 60);
    const limited = await postBooking(playerA.agent, { turfId: turf.id, startAt: slotStartAt(date, '06:00') }, randomUUID());
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
    expect(limited.headers['ratelimit-limit']).toBe('20');
    expect(limited.headers['ratelimit-remaining']).toBe('0');
    expect(await countRows('reservations')).toBe(0);

    // Another player has an independent budget.
    const other = await postBooking(playerB.agent, { turfId: turf.id, startAt: slotStartAt(date, '06:00') }, randomUUID());
    expect(other.status).toBe(201);
  });
});

describe('reading bookings', () => {
  it('lists own bookings newest first, with scope/status filters and pagination', async () => {
    const { turf } = await setupTurf();
    const playerA = await registerPlayer(ctx, { fullName: 'Asha Player' });
    const playerB = await registerPlayer(ctx, { fullName: 'Bilal Player' });
    const date = futureDate(7);
    const nextDate = addDays(date, 1);

    const first = await postBooking(playerA.agent, { turfId: turf.id, startAt: slotStartAt(date, '06:00') }, randomUUID());
    const second = await postBooking(playerA.agent, { turfId: turf.id, startAt: slotStartAt(date, '07:00') }, randomUUID());
    const third = await postBooking(playerA.agent, { turfId: turf.id, startAt: slotStartAt(nextDate, '06:00') }, randomUUID());
    const foreign = await postBooking(playerB.agent, { turfId: turf.id, startAt: slotStartAt(date, '08:00') }, randomUUID());
    for (const res of [first, second, third, foreign]) expect(res.status).toBe(201);
    const id1 = first.body.data.booking.id as string;
    const id2 = second.body.data.booking.id as string;
    const id3 = third.body.data.booking.id as string;
    const idForeign = foreign.body.data.booking.id as string;

    await ctx.pool.query("UPDATE reservations SET status = 'CONFIRMED', hold_expires_at = NULL WHERE id = $1", [id2]);
    await ctx.pool.query(
      `UPDATE reservations
          SET status = 'CANCELLED', hold_expires_at = NULL, cancelled_at = now(), cancelled_by_user_id = $2,
              cancellation_reason = 'PLAYER_CANCELLED'
        WHERE id = $1`,
      [id3, playerA.user.id],
    );

    const all = await playerA.agent.get('/api/v1/bookings');
    expect(all.status).toBe(200);
    expect(all.body.data.map((item: { id: string }) => item.id)).toEqual([id3, id2, id1]);
    expect(all.body.pagination).toEqual({ page: 1, limit: 20, total: 3, totalPages: 1 });
    for (const item of all.body.data) {
      expect(item).not.toHaveProperty('player');
      expect(item.payment).toBeDefined();
      expect(Array.isArray(item.refunds)).toBe(true);
    }
    expect(all.body.data[0]).toMatchObject({ id: id3, status: 'CANCELLED', cancellationReason: 'PLAYER_CANCELLED' });
    expect(all.body.data[0].cancelledAt).not.toBeNull();
    expect(all.body.data[1]).toMatchObject({ id: id2, status: 'CONFIRMED', holdExpiresAt: null });

    const upcoming = await playerA.agent.get('/api/v1/bookings?scope=upcoming');
    expect(upcoming.body.data.map((item: { id: string }) => item.id)).toEqual([id2, id1]);
    const past = await playerA.agent.get('/api/v1/bookings?scope=past');
    expect(past.body.data.map((item: { id: string }) => item.id)).toEqual([id3]);

    const confirmed = await playerA.agent.get('/api/v1/bookings?status=CONFIRMED');
    expect(confirmed.body.data.map((item: { id: string }) => item.id)).toEqual([id2]);
    const held = await playerA.agent.get('/api/v1/bookings?status=HELD');
    expect(held.body.data.map((item: { id: string }) => item.id)).toEqual([id1]);
    const cancelled = await playerA.agent.get('/api/v1/bookings?scope=upcoming&status=CANCELLED');
    expect(cancelled.body.data).toEqual([]);
    expect(cancelled.body.pagination.total).toBe(0);

    const page1 = await playerA.agent.get('/api/v1/bookings?limit=2&page=1');
    expect(page1.body.data.map((item: { id: string }) => item.id)).toEqual([id3, id2]);
    expect(page1.body.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2 });
    const page2 = await playerA.agent.get('/api/v1/bookings?limit=2&page=2');
    expect(page2.body.data.map((item: { id: string }) => item.id)).toEqual([id1]);

    const bList = await playerB.agent.get('/api/v1/bookings');
    expect(bList.body.data.map((item: { id: string }) => item.id)).toEqual([idForeign]);

    expect((await playerA.agent.get('/api/v1/bookings?scope=bogus')).status).toBe(400);
    expect((await playerA.agent.get('/api/v1/bookings?status=BLOCKED')).status).toBe(400);
    expect((await playerA.agent.get('/api/v1/bookings?limit=101')).status).toBe(400);
    expect((await playerA.agent.get('/api/v1/bookings?page=0')).status).toBe(400);
    expect((await request(ctx.app).get('/api/v1/bookings')).status).toBe(401);
  });

  it('shows booking detail to the player, the turf owner, and admins only', async () => {
    const { owner, turf } = await setupTurf();
    const otherOwner = await createOwnerAgent(ctx);
    const player = await registerPlayer(ctx, { fullName: 'Asha Rao' });
    const otherPlayer = await registerPlayer(ctx);
    const admin = await createAdminAgent(ctx);
    const date = futureDate(7);

    const created = await postBooking(player.agent, { turfId: turf.id, startAt: slotStartAt(date, '06:00') }, randomUUID());
    expect(created.status).toBe(201);
    const bookingId = created.body.data.booking.id as string;

    const playerView = await player.agent.get(`/api/v1/bookings/${bookingId}`);
    expect(playerView.status).toBe(200);
    expect(playerView.body.data).toMatchObject({ id: bookingId, playerId: player.user.id, status: 'HELD' });
    expect(playerView.body.data).not.toHaveProperty('player');
    expect(playerView.body.data.payment).toMatchObject({ status: 'CREATED', amountMinor: 100000 });

    const strangerView = await otherPlayer.agent.get(`/api/v1/bookings/${bookingId}`);
    expect(strangerView.status).toBe(404);
    expect(strangerView.body.error.code).toBe('NOT_FOUND');

    const ownerView = await owner.agent.get(`/api/v1/bookings/${bookingId}`);
    expect(ownerView.status).toBe(200);
    expect(ownerView.body.data.player).toEqual({ id: player.user.id, fullName: 'Asha Rao', email: player.email });
    expect(ownerView.body.data).toMatchObject({ id: bookingId, status: 'HELD', amountMinor: 100000 });

    const adminView = await admin.agent.get(`/api/v1/bookings/${bookingId}`);
    expect(adminView.status).toBe(200);
    expect(adminView.body.data.player).toEqual({ id: player.user.id, fullName: 'Asha Rao', email: player.email });

    const otherOwnerView = await otherOwner.agent.get(`/api/v1/bookings/${bookingId}`);
    expect(otherOwnerView.status).toBe(404);

    expect((await player.agent.get(`/api/v1/bookings/${randomUUID()}`)).status).toBe(404);
    expect((await admin.agent.get(`/api/v1/bookings/${randomUUID()}`)).status).toBe(404);
    expect((await player.agent.get('/api/v1/bookings/not-a-uuid')).status).toBe(400);
    expect((await request(ctx.app).get(`/api/v1/bookings/${bookingId}`)).status).toBe(401);
  });
});
