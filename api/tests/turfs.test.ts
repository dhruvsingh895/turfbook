import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addDays, todayInZone, weekdayOfLocalDate } from '../src/services/time';
import {
  createOwnerAgent,
  createPublishedTurf,
  createTestContext,
  futureDate,
  IST,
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

const createTurf = (agent: Agent, body: Record<string, unknown>) =>
  agent.post('/api/v1/owner/turfs').set('Origin', TEST_ORIGIN).send(body);
const patchTurf = (agent: Agent, id: string, body: Record<string, unknown>) =>
  agent.patch(`/api/v1/owner/turfs/${id}`).set('Origin', TEST_ORIGIN).send(body);

async function auditRows(): Promise<
  Array<{ action: string; entity_type: string; entity_id: string | null; actor_user_id: string | null; metadata: Record<string, unknown> }>
> {
  const result = await ctx.pool.query('SELECT action, entity_type, entity_id, actor_user_id, metadata FROM audit_logs ORDER BY id');
  return result.rows;
}

describe('owner turf management', () => {
  it('creates a draft turf with hours and peak prices, reads it back, and audits creation', async () => {
    const owner = await createOwnerAgent(ctx);
    const created = await createTurf(owner.agent, validTurfInput());

    expect(created.status).toBe(201);
    const turf = created.body.data;
    expect(turf).toMatchObject({
      ownerId: owner.user.id,
      name: 'Green Field Turf',
      description: 'Floodlit 5-a-side turf near the metro.',
      address: '12 FC Road, Shivajinagar',
      city: 'Pune',
      sports: ['football', 'cricket'],
      timezone: 'Asia/Kolkata',
      slotMinutes: 60,
      currency: 'INR',
      basePriceMinor: 100000,
      cancellationCutoffHours: 24,
      status: 'DRAFT',
    });
    expect(turf.openingHours).toHaveLength(14);
    expect(turf.openingHours[0]).toEqual({ weekday: 0, opensAt: '06:00', closesAt: '12:00' });
    expect(turf.peakPrices).toHaveLength(7);
    expect(turf.peakPrices[0]).toMatchObject({ weekday: 0, startsAt: '18:00', endsAt: '22:00', priceMinor: 150000 });
    expect(typeof turf.peakPrices[0].id).toBe('string');
    expect(typeof turf.createdAt).toBe('string');
    expect(typeof turf.updatedAt).toBe('string');

    const list = await owner.agent.get('/api/v1/owner/turfs');
    expect(list.status).toBe(200);
    expect(list.body.data.map((item: { id: string }) => item.id)).toEqual([turf.id]);

    const detail = await owner.agent.get(`/api/v1/owner/turfs/${turf.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data).toEqual(turf);

    const audit = await auditRows();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'turf.created',
      entity_type: 'turf',
      entity_id: turf.id,
      actor_user_id: owner.user.id,
      metadata: { name: 'Green Field Turf', city: 'Pune' },
    });
  });

  it('enforces authentication, the OWNER role, and turf ownership with 403/404', async () => {
    const ownerA = await createOwnerAgent(ctx);
    const ownerB = await createOwnerAgent(ctx);
    const player = await registerPlayer(ctx);
    const turf = await createPublishedTurf(ctx, ownerA.agent);

    const anon = await request(ctx.app).get('/api/v1/owner/turfs');
    expect(anon.status).toBe(401);
    expect(anon.body.error.code).toBe('UNAUTHENTICATED');

    const byPlayer = await createTurf(player.agent, validTurfInput());
    expect(byPlayer.status).toBe(403);
    expect(byPlayer.body.error.code).toBe('FORBIDDEN');

    expect((await ownerB.agent.get('/api/v1/owner/turfs')).body.data).toEqual([]);
    expect((await ownerB.agent.get(`/api/v1/owner/turfs/${turf.id}`)).status).toBe(404);
    expect((await patchTurf(ownerB.agent, turf.id, { name: 'Stolen Turf' })).status).toBe(404);
    expect(
      (
        await ownerB.agent
          .put(`/api/v1/owner/turfs/${turf.id}/opening-hours`)
          .set('Origin', TEST_ORIGIN)
          .send({ windows: [{ weekday: 1, opensAt: '06:00', closesAt: '10:00' }] })
      ).status,
    ).toBe(404);
    expect(
      (
        await ownerB.agent
          .put(`/api/v1/owner/turfs/${turf.id}/peak-prices`)
          .set('Origin', TEST_ORIGIN)
          .send({ rules: [] })
      ).status,
    ).toBe(404);
    expect((await ownerB.agent.get(`/api/v1/owner/turfs/${turf.id}/blocks`)).status).toBe(404);
    expect(
      (
        await ownerB.agent
          .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
          .set('Origin', TEST_ORIGIN)
          .send({ startDate: futureDate(3), endDate: futureDate(3) })
      ).status,
    ).toBe(404);

    const block = await ownerA.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: futureDate(3), endDate: futureDate(3) });
    expect(block.status).toBe(201);
    expect((await ownerB.agent.delete(`/api/v1/owner/blocks/${block.body.data.id}`).set('Origin', TEST_ORIGIN)).status).toBe(404);

    // Nothing owner B attempted was written.
    const still = await ownerA.agent.get(`/api/v1/owner/turfs/${turf.id}`);
    expect(still.body.data.name).toBe('Green Field Turf');
  });

  it('rejects invalid turf creation payloads with field-level validation errors', async () => {
    const owner = await createOwnerAgent(ctx);
    const cases: Array<{ name: string; overrides: Record<string, unknown>; field: string }> = [
      { name: 'unknown status field', overrides: { status: 'ACTIVE' }, field: 'status' },
      { name: 'unknown extra field', overrides: { ownerId: randomUUID() }, field: 'ownerId' },
      { name: 'empty opening hours', overrides: { openingHours: [] }, field: 'openingHours' },
      {
        name: 'overlapping windows',
        overrides: {
          openingHours: [
            { weekday: 1, opensAt: '06:00', closesAt: '10:00' },
            { weekday: 1, opensAt: '09:00', closesAt: '12:00' },
          ],
        },
        field: 'openingHours.1.opensAt',
      },
      {
        name: 'window ending before it starts',
        overrides: { openingHours: [{ weekday: 1, opensAt: '10:00', closesAt: '10:00' }] },
        field: 'openingHours.0.closesAt',
      },
      {
        name: 'overnight window',
        overrides: { openingHours: [{ weekday: 1, opensAt: '22:00', closesAt: '02:00' }] },
        field: 'openingHours.0.closesAt',
      },
      {
        name: 'invalid time format',
        overrides: { openingHours: [{ weekday: 1, opensAt: '6:00', closesAt: '10:00' }] },
        field: 'openingHours.0.opensAt',
      },
      {
        name: 'window shorter than one slot',
        overrides: { openingHours: [{ weekday: 1, opensAt: '06:00', closesAt: '06:45' }] },
        field: 'openingHours',
      },
      { name: 'unknown timezone', overrides: { timezone: 'Mars/Phobos' }, field: 'timezone' },
      { name: 'fixed-offset timezone', overrides: { timezone: '+05:30' }, field: 'timezone' },
      { name: 'slot length not a multiple of 15', overrides: { slotMinutes: 50 }, field: 'slotMinutes' },
      { name: 'slot length too large', overrides: { slotMinutes: 300 }, field: 'slotMinutes' },
      { name: 'zero base price', overrides: { basePriceMinor: 0 }, field: 'basePriceMinor' },
      { name: 'fractional base price', overrides: { basePriceMinor: 1000.5 }, field: 'basePriceMinor' },
      { name: 'cutoff above a week', overrides: { cancellationCutoffHours: 169 }, field: 'cancellationCutoffHours' },
      { name: 'unsupported sport', overrides: { sports: ['chess'] }, field: 'sports.0' },
      { name: 'empty sports', overrides: { sports: [] }, field: 'sports' },
      { name: 'short name', overrides: { name: 'A' }, field: 'name' },
      {
        name: 'overlapping peak rules',
        overrides: {
          peakPrices: [
            { weekday: 1, startsAt: '18:00', endsAt: '21:00', priceMinor: 150000 },
            { weekday: 1, startsAt: '20:00', endsAt: '22:00', priceMinor: 120000 },
          ],
        },
        field: 'peakPrices.1.startsAt',
      },
      {
        name: 'peak rule with zero price',
        overrides: { peakPrices: [{ weekday: 1, startsAt: '18:00', endsAt: '21:00', priceMinor: 0 }] },
        field: 'peakPrices.0.priceMinor',
      },
      {
        name: 'peak rule ending before it starts',
        overrides: { peakPrices: [{ weekday: 1, startsAt: '21:00', endsAt: '20:00', priceMinor: 1000 }] },
        field: 'peakPrices.0.endsAt',
      },
    ];

    for (const testCase of cases) {
      const res = await createTurf(owner.agent, validTurfInput(testCase.overrides));
      expect(res.status, testCase.name).toBe(400);
      expect(res.body.error.code, testCase.name).toBe('VALIDATION_ERROR');
      const paths = (res.body.error.details.fields as Array<{ path: string }>).map((field) => field.path);
      expect(paths, testCase.name).toContain(testCase.field);
    }

    const count = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM turfs');
    expect(count.rows[0]?.count).toBe('0');

    // 24:00 is a valid closing time (midnight at the end of the local day).
    const midnightClose = await createTurf(
      owner.agent,
      validTurfInput({ openingHours: [{ weekday: 1, opensAt: '22:00', closesAt: '24:00' }], peakPrices: [] }),
    );
    expect(midnightClose.status).toBe(201);
    expect(midnightClose.body.data.openingHours[0].closesAt).toBe('24:00');
  });

  it('updates a draft, publishes it, and enforces status, timezone, and strict-field rules', async () => {
    const owner = await createOwnerAgent(ctx);
    const created = await createTurf(owner.agent, validTurfInput());
    const id = created.body.data.id as string;

    const renamed = await patchTurf(owner.agent, id, {
      name: 'Green Field Arena',
      description: null,
      basePriceMinor: 110000,
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({ name: 'Green Field Arena', description: null, basePriceMinor: 110000 });

    let audit = await auditRows();
    const lastUpdate = audit.filter((row) => row.action === 'turf.updated').at(-1);
    expect(lastUpdate?.metadata).toEqual({ changedFields: ['name', 'description', 'basePriceMinor'] });

    // Timezone may change while DRAFT.
    const tz = await patchTurf(owner.agent, id, { timezone: 'Asia/Dubai' });
    expect(tz.status).toBe(200);
    expect(tz.body.data.timezone).toBe('Asia/Dubai');
    await patchTurf(owner.agent, id, { timezone: 'Asia/Kolkata' });

    const published = await patchTurf(owner.agent, id, { status: 'ACTIVE' });
    expect(published.status).toBe(200);
    expect(published.body.data.status).toBe('ACTIVE');

    audit = await auditRows();
    expect(audit.at(-1)).toMatchObject({
      action: 'turf.status_changed',
      entity_id: id,
      metadata: { from: 'DRAFT', to: 'ACTIVE' },
    });

    // Timezone is frozen once the turf is no longer a draft.
    const tzAfterPublish = await patchTurf(owner.agent, id, { timezone: 'Asia/Dubai' });
    expect(tzAfterPublish.status).toBe(409);
    expect(tzAfterPublish.body.error.code).toBe('INVALID_TURF_STATE');

    // ACTIVE -> DRAFT is not allowed; DRAFT -> INACTIVE is not allowed.
    const backToDraft = await patchTurf(owner.agent, id, { status: 'DRAFT' });
    expect(backToDraft.status).toBe(409);
    expect(backToDraft.body.error.code).toBe('INVALID_TURF_STATE');

    // Same-value status is a no-op and writes no status audit row.
    const auditCountBeforeNoop = audit.length;
    const noop = await patchTurf(owner.agent, id, { status: 'ACTIVE', name: 'Green Field Arena' });
    expect(noop.status).toBe(200);
    audit = await auditRows();
    expect(audit).toHaveLength(auditCountBeforeNoop);

    // Opening hours and peak prices are not accepted on PATCH.
    const smuggledHours = await patchTurf(owner.agent, id, {
      openingHours: [{ weekday: 1, opensAt: '06:00', closesAt: '10:00' }],
    });
    expect(smuggledHours.status).toBe(400);
    expect(smuggledHours.body.error.details.fields[0].path).toBe('openingHours');
    const smuggledPeaks = await patchTurf(owner.agent, id, { peakPrices: [] });
    expect(smuggledPeaks.status).toBe(400);
    expect(smuggledPeaks.body.error.details.fields[0].path).toBe('peakPrices');

    const emptyPatch = await patchTurf(owner.agent, id, {});
    expect(emptyPatch.status).toBe(400);

    // ACTIVE <-> INACTIVE controls public visibility.
    expect((await request(ctx.app).get(`/api/v1/turfs/${id}`)).status).toBe(200);
    expect((await patchTurf(owner.agent, id, { status: 'INACTIVE' })).body.data.status).toBe('INACTIVE');
    expect((await request(ctx.app).get(`/api/v1/turfs/${id}`)).status).toBe(404);
    expect((await patchTurf(owner.agent, id, { status: 'ACTIVE' })).body.data.status).toBe('ACTIVE');
    expect((await request(ctx.app).get(`/api/v1/turfs/${id}`)).status).toBe(200);

    // A draft can never be published without at least one window.
    const draftWithoutHours = await createTurf(owner.agent, validTurfInput({ name: 'Hoursless Draft' }));
    expect(draftWithoutHours.status).toBe(201);
    // Hours can only be emptied via constraints (at least one window required by the API), so
    // simulate a malformed row by deleting hours directly to verify the publish guard.
    await ctx.pool.query('DELETE FROM turf_opening_hours WHERE turf_id = $1', [draftWithoutHours.body.data.id]);
    const blockedPublish = await patchTurf(owner.agent, draftWithoutHours.body.data.id, { status: 'ACTIVE' });
    expect(blockedPublish.status).toBe(409);
    expect(blockedPublish.body.error.code).toBe('INVALID_TURF_STATE');
  });

  it('replaces opening hours and peak prices, cancels only stale WAITING entries, and validates both payloads', async () => {
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const date = futureDate(7);
    const weekday = weekdayOfLocalDate(date);
    const playerA = await registerPlayer(ctx);
    const playerB = await registerPlayer(ctx);
    const playerC = await registerPlayer(ctx);

    // A hold + OFFERED entry on a slot that the new opening hours will remove (07:00).
    const held = await playerA.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ turfId: turf.id, startAt: slotStartAt(date, '07:00') });
    expect(held.status).toBe(201);
    const offerReservationId = held.body.data.booking.id as string;
    await ctx.pool.query(
      `INSERT INTO waitlist_entries (turf_id, player_id, start_at, end_at, status, offer_reservation_id, offered_at, offer_expires_at)
       VALUES ($1, $2, $3, $4, 'OFFERED', $5, now(), now() + interval '15 minutes')`,
      [turf.id, playerA.user.id, slotStartAt(date, '07:00'), slotStartAt(date, '08:00'), offerReservationId],
    );
    // A WAITING entry on the removed slot, and one on a slot that remains (19:00).
    await ctx.pool.query(
      `INSERT INTO waitlist_entries (turf_id, player_id, start_at, end_at)
       VALUES ($1, $2, $3, $4), ($1, $5, $6, $7)`,
      [
        turf.id,
        playerB.user.id,
        slotStartAt(date, '07:00'),
        slotStartAt(date, '08:00'),
        playerC.user.id,
        slotStartAt(date, '19:00'),
        slotStartAt(date, '20:00'),
      ],
    );

    const auditBefore = (await auditRows()).length;
    const replaced = await owner.agent
      .put(`/api/v1/owner/turfs/${turf.id}/opening-hours`)
      .set('Origin', TEST_ORIGIN)
      .send({ windows: [{ weekday, opensAt: '18:00', closesAt: '23:00' }] });
    expect(replaced.status).toBe(200);
    expect(replaced.body.data.openingHours).toEqual([{ weekday, opensAt: '18:00', closesAt: '23:00' }]);

    const entries = await ctx.pool.query<{ player_id: string; status: string }>(
      'SELECT player_id, status FROM waitlist_entries WHERE turf_id = $1',
      [turf.id],
    );
    const statusByPlayer = new Map(entries.rows.map((row) => [row.player_id, row.status]));
    expect(statusByPlayer.get(playerA.user.id)).toBe('OFFERED');
    expect(statusByPlayer.get(playerB.user.id)).toBe('CANCELLED');
    expect(statusByPlayer.get(playerC.user.id)).toBe('WAITING');

    // The OFFERED entry's hold reservation is untouched.
    const holdRow = await ctx.pool.query<{ status: string }>('SELECT status FROM reservations WHERE id = $1', [offerReservationId]);
    expect(holdRow.rows[0]?.status).toBe('HELD');

    const auditAfterHours = (await auditRows()).slice(auditBefore);
    expect(auditAfterHours).toHaveLength(1);
    expect(auditAfterHours[0]).toMatchObject({
      action: 'opening_hours.replaced',
      entity_type: 'turf',
      entity_id: turf.id,
      metadata: { windowCount: 1, cancelledWaitlistEntries: 1 },
    });

    // Invalid opening-hours payloads.
    const overlaps = await owner.agent
      .put(`/api/v1/owner/turfs/${turf.id}/opening-hours`)
      .set('Origin', TEST_ORIGIN)
      .send({
        windows: [
          { weekday, opensAt: '18:00', closesAt: '21:00' },
          { weekday, opensAt: '20:00', closesAt: '23:00' },
        ],
      });
    expect(overlaps.status).toBe(400);
    expect(overlaps.body.error.details.fields[0].path).toBe('windows.1.opensAt');
    const tooShort = await owner.agent
      .put(`/api/v1/owner/turfs/${turf.id}/opening-hours`)
      .set('Origin', TEST_ORIGIN)
      .send({ windows: [{ weekday, opensAt: '18:00', closesAt: '18:45' }] });
    expect(tooShort.status).toBe(400);
    expect(tooShort.body.error.details.fields[0].path).toBe('windows.0.closesAt');
    const emptyWindows = await owner.agent
      .put(`/api/v1/owner/turfs/${turf.id}/opening-hours`)
      .set('Origin', TEST_ORIGIN)
      .send({ windows: [] });
    expect(emptyWindows.status).toBe(400);

    // No failed replace changed the stored hours.
    const afterFailures = await owner.agent.get(`/api/v1/owner/turfs/${turf.id}`);
    expect(afterFailures.body.data.openingHours).toEqual([{ weekday, opensAt: '18:00', closesAt: '23:00' }]);

    // Peak prices: replace, existing snapshot untouched, invalid overlap, then clear.
    const newPeaks = await owner.agent
      .put(`/api/v1/owner/turfs/${turf.id}/peak-prices`)
      .set('Origin', TEST_ORIGIN)
      .send({ rules: [{ weekday, startsAt: '19:00', endsAt: '21:00', priceMinor: 120000 }] });
    expect(newPeaks.status).toBe(200);
    expect(newPeaks.body.data.peakPrices).toHaveLength(1);
    expect(newPeaks.body.data.peakPrices[0]).toMatchObject({ weekday, startsAt: '19:00', endsAt: '21:00', priceMinor: 120000 });

    const snapshot = await playerA.agent.get(`/api/v1/bookings/${offerReservationId}`);
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.data.amountMinor).toBe(100000);
    expect(snapshot.body.data.priceBreakdown).toEqual([{ peak: false, priceMinor: 100000 }]);

    const badPeaks = await owner.agent
      .put(`/api/v1/owner/turfs/${turf.id}/peak-prices`)
      .set('Origin', TEST_ORIGIN)
      .send({
        rules: [
          { weekday, startsAt: '18:00', endsAt: '20:00', priceMinor: 120000 },
          { weekday, startsAt: '19:00', endsAt: '21:00', priceMinor: 130000 },
        ],
      });
    expect(badPeaks.status).toBe(400);
    expect(badPeaks.body.error.details.fields[0].path).toBe('rules.1.startsAt');

    const cleared = await owner.agent
      .put(`/api/v1/owner/turfs/${turf.id}/peak-prices`)
      .set('Origin', TEST_ORIGIN)
      .send({ rules: [] });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.peakPrices).toEqual([]);

    const auditActions = (await auditRows()).map((row) => row.action);
    expect(auditActions.filter((action) => action === 'peak_prices.replaced')).toHaveLength(2);
  });

  it('blocks whole local days, rejects conflicts, lists/deletes blocks, and clears stale state', async () => {
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const player = await registerPlayer(ctx);
    const date = futureDate(10);

    const created = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: date, endDate: addDays(date, 1), note: 'Turf maintenance' });
    expect(created.status).toBe(201);
    const block = created.body.data;
    expect(block).toMatchObject({
      turfId: turf.id,
      startDate: date,
      endDate: addDays(date, 1),
      note: 'Turf maintenance',
    });
    // Local 00:00 in IST is 18:30 UTC on the previous calendar day.
    expect(block.startAt).toBe(slotStartAt(date, '00:00'));
    expect(block.startAt.endsWith('T18:30:00.000Z')).toBe(true);
    expect(block.endAt).toBe(slotStartAt(addDays(date, 2), '00:00'));

    const audit = await auditRows();
    expect(audit.at(-1)).toMatchObject({
      action: 'owner_block.created',
      entity_type: 'owner_block',
      entity_id: block.id,
      metadata: { turfId: turf.id, startDate: date, endDate: addDays(date, 1), note: 'Turf maintenance' },
    });

    // Overlapping block conflicts and changes nothing.
    const overlap = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: addDays(date, 1), endDate: addDays(date, 2) });
    expect(overlap.status).toBe(409);
    expect(overlap.body.error.code).toBe('BLOCK_CONFLICT');
    const blockCount = await ctx.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM reservations WHERE turf_id = $1 AND kind = 'OWNER_BLOCK'",
      [turf.id],
    );
    expect(blockCount.rows[0]?.count).toBe('1');

    // Adjacent days do not overlap (half-open ranges).
    const adjacent = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: addDays(date, 2), endDate: addDays(date, 2) });
    expect(adjacent.status).toBe(201);
    expect(adjacent.body.data.note).toBeNull();

    // A hold cannot be placed inside a blocked day.
    const holdInBlock = await player.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ turfId: turf.id, startAt: slotStartAt(date, '06:00') });
    expect(holdInBlock.status).toBe(409);
    expect(holdInBlock.body.error.code).toBe('SLOT_UNAVAILABLE');

    // A block cannot cover an existing hold.
    const freeDate = addDays(date, 3);
    const hold = await player.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ turfId: turf.id, startAt: slotStartAt(freeDate, '06:00') });
    expect(hold.status).toBe(201);
    const blockOnHold = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: freeDate, endDate: freeDate });
    expect(blockOnHold.status).toBe(409);
    expect(blockOnHold.body.error.code).toBe('BLOCK_CONFLICT');

    // Validation.
    const reversed = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: addDays(date, 5), endDate: addDays(date, 4) });
    expect(reversed.status).toBe(400);
    const tooLong = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: addDays(date, 5), endDate: addDays(date, 5 + 366) });
    expect(tooLong.status).toBe(400);
    const maxLength = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: addDays(date, 10), endDate: addDays(date, 10 + 365) });
    expect(maxLength.status).toBe(201);

    // Listing by local-date filter.
    const filtered = await owner.agent.get(
      `/api/v1/owner/turfs/${turf.id}/blocks?from=${date}&to=${date}`,
    );
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.map((item: { id: string }) => item.id)).toEqual([block.id]);
    const all = await owner.agent.get(`/api/v1/owner/turfs/${turf.id}/blocks`);
    expect(all.body.data).toHaveLength(3);
    // Either bound works alone: `from` keeps blocks ending after that local midnight;
    // `to` keeps blocks starting before the midnight after that local date.
    const fromOnly = await owner.agent.get(`/api/v1/owner/turfs/${turf.id}/blocks?from=${addDays(date, 2)}`);
    expect(fromOnly.status).toBe(200);
    expect(fromOnly.body.data.map((item: { id: string }) => item.id)).toEqual([adjacent.body.data.id, maxLength.body.data.id]);
    const toOnly = await owner.agent.get(`/api/v1/owner/turfs/${turf.id}/blocks?to=${addDays(date, 1)}`);
    expect(toOnly.status).toBe(200);
    expect(toOnly.body.data.map((item: { id: string }) => item.id)).toEqual([block.id]);
    const badFilter = await owner.agent.get(`/api/v1/owner/turfs/${turf.id}/blocks?from=${addDays(date, 3)}&to=${date}`);
    expect(badFilter.status).toBe(400);
    const badDate = await owner.agent.get(`/api/v1/owner/turfs/${turf.id}/blocks?from=2027-02-30`);
    expect(badDate.status).toBe(400);

    // Deleting frees the day; a second delete is 404.
    const removed = await owner.agent.delete(`/api/v1/owner/blocks/${block.id}`).set('Origin', TEST_ORIGIN);
    expect(removed.status).toBe(204);
    expect(removed.text).toBe('');
    expect((await owner.agent.delete(`/api/v1/owner/blocks/${block.id}`).set('Origin', TEST_ORIGIN)).status).toBe(404);
    const auditAfterDelete = await auditRows();
    expect(auditAfterDelete.at(-1)).toMatchObject({
      action: 'owner_block.deleted',
      entity_type: 'owner_block',
      entity_id: block.id,
    });
    const holdAfterDelete = await player.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ turfId: turf.id, startAt: slotStartAt(date, '06:00') });
    expect(holdAfterDelete.status).toBe(201);

    // A block over an expired-but-unswept hold succeeds, expires the hold, closes its payment,
    // and cancels WAITING waitlist entries inside the blocked day.
    const staleDate = addDays(date, 400); // beyond the 366-day block created above
    const stale = await player.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ turfId: turf.id, startAt: slotStartAt(staleDate, '06:00') });
    expect(stale.status).toBe(201);
    const staleBookingId = stale.body.data.booking.id as string;
    const stalePaymentId = stale.body.data.payment.id as string;
    await ctx.pool.query("UPDATE reservations SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [staleBookingId]);
    await ctx.pool.query(
      'INSERT INTO waitlist_entries (turf_id, player_id, start_at, end_at) VALUES ($1, $2, $3, $4)',
      [turf.id, player.user.id, slotStartAt(staleDate, '10:00'), slotStartAt(staleDate, '11:00')],
    );
    const blockStale = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: staleDate, endDate: staleDate });
    expect(blockStale.status).toBe(201);

    const staleRow = await ctx.pool.query<{ status: string; hold_expires_at: Date | null }>(
      'SELECT status, hold_expires_at FROM reservations WHERE id = $1',
      [staleBookingId],
    );
    expect(staleRow.rows[0]).toEqual({ status: 'EXPIRED', hold_expires_at: null });
    const stalePayment = await ctx.pool.query<{ status: string; closed_at: Date | null }>(
      'SELECT status, closed_at FROM payments WHERE id = $1',
      [stalePaymentId],
    );
    expect(stalePayment.rows[0]?.status).toBe('CLOSED');
    expect(stalePayment.rows[0]?.closed_at).not.toBeNull();
    const waitlist = await ctx.pool.query<{ status: string }>(
      'SELECT status FROM waitlist_entries WHERE turf_id = $1 AND start_at = $2',
      [turf.id, slotStartAt(staleDate, '10:00')],
    );
    expect(waitlist.rows[0]?.status).toBe('CANCELLED');
  });

  it('protects slot length and cutoff changes while future bookings or waitlist entries exist', async () => {
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const player = await registerPlayer(ctx);
    const date = futureDate(5);

    const hold = await player.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ turfId: turf.id, startAt: slotStartAt(date, '06:00') });
    expect(hold.status).toBe(201);
    const bookingId = hold.body.data.booking.id as string;

    const slotChange = await patchTurf(owner.agent, turf.id, { slotMinutes: 30 });
    expect(slotChange.status).toBe(409);
    expect(slotChange.body.error.code).toBe('TURF_HAS_ACTIVE_BOOKINGS');
    const cutoffChange = await patchTurf(owner.agent, turf.id, { cancellationCutoffHours: 12 });
    expect(cutoffChange.status).toBe(409);
    expect(cutoffChange.body.error.code).toBe('TURF_HAS_ACTIVE_BOOKINGS');

    // Same-value changes are no-ops and allowed; price changes are always allowed.
    const noop = await patchTurf(owner.agent, turf.id, { slotMinutes: 60, cancellationCutoffHours: 24, basePriceMinor: 110000 });
    expect(noop.status).toBe(200);
    expect(noop.body.data).toMatchObject({ slotMinutes: 60, basePriceMinor: 110000 });

    // Once no future active hold remains, slot length can change (windows still fit).
    await ctx.pool.query("UPDATE reservations SET status = 'EXPIRED', hold_expires_at = NULL WHERE id = $1", [bookingId]);
    const shorterSlots = await patchTurf(owner.agent, turf.id, { slotMinutes: 30 });
    expect(shorterSlots.status).toBe(200);
    expect(shorterSlots.body.data.slotMinutes).toBe(30);

    // Open waitlist entries also block cutoff/slot changes.
    await ctx.pool.query(
      'INSERT INTO waitlist_entries (turf_id, player_id, start_at, end_at) VALUES ($1, $2, $3, $4)',
      [turf.id, player.user.id, slotStartAt(date, '06:00'), slotStartAt(date, '06:30')],
    );
    const blockedByWaitlist = await patchTurf(owner.agent, turf.id, { cancellationCutoffHours: 12 });
    expect(blockedByWaitlist.status).toBe(409);
    expect(blockedByWaitlist.body.error.code).toBe('TURF_HAS_ACTIVE_BOOKINGS');

    await ctx.pool.query("UPDATE waitlist_entries SET status = 'CANCELLED' WHERE turf_id = $1", [turf.id]);
    const allowedAfterWaitlist = await patchTurf(owner.agent, turf.id, { cancellationCutoffHours: 12 });
    expect(allowedAfterWaitlist.status).toBe(200);
    expect(allowedAfterWaitlist.body.data.cancellationCutoffHours).toBe(12);

    // A slot length the existing windows cannot fit is rejected with a validation error.
    const shortWindows = await owner.agent
      .put(`/api/v1/owner/turfs/${turf.id}/opening-hours`)
      .set('Origin', TEST_ORIGIN)
      .send({ windows: Array.from({ length: 7 }, (_, weekday) => ({ weekday, opensAt: '06:00', closesAt: '06:45' })) });
    expect(shortWindows.status).toBe(200);
    const tooLong = await patchTurf(owner.agent, turf.id, { slotMinutes: 60 });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.details.fields[0].path).toBe('slotMinutes');
    expect((await owner.agent.get(`/api/v1/owner/turfs/${turf.id}`)).body.data.slotMinutes).toBe(30);
  });
});

describe('public discovery and availability', () => {
  it('lists only active turfs with summary shape, filters, search, and pagination', async () => {
    const ownerA = await createOwnerAgent(ctx);
    const ownerB = await createOwnerAgent(ctx);

    const greenField = await createPublishedTurf(ctx, ownerA.agent);
    const city = await createPublishedTurf(ctx, ownerA.agent, {
      name: 'City Sports Arena',
      sports: ['badminton'],
      basePriceMinor: 80000,
      peakPrices: [],
      city: 'Pune',
    });
    await ownerA.agent.post('/api/v1/owner/turfs').set('Origin', TEST_ORIGIN).send(validTurfInput({ name: 'Green Draft' }));
    const greenPark = await createPublishedTurf(ctx, ownerB.agent, {
      name: 'Green Park',
      city: 'Mumbai',
      sports: ['football'],
    });
    const percent = await createPublishedTurf(ctx, ownerB.agent, {
      name: '100% Turf',
      city: 'Pune',
      sports: ['tennis'],
      peakPrices: [],
    });

    const all = await request(ctx.app).get('/api/v1/turfs');
    expect(all.status).toBe(200);
    expect(all.body.data.map((item: { id: string }) => item.id)).toEqual([percent.id, city.id, greenField.id, greenPark.id]);
    expect(all.body.pagination).toEqual({ page: 1, limit: 20, total: 4, totalPages: 1 });
    const itemKeys = Object.keys(all.body.data[0]).sort();
    expect(itemKeys).toEqual(
      ['basePriceMinor', 'cancellationCutoffHours', 'city', 'currency', 'id', 'name', 'slotMinutes', 'sports', 'timezone'].sort(),
    );
    for (const forbidden of ['address', 'description', 'status', 'openingHours', 'peakPrices', 'ownerId']) {
      expect(all.body.data[0]).not.toHaveProperty(forbidden);
    }

    const byCity = await request(ctx.app).get('/api/v1/turfs?city=%20pune%20');
    expect(byCity.body.data.map((item: { name: string }) => item.name)).toEqual(['100% Turf', 'City Sports Arena', 'Green Field Turf']);

    const bySport = await request(ctx.app).get('/api/v1/turfs?sport=football');
    expect(bySport.body.data.map((item: { name: string }) => item.name)).toEqual(['Green Field Turf', 'Green Park']);
    const bySportNormalized = await request(ctx.app).get('/api/v1/turfs?sport=Football');
    expect(bySportNormalized.body.data.map((item: { name: string }) => item.name)).toEqual(['Green Field Turf', 'Green Park']);

    const byText = await request(ctx.app).get('/api/v1/turfs?q=green');
    expect(byText.body.data.map((item: { name: string }) => item.name)).toEqual(['Green Field Turf', 'Green Park']);
    const wildcardLiteral = await request(ctx.app).get('/api/v1/turfs?q=%25');
    expect(wildcardLiteral.body.data.map((item: { name: string }) => item.name)).toEqual(['100% Turf']);
    const underscoreLiteral = await request(ctx.app).get('/api/v1/turfs?q=_');
    expect(underscoreLiteral.body.data).toEqual([]);
    expect(underscoreLiteral.body.pagination.total).toBe(0);

    const page2 = await request(ctx.app).get('/api/v1/turfs?limit=2&page=2');
    expect(page2.body.data.map((item: { name: string }) => item.name)).toEqual(['Green Field Turf', 'Green Park']);
    expect(page2.body.pagination).toEqual({ page: 2, limit: 2, total: 4, totalPages: 2 });
    const page3 = await request(ctx.app).get('/api/v1/turfs?limit=2&page=3');
    expect(page3.body.data).toEqual([]);

    expect((await request(ctx.app).get('/api/v1/turfs?sport=chess')).status).toBe(400);
    expect((await request(ctx.app).get('/api/v1/turfs?limit=0')).status).toBe(400);
    expect((await request(ctx.app).get('/api/v1/turfs?page=0')).status).toBe(400);

    // Public detail: full shape for ACTIVE, 404 for DRAFT/unknown, 400 for malformed id.
    const detail = await request(ctx.app).get(`/api/v1/turfs/${greenField.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({ id: greenField.id, status: 'ACTIVE', address: '12 FC Road, Shivajinagar' });
    expect(detail.body.data.openingHours).toHaveLength(14);
    expect(detail.body.data.peakPrices).toHaveLength(7);
    const draftId = (await ctx.pool.query<{ id: string }>("SELECT id FROM turfs WHERE name = 'Green Draft'")).rows[0]!.id;
    expect((await request(ctx.app).get(`/api/v1/turfs/${draftId}`)).status).toBe(404);
    expect((await request(ctx.app).get(`/api/v1/turfs/${randomUUID()}`)).status).toBe(404);
    expect((await request(ctx.app).get('/api/v1/turfs/not-a-uuid')).status).toBe(400);
  });

  it('returns slot statuses, waitlist flags, price quotes, and no identities', async () => {
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const playerA = await registerPlayer(ctx);
    const playerB = await registerPlayer(ctx);
    const date = futureDate(7);
    const nextDate = addDays(date, 1);
    const weekday = weekdayOfLocalDate(date);

    const hold = await playerA.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ turfId: turf.id, startAt: slotStartAt(date, '06:00') });
    expect(hold.status).toBe(201);
    const peakBooking = await playerB.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ turfId: turf.id, startAt: slotStartAt(date, '18:00') });
    expect(peakBooking.status).toBe(201);
    expect(peakBooking.body.data.booking.amountMinor).toBe(150000);
    expect(peakBooking.body.data.booking.priceBreakdown).toEqual([{ peak: true, priceMinor: 150000 }]);
    await ctx.pool.query("UPDATE reservations SET status = 'CONFIRMED', hold_expires_at = NULL WHERE id = $1", [
      peakBooking.body.data.booking.id,
    ]);

    // An expired-but-unswept hold on 08:00 must read as AVAILABLE.
    const stale = await playerA.agent
      .post('/api/v1/bookings')
      .set('Origin', TEST_ORIGIN)
      .set('Idempotency-Key', randomUUID())
      .send({ turfId: turf.id, startAt: slotStartAt(date, '08:00') });
    expect(stale.status).toBe(201);
    await ctx.pool.query("UPDATE reservations SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [
      stale.body.data.booking.id,
    ]);

    const block = await owner.agent
      .post(`/api/v1/owner/turfs/${turf.id}/blocks`)
      .set('Origin', TEST_ORIGIN)
      .send({ startDate: nextDate, endDate: nextDate });
    expect(block.status).toBe(201);

    const availability = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${date}&to=${nextDate}`);
    expect(availability.status).toBe(200);
    expect(availability.body.data).toMatchObject({ turfId: turf.id, timezone: 'Asia/Kolkata', from: date, to: nextDate });
    const [day1, day2] = availability.body.data.days;
    expect(day1.date).toBe(date);
    expect(day1.weekday).toBe(weekday);
    expect(day1.slots).toHaveLength(11);
    expect(day1.slots[0]).toEqual({
      startAt: slotStartAt(date, '06:00'),
      endAt: slotStartAt(date, '07:00'),
      localStart: '06:00',
      localEnd: '07:00',
      priceMinor: 100000,
      isPeak: false,
      status: 'HELD',
      canJoinWaitlist: true,
    });
    expect(day1.slots[1]).toMatchObject({ localStart: '07:00', status: 'AVAILABLE', canJoinWaitlist: false, priceMinor: 100000 });
    expect(day1.slots[2]).toMatchObject({ localStart: '08:00', status: 'AVAILABLE', canJoinWaitlist: false });
    const bookedPeak = day1.slots.find((slot: { localStart: string }) => slot.localStart === '18:00');
    expect(bookedPeak).toMatchObject({ status: 'BOOKED', canJoinWaitlist: true, priceMinor: 150000, isPeak: true });
    const lateEvening = day1.slots.find((slot: { localStart: string }) => slot.localStart === '22:00');
    expect(lateEvening).toMatchObject({ status: 'AVAILABLE', canJoinWaitlist: false, priceMinor: 100000, isPeak: false });
    expect(day2.slots).toHaveLength(11);
    expect(day2.slots.every((slot: { status: string; canJoinWaitlist: boolean }) => slot.status === 'BLOCKED' && !slot.canJoinWaitlist)).toBe(true);

    // No player or booking identities leak through the public response.
    const serialized = JSON.stringify(availability.body);
    for (const secret of [playerA.user.id, playerB.user.id, playerA.email, playerB.email, hold.body.data.booking.id, peakBooking.body.data.booking.id]) {
      expect(serialized).not.toContain(secret);
    }

    // Price quote follows the current rules while the old booking keeps its snapshot.
    const D = date;
    const wk = weekdayOfLocalDate(D);
    const newPrices = await owner.agent
      .put(`/api/v1/owner/turfs/${turf.id}/peak-prices`)
      .set('Origin', TEST_ORIGIN)
      .send({ rules: [{ weekday: wk, startsAt: '18:00', endsAt: '22:00', priceMinor: 200000 }] });
    expect(newPrices.status).toBe(200);
    const repriced = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${date}&to=${date}`);
    const repricedPeak = repriced.body.data.days[0].slots.find((slot: { localStart: string }) => slot.localStart === '18:00');
    expect(repricedPeak).toMatchObject({ status: 'BOOKED', priceMinor: 200000 });
    const oldBooking = await playerB.agent.get(`/api/v1/bookings/${peakBooking.body.data.booking.id}`);
    expect(oldBooking.body.data.amountMinor).toBe(150000);
  });

  it('marks early slots as PAST with a 24-hour schedule and supports 24:00 end times', async () => {
    const owner = await createOwnerAgent(ctx);
    const openingHours = Array.from({ length: 7 }, (_, weekday) => ({ weekday, opensAt: '00:00', closesAt: '24:00' }));
    const turf = await createPublishedTurf(ctx, owner.agent, {
      name: 'All Day UTC Arena',
      timezone: 'UTC',
      slotMinutes: 60,
      basePriceMinor: 50000,
      peakPrices: [],
      openingHours,
    });
    const today = todayInZone('UTC');
    const res = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${today}&to=${today}`);
    expect(res.status).toBe(200);
    const slots = res.body.data.days[0].slots;
    expect(slots).toHaveLength(24);
    expect(slots[0]).toMatchObject({ localStart: '00:00', localEnd: '01:00', status: 'PAST', canJoinWaitlist: false });
    expect(slots[23]).toMatchObject({ localStart: '23:00', localEnd: '24:00', canJoinWaitlist: false });
    expect(['AVAILABLE', 'PAST']).toContain(slots[23].status);
    const pastCount = slots.filter((slot: { status: string }) => slot.status === 'PAST').length;
    const availableCount = slots.filter((slot: { status: string }) => slot.status === 'AVAILABLE').length;
    expect(pastCount).toBeGreaterThanOrEqual(1);
    expect(pastCount + availableCount).toBe(24);
  });

  it('validates availability ranges and defaults to a 7-day window from today', async () => {
    const owner = await createOwnerAgent(ctx);
    const turf = await createPublishedTurf(ctx, owner.agent);
    const before = todayInZone(IST);

    const defaults = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability`);
    expect(defaults.status).toBe(200);
    const after = todayInZone(IST);
    const from = defaults.body.data.from as string;
    expect([before, after]).toContain(from);
    expect(defaults.body.data.to).toBe(addDays(from, 6));
    expect(defaults.body.data.days).toHaveLength(7);

    const fourteen = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${addDays(before, 1)}&to=${addDays(before, 14)}`);
    expect(fourteen.status).toBe(200);
    expect(fourteen.body.data.days).toHaveLength(14);

    const fifteen = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${addDays(before, 1)}&to=${addDays(before, 15)}`);
    expect(fifteen.status).toBe(400);
    const onlyFrom = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${before}`);
    expect(onlyFrom.status).toBe(400);
    const onlyTo = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?to=${before}`);
    expect(onlyTo.status).toBe(400);
    const reversed = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${addDays(before, 5)}&to=${addDays(before, 4)}`);
    expect(reversed.status).toBe(400);
    const past = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${addDays(before, -10)}&to=${addDays(before, -5)}`);
    expect(past.status).toBe(400);
    expect(past.body.error.details.fields[0].path).toBe('to');
    const invalidDate = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=2027-02-30&to=2027-03-05`);
    expect(invalidDate.status).toBe(400);

    // A range starting in the past is allowed as long as it ends today or later.
    const spanning = await request(ctx.app).get(`/api/v1/turfs/${turf.id}/availability?from=${addDays(before, -2)}&to=${before}`);
    expect(spanning.status).toBe(200);
    expect(spanning.body.data.days).toHaveLength(3);
    expect(spanning.body.data.days[0].slots.every((slot: { status: string }) => slot.status === 'PAST')).toBe(true);

    expect((await request(ctx.app).get(`/api/v1/turfs/${randomUUID()}/availability`)).status).toBe(404);
    const draft = await createTurf(owner.agent, validTurfInput({ name: 'Hidden Draft' }));
    expect((await request(ctx.app).get(`/api/v1/turfs/${draft.body.data.id}/availability`)).status).toBe(404);
  });
});
