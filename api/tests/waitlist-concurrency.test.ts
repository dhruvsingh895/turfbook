import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  type TestContext,
} from './helpers';
import { sweepExpiredHolds } from '../src/services/waitlist.service';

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

async function setupTurf() {
  const owner = await createOwnerAgent(ctx);
  const turf = await createPublishedTurf(ctx, owner.agent);
  return { owner, turf };
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const result = await ctx.pool.query<{ count: string }>(sql, params);
  return Number(result.rows[0]?.count ?? 0);
}

/** Seeds users + real server sessions directly to avoid Argon2/rate-limit noise. */
async function seedSessionTokens(count: number, prefix: string): Promise<string[]> {
  const users = await ctx.pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, full_name, role, is_active)
     SELECT $2 || '-' || g || '@example.test', 'waitlist-race-not-a-login-hash',
            'Waitlist Racer ' || g, 'PLAYER', true
       FROM generate_series(1, $1::int) AS g
     RETURNING id`,
    [count, prefix],
  );
  const userIds = users.rows.map((row) => row.id);
  if (userIds.length !== count) throw new Error(`Expected ${count} users, got ${userIds.length}`);

  const tokens = userIds.map(() => randomBytes(32).toString('base64url'));
  const placeholders: string[] = [];
  const params: unknown[] = [];
  for (let index = 0; index < count; index += 1) {
    placeholders.push(`($${params.length + 1}, $${params.length + 2}, now() + interval '2 hours', 'waitlist-race-test')`);
    params.push(userIds[index], createHash('sha256').update(tokens[index]!, 'utf8').digest());
  }
  await ctx.pool.query(
    `INSERT INTO sessions (user_id, token_hash, expires_at, user_agent)
     VALUES ${placeholders.join(', ')}`,
    params,
  );
  return tokens;
}

describe('waitlist concurrency', () => {
  it(
    'allows one open entry per player when 24 players join the same held slot concurrently',
    async () => {
      const { owner, turf } = await setupTurf();
      const holder = await registerPlayer(ctx);
      const startAt = slotStartAt(futureDate(7), '10:00');
      await createHoldFixture(ctx, holder.agent, turf.id, startAt);

      const tokens = await seedSessionTokens(24, 'waitlist-join-racer');
      const firstWave = await Promise.all(
        tokens.map((token) =>
          request(ctx.app)
            .post('/api/v1/waitlist')
            .set('Origin', TEST_ORIGIN)
            .set('Cookie', `turf_session=${token}`)
            .set('Idempotency-Key', newIdempotencyKey())
            .send({ turfId: turf.id, startAt }),
        ),
      );
      expect(firstWave).toHaveLength(24);
      expect(firstWave.filter((res) => res.status === 201)).toHaveLength(24);
      expect(firstWave.filter((res) => res.status >= 400)).toHaveLength(0);
      const joinedIds = new Set(firstWave.map((res) => res.body.data.id as string));
      expect(joinedIds.size).toBe(24);
      for (const res of firstWave) {
        expect(res.body.data).toMatchObject({
          turfId: turf.id,
          startAt,
          status: 'WAITING',
          offer: null,
        });
      }

      // Positions are a read-side projection; after all joins commit each player
      // sees a unique position from 1..24 in FIFO (created_at, id) order.
      const positions: number[] = [];
      const lists = await Promise.all(
        tokens.map((token) =>
          request(ctx.app)
            .get('/api/v1/waitlist/me')
            .set('Origin', TEST_ORIGIN)
            .set('Cookie', `turf_session=${token}`),
        ),
      );
      for (const list of lists) {
        expect(list.status).toBe(200);
        expect(list.body.data).toHaveLength(1);
        expect(list.body.data[0].status).toBe('WAITING');
        positions.push(list.body.data[0].position as number);
      }
      expect([...positions].sort((a, b) => a - b)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
      expect(
        await countRows(
          `SELECT count(*)::text AS count FROM waitlist_entries WHERE turf_id = $1 AND status = 'WAITING'`,
          [turf.id],
        ),
      ).toBe(24);

      // A duplicate wave (new idempotency keys) is rejected without creating rows or 5xx.
      const duplicateWave = await Promise.all(
        tokens.map((token) =>
          request(ctx.app)
            .post('/api/v1/waitlist')
            .set('Origin', TEST_ORIGIN)
            .set('Cookie', `turf_session=${token}`)
            .set('Idempotency-Key', newIdempotencyKey())
            .send({ turfId: turf.id, startAt }),
        ),
      );
      for (const res of duplicateWave) {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('ALREADY_WAITLISTED');
      }
      expect(
        await countRows(
          `SELECT count(*)::text AS count FROM waitlist_entries WHERE turf_id = $1`,
          [turf.id],
        ),
      ).toBe(24);

      // Same player, two distinct idempotency keys, one race: the partial unique
      // index guarantees exactly one 201 and one 409 ALREADY_WAITLISTED.
      const [raceToken] = await seedSessionTokens(1, 'waitlist-self-racer');
      const samePlayerRace = await Promise.all(
        [randomUUID(), randomUUID()].map((key) =>
          request(ctx.app)
            .post('/api/v1/waitlist')
            .set('Origin', TEST_ORIGIN)
            .set('Cookie', `turf_session=${raceToken}`)
            .set('Idempotency-Key', key)
            .send({ turfId: turf.id, startAt }),
        ),
      );
      expect(samePlayerRace.map((res) => res.status).sort()).toEqual([201, 409]);
      const loser = samePlayerRace.find((res) => res.status === 409)!;
      expect(loser.body.error.code).toBe('ALREADY_WAITLISTED');
      expect(
        await countRows(
          `SELECT count(*)::text AS count FROM waitlist_entries WHERE turf_id = $1 AND status IN ('WAITING', 'OFFERED')`,
          [turf.id],
        ),
      ).toBe(25);
      expect(
        await countRows(`SELECT count(*)::text AS count FROM idempotency_keys WHERE status <> 'COMPLETED'`),
      ).toBe(0);
      expect(
        await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`),
      ).toBe(0);
      expect(owner).toBeTruthy();
    },
    60_000,
  );

  it(
    'concurrent expiry sweeps and duplicate declines produce exactly one active offer and hold',
    async () => {
      const { turf } = await setupTurf();
      const holder = await registerPlayer(ctx);
      const waiter1 = await registerPlayer(ctx);
      const waiter2 = await registerPlayer(ctx);
      const startAt = slotStartAt(futureDate(7), '11:00');

      const hold = await createHoldFixture(ctx, holder.agent, turf.id, startAt);
      const join1 = await joinWaitlist(waiter1.agent, turf.id, startAt);
      const join2 = await joinWaitlist(waiter2.agent, turf.id, startAt);
      expect(join1.status).toBe(201);
      expect(join2.status).toBe(201);

      // The holder's unpaid hold expires; five sweepers race to release it.
      await expireHoldInDb(ctx, hold.bookingId);
      const sweeps = await Promise.all(
        Array.from({ length: 5 }, () => sweepExpiredHolds(ctx.pool)),
      );
      expect(sweeps.reduce((sum, item) => sum + item.expiredHolds, 0)).toBe(1);
      expect(sweeps.reduce((sum, item) => sum + item.offers, 0)).toBe(1);
      expect(sweeps.reduce((sum, item) => sum + item.cancelledWaiting, 0)).toBe(0);

      const entriesAfterSweep = await ctx.pool.query<{
        id: string;
        status: string;
        offer_reservation_id: string | null;
      }>(
        `SELECT id, status, offer_reservation_id FROM waitlist_entries
          WHERE turf_id = $1 ORDER BY created_at, id`,
        [turf.id],
      );
      expect(entriesAfterSweep.rows.map((row) => [row.id, row.status])).toEqual([
        [join1.body.data.id, 'OFFERED'],
        [join2.body.data.id, 'WAITING'],
      ]);
      const firstOfferReservationId = entriesAfterSweep.rows[0]!.offer_reservation_id as string;
      expect(firstOfferReservationId).toBeTruthy();
      expect(
        await countRows(
          `SELECT count(*)::text AS count FROM reservations
            WHERE turf_id = $1 AND status = 'HELD'`,
          [turf.id],
        ),
      ).toBe(1);
      expect(
        await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`),
      ).toBe(1);

      // Three duplicate decline requests race for the same OFFERED entry: all
      // return 200, exactly one advances the queue, and no duplicate offer appears.
      const declines = await Promise.all([
        withdraw(waiter1.agent, join1.body.data.id),
        withdraw(waiter1.agent, join1.body.data.id),
        withdraw(waiter1.agent, join1.body.data.id),
      ]);
      for (const decline of declines) {
        expect(decline.status).toBe(200);
        expect(decline.body.data.status).toBe('DECLINED');
      }

      const entry1 = await ctx.pool.query<{ status: string }>(
        'SELECT status FROM waitlist_entries WHERE id = $1',
        [join1.body.data.id],
      );
      expect(entry1.rows[0]?.status).toBe('DECLINED');
      const entry2 = await ctx.pool.query<{
        status: string;
        offer_reservation_id: string | null;
      }>(
        'SELECT status, offer_reservation_id FROM waitlist_entries WHERE id = $1',
        [join2.body.data.id],
      );
      expect(entry2.rows[0]?.status).toBe('OFFERED');
      expect(entry2.rows[0]?.offer_reservation_id).toBeTruthy();
      expect(entry2.rows[0]?.offer_reservation_id).not.toBe(firstOfferReservationId);

      const oldOffer = await ctx.pool.query<{
        status: string;
        cancellation_reason: string | null;
        payment_status: string;
      }>(
        `SELECT r.status, r.cancellation_reason, p.status AS payment_status
           FROM reservations r JOIN payments p ON p.reservation_id = r.id
          WHERE r.id = $1`,
        [firstOfferReservationId],
      );
      expect(oldOffer.rows[0]).toEqual({
        status: 'CANCELLED',
        cancellation_reason: 'WAITLIST_DECLINED',
        payment_status: 'CLOSED',
      });

      expect(
        await countRows(
          `SELECT count(*)::text AS count FROM reservations
            WHERE turf_id = $1 AND status = 'HELD'`,
          [turf.id],
        ),
      ).toBe(1);
      expect(
        await countRows(
          `SELECT count(*)::text AS count FROM waitlist_entries
            WHERE turf_id = $1 AND status = 'OFFERED'`,
          [turf.id],
        ),
      ).toBe(1);
      expect(
        await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`),
      ).toBe(2);
      expect(
        await countRows(
          `SELECT count(*)::text AS count FROM reservations
            WHERE turf_id = $1 AND kind = 'BOOKING'`,
          [turf.id],
        ),
      ).toBe(3);
    },
    60_000,
  );

  it(
    'races paying an offer against declining it without double-confirming or losing the queue',
    async () => {
      const { turf } = await setupTurf();
      // Two independent slots/sets of users so the race runs more than once while
      // staying under the shared 10/min per-IP auth limit (1 owner login + 6 registers).
      for (const time of ['09:00', '10:00']) {
        const holder = await registerPlayer(ctx);
        const waiter1 = await registerPlayer(ctx);
        const waiter2 = await registerPlayer(ctx);
        const startAt = slotStartAt(futureDate(7), time);
        const confirmed = await createConfirmedBooking(ctx, holder.agent, turf.id, startAt);

        const join1 = await joinWaitlist(waiter1.agent, turf.id, startAt);
        const join2 = await joinWaitlist(waiter2.agent, turf.id, startAt);
        expect(join1.status).toBe(201);
        expect(join2.status).toBe(201);

        const cancel = await holder.agent
          .post(`/api/v1/bookings/${confirmed.bookingId}/cancel`)
          .set('Origin', TEST_ORIGIN)
          .set('Idempotency-Key', newIdempotencyKey());
        expect(cancel.status).toBe(200);

        const offered = await ctx.pool.query<{ status: string; offer_reservation_id: string }>(
          'SELECT status, offer_reservation_id FROM waitlist_entries WHERE id = $1',
          [join1.body.data.id],
        );
        expect(offered.rows[0]?.status).toBe('OFFERED');
        const offerReservationId = offered.rows[0]!.offer_reservation_id;
        expect(offerReservationId).toBeTruthy();

        const order = await createPaymentOrderFor(waiter1.agent, offerReservationId);
        const offerOutboxAfterInitialOffer = await countRows(
          `SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`,
        );

        // Waiter 1's captured checkout verification races two duplicate declines
        // of the same offer (also covering the duplicate-decline path under load).
        const [verify, declineA, declineB] = await Promise.all([
          captureAndVerifyPayment(ctx, waiter1.agent, order.razorpayOrderId),
          withdraw(waiter1.agent, join1.body.data.id),
          withdraw(waiter1.agent, join1.body.data.id),
        ]);
        expect(verify.res.status).toBe(200);
        expect(declineA.status).toBe(200);
        expect(declineB.status).toBe(200);

        const entries = await ctx.pool.query<{
          id: string;
          status: string;
          offer_reservation_id: string | null;
        }>(
          `SELECT id, status, offer_reservation_id FROM waitlist_entries
            WHERE turf_id = $1 AND start_at = $2::timestamptz ORDER BY created_at, id`,
          [turf.id, startAt],
        );
        expect(entries.rows).toHaveLength(2);
        const [entry1, entry2] = entries.rows;
        expect(entry1!.id).toBe(join1.body.data.id);
        expect(entry2!.id).toBe(join2.body.data.id);

        const offerRes = await ctx.pool.query<{ status: string; payment_status: string }>(
          `SELECT r.status, p.status AS payment_status
             FROM reservations r JOIN payments p ON p.reservation_id = r.id
            WHERE r.id = $1`,
          [offerReservationId],
        );
        const refundsForOffer = await ctx.pool.query<{ status: string; amount_minor: number }>(
          `SELECT rf.status, rf.amount_minor
             FROM refunds rf JOIN payments p ON p.id = rf.payment_id
            WHERE p.reservation_id = $1`,
          [offerReservationId],
        );
        const activeOnSlot = await countRows(
          `SELECT count(*)::text AS count FROM reservations
            WHERE turf_id = $1 AND start_at = $2::timestamptz
              AND status IN ('HELD', 'CONFIRMED', 'BLOCKED')`,
          [turf.id, startAt],
        );
        const offeredCount = await countRows(
          `SELECT count(*)::text AS count FROM waitlist_entries
            WHERE turf_id = $1 AND start_at = $2::timestamptz AND status = 'OFFERED'`,
          [turf.id, startAt],
        );
        const offerOutboxAfterRace = await countRows(
          `SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'waitlist_offer'`,
        );
        // Exactly one active reservation occupies the slot in either outcome.
        expect(activeOnSlot).toBe(1);

        if (verify.res.body.data.bookingStatus === 'CONFIRMED') {
          // Payment won: the booking confirms, the offer is fulfilled, and the
          // late declines are idempotent no-ops that do not touch waiter 2.
          expect(verify.res.body.data).toMatchObject({
            bookingId: offerReservationId,
            bookingStatus: 'CONFIRMED',
            paymentStatus: 'PAID',
            refund: null,
          });
          expect(declineA.body.data.status).toBe('FULFILLED');
          expect(declineB.body.data.status).toBe('FULFILLED');
          expect(entry1!.status).toBe('FULFILLED');
          expect(entry2!.status).toBe('WAITING');
          expect(entry2!.offer_reservation_id).toBeNull();
          expect(offerRes.rows[0]).toEqual({ status: 'CONFIRMED', payment_status: 'PAID' });
          expect(refundsForOffer.rows).toHaveLength(0);
          expect(offeredCount).toBe(0);
          expect(offerOutboxAfterRace - offerOutboxAfterInitialOffer).toBe(0);
        } else {
          // Decline won: the offer hold is cancelled, the next waiter receives a
          // fresh offer, and the late capture is recorded UNALLOCATED with one
          // full refund obligation instead of confirming a released booking.
          expect(verify.res.body.data).toMatchObject({
            bookingId: offerReservationId,
            bookingStatus: 'CANCELLED',
            paymentStatus: 'UNALLOCATED',
          });
          expect(verify.res.body.data.refund).toMatchObject({ amountMinor: 100000 });
          expect(declineA.body.data.status).toBe('DECLINED');
          expect(declineB.body.data.status).toBe('DECLINED');
          expect(entry1!.status).toBe('DECLINED');
          expect(entry2!.status).toBe('OFFERED');
          expect(entry2!.offer_reservation_id).toBeTruthy();
          expect(entry2!.offer_reservation_id).not.toBe(offerReservationId);
          expect(offerRes.rows[0]).toEqual({ status: 'CANCELLED', payment_status: 'UNALLOCATED' });
          expect(refundsForOffer.rows).toEqual([{ status: 'PENDING', amount_minor: 100000 }]);
          expect(offeredCount).toBe(1);
          expect(offerOutboxAfterRace - offerOutboxAfterInitialOffer).toBe(1);
          const nextOffer = await ctx.pool.query<{ status: string; payment_status: string; amount_minor: number }>(
            `SELECT r.status, p.status AS payment_status, p.amount_minor
               FROM reservations r JOIN payments p ON p.reservation_id = r.id
              WHERE r.id = $1`,
            [entry2!.offer_reservation_id],
          );
          expect(nextOffer.rows[0]).toEqual({
            status: 'HELD',
            payment_status: 'CREATED',
            amount_minor: 100000,
          });
        }
      }

      expect(
        await countRows(
          `SELECT count(*)::text AS count FROM idempotency_keys WHERE status <> 'COMPLETED'`,
        ),
      ).toBe(0);
    },
    60_000,
  );
});
