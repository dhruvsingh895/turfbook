import { createHash, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createOwnerAgent,
  createPublishedTurf,
  createTestContext,
  futureDate,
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

const RACE_PLAYERS = 100;

async function seedRacePlayers(count: number): Promise<string[]> {
  // Users only need a non-empty hash here: each request authenticates with a
  // real server session cookie, so we avoid 100 unnecessary Argon2 hashes.
  const users = await ctx.pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, full_name, role, is_active)
     SELECT 'race-player-' || g || '@example.test', 'stage7-race-not-a-login-hash', 'Race Player ' || g, 'PLAYER', true
       FROM generate_series(1, $1::int) AS g
     RETURNING id`,
    [count],
  );
  const userIds = users.rows.map((row) => row.id);
  if (userIds.length !== count) throw new Error(`Expected ${count} race users, got ${userIds.length}`);

  const tokens = userIds.map(() => randomBytes(32).toString('base64url'));
  const placeholders: string[] = [];
  const params: unknown[] = [];
  for (let index = 0; index < count; index += 1) {
    placeholders.push(`($${params.length + 1}, $${params.length + 2}, now() + interval '2 hours', 'stage7-race-test')`);
    params.push(
      userIds[index],
      createHash('sha256').update(tokens[index]!, 'utf8').digest(),
    );
  }
  await ctx.pool.query(
    `INSERT INTO sessions (user_id, token_hash, expires_at, user_agent)
     VALUES ${placeholders.join(', ')}`,
    params,
  );
  return tokens;
}

describe('100-player same-slot booking race', () => {
  it(
    'allows exactly one hold and returns 409 SLOT_UNAVAILABLE to the other 99 players',
    async () => {
      const owner = await createOwnerAgent(ctx);
      const turf = await createPublishedTurf(ctx, owner.agent);
      const startAt = slotStartAt(futureDate(7), '06:00');
      const tokens = await seedRacePlayers(RACE_PLAYERS);

      const responses = await Promise.all(
        tokens.map((token) =>
          request(ctx.app)
            .post('/api/v1/bookings')
            .set('Origin', TEST_ORIGIN)
            .set('Cookie', `turf_session=${token}`)
            .set('Idempotency-Key', randomUUID())
            .send({ turfId: turf.id, startAt }),
        ),
      );

      expect(responses).toHaveLength(RACE_PLAYERS);
      const created = responses.filter((res) => res.status === 201);
      const conflicts = responses.filter((res) => res.status === 409);
      expect(created).toHaveLength(1);
      expect(conflicts).toHaveLength(RACE_PLAYERS - 1);
      expect(responses.filter((res) => res.status >= 500)).toHaveLength(0);
      expect(responses.filter((res) => res.status === 429)).toHaveLength(0);
      for (const conflict of conflicts) {
        expect(conflict.body.error.code).toBe('SLOT_UNAVAILABLE');
        expect(conflict.body.error.details).toEqual({ turfId: turf.id, startAt });
      }

      const winner = created[0]!;
      const winnerBookingId = winner.body.data.booking.id as string;
      expect(winner.body.data.booking).toMatchObject({
        id: winnerBookingId,
        turfId: turf.id,
        status: 'HELD',
        startAt,
        endAt: slotStartAt(futureDate(7), '07:00'),
      });

      const reservations = await ctx.pool.query<{ id: string; status: string; kind: string }>(
        `SELECT id, status, kind
           FROM reservations
          WHERE turf_id = $1 AND start_at = $2
          ORDER BY id`,
        [turf.id, startAt],
      );
      expect(reservations.rows).toEqual([{ id: winnerBookingId, status: 'HELD', kind: 'BOOKING' }]);
      expect(reservations.rows.filter((row) => row.status === 'CONFIRMED')).toHaveLength(0);

      const payments = await ctx.pool.query<{ id: string; status: string; amount_minor: number }>(
        `SELECT p.id, p.status, p.amount_minor
           FROM payments p
           JOIN reservations r ON r.id = p.reservation_id
          WHERE r.turf_id = $1 AND r.start_at = $2`,
        [turf.id, startAt],
      );
      expect(payments.rows).toEqual([{ id: winner.body.data.payment.id, status: 'CREATED', amount_minor: 100000 }]);

      const idempotency = await ctx.pool.query<{ status: string; count: string }>(
        `SELECT status, count(*)::text AS count FROM idempotency_keys GROUP BY status`,
      );
      expect(idempotency.rows).toEqual([{ status: 'COMPLETED', count: '1' }]);
    },
    60_000,
  );
});
