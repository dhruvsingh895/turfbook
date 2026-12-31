import type { Pool, PoolClient } from 'pg';
import { config } from '../config';
import { isPgError } from '../db/errors';
import { withTransaction } from '../db/pool';
import type { AuthUser, PaginationDto, PriceBreakdownItemDto, WaitlistStatus } from '../domain/types';
import { AppError } from '../http/errors';
import type { WaitlistJoinInput } from '../http/payment-schemas';
import { beginIdempotent, completeIdempotent, hashRequestBody } from './idempotency';
import { enqueueOutbox } from './outbox';
import { loadScheduleRows, toScheduleConfig, type TurfRow } from './schedule';
import { findCanonicalSlot } from './slots';
import { toIso } from './users';

export const WAITLIST_JOIN_SCOPE = 'POST /api/v1/waitlist';

export interface SlotRef {
  turfId: string;
  startAt: Date;
  endAt: Date;
}

export interface WaitlistEntryOfferDto {
  bookingId: string;
  holdExpiresAt: string;
  amountMinor: number;
  currency: 'INR';
}

export interface WaitlistEntryDto {
  id: string;
  turfId: string;
  /** Additive summary so clients can show slot times in the turf's timezone. */
  turf: { id: string; name: string; city: string; timezone: string };
  startAt: string;
  endAt: string;
  status: WaitlistStatus;
  position: number | null;
  offer: WaitlistEntryOfferDto | null;
  createdAt: string;
  updatedAt: string;
}

interface WaitlistRow {
  id: string;
  turf_id: string;
  turf_name: string;
  turf_city: string;
  turf_timezone: string;
  player_id: string;
  start_at: Date;
  end_at: Date;
  status: WaitlistStatus;
  offer_reservation_id: string | null;
  offered_at: Date | null;
  offer_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
  offer_hold_expires_at: Date | null;
  offer_amount_minor: number | null;
  offer_currency: 'INR' | null;
  position: number | null;
  offer_expired: boolean;
}

interface ExpiredHoldRow {
  id: string;
  start_at: Date;
  end_at: Date;
}

const WAITLIST_SELECT = `
  SELECT w.id, w.turf_id, t.name AS turf_name, t.city AS turf_city, t.timezone AS turf_timezone,
         w.player_id, w.start_at, w.end_at, w.status,
         w.offer_reservation_id, w.offered_at, w.offer_expires_at,
         w.created_at, w.updated_at,
         w.offer_expires_at AS offer_hold_expires_at,
         ro.amount_minor AS offer_amount_minor,
         ro.currency AS offer_currency,
         (w.status = 'OFFERED' AND w.offer_expires_at IS NOT NULL AND w.offer_expires_at <= now()) AS offer_expired,
         CASE
           WHEN w.status = 'WAITING' THEN (
             SELECT count(*)::int
               FROM waitlist_entries w2
              WHERE w2.turf_id = w.turf_id
                AND w2.start_at = w.start_at
                AND w2.end_at = w.end_at
                AND w2.status = 'WAITING'
                AND (w2.created_at < w.created_at OR (w2.created_at = w.created_at AND w2.id <= w.id))
           )
           ELSE NULL
         END AS position
    FROM waitlist_entries w
    JOIN turfs t ON t.id = w.turf_id
    LEFT JOIN reservations ro ON ro.id = w.offer_reservation_id`;

function toWaitlistDto(row: WaitlistRow): WaitlistEntryDto {
  // A stale OFFERED row is presented as EXPIRED without mutating it: the expiry
  // sweeper owns the actual transition (and the next waitlist offer). This
  // read-side projection cannot race with a payment confirmation.
  const effectiveStatus: WaitlistStatus =
    row.status === 'OFFERED' && row.offer_expired ? 'EXPIRED' : row.status;
  const hasOffer =
    effectiveStatus === 'OFFERED' &&
    row.offer_reservation_id !== null &&
    row.offer_expires_at !== null;
  return {
    id: row.id,
    turfId: row.turf_id,
    turf: {
      id: row.turf_id,
      name: row.turf_name,
      city: row.turf_city,
      timezone: row.turf_timezone,
    },
    startAt: toIso(row.start_at),
    endAt: toIso(row.end_at),
    status: effectiveStatus,
    position: effectiveStatus === 'WAITING' && row.position !== null ? Number(row.position) : null,
    offer: hasOffer
      ? {
          bookingId: row.offer_reservation_id!,
          holdExpiresAt: toIso(row.offer_hold_expires_at ?? row.offer_expires_at!),
          amountMinor: row.offer_amount_minor ?? 0,
          currency: row.offer_currency ?? 'INR',
        }
      : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function uniqueSlotsForExpiredRows(turfId: string, rows: Array<{ start_at: Date; end_at: Date }>): SlotRef[] {
  const map = new Map<string, SlotRef>();
  for (const row of rows) {
    const key = `${row.start_at.getTime()}:${row.end_at.getTime()}`;
    if (!map.has(key)) {
      map.set(key, { turfId, startAt: new Date(row.start_at), endAt: new Date(row.end_at) });
    }
  }
  return [...map.values()].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

/**
 * Marks stale HELD reservations overlapping [startAt, endAt) as EXPIRED, closes
 * their unpaid payments, and marks any linked OFFERED waitlist entry EXPIRED.
 * Callers must already hold the turf row lock and call offerNextWaitlistEntryInTx
 * for each affected slot afterwards.
 */
async function expireStaleHoldRowsInRangeInTx(
  client: PoolClient,
  params: { turfId: string; startAt: Date; endAt: Date },
): Promise<ExpiredHoldRow[]> {
  const expired = await client.query<ExpiredHoldRow>(
    `UPDATE reservations
        SET status = 'EXPIRED', hold_expires_at = NULL
      WHERE turf_id = $1
        AND status = 'HELD'
        AND hold_expires_at <= now()
        AND start_at < $3 AND end_at > $2
      RETURNING id, start_at, end_at`,
    [params.turfId, params.startAt, params.endAt],
  );
  return expired.rows;
}

async function applyExpiredHoldSideEffectsInTx(client: PoolClient, expired: ExpiredHoldRow[]): Promise<void> {
  if (expired.length === 0) return;
  const ids = expired.map((row) => row.id);
  await client.query(
    `UPDATE payments
        SET status = 'CLOSED', closed_at = now()
      WHERE reservation_id = ANY($1::uuid[]) AND status IN ('CREATED', 'PENDING')`,
    [ids],
  );
  // An expired offer hold closes the waitlist entry that pointed at it. The
  // entry's terminal rows retain their offer metadata for history.
  await client.query(
    `UPDATE waitlist_entries
        SET status = 'EXPIRED'
      WHERE status = 'OFFERED' AND offer_reservation_id = ANY($1::uuid[])`,
    [ids],
  );
}

async function cancelWaitingForSlotInTx(client: PoolClient, slot: SlotRef): Promise<void> {
  await client.query(
    `UPDATE waitlist_entries
        SET status = 'CANCELLED'
      WHERE turf_id = $1 AND start_at = $2 AND end_at = $3 AND status = 'WAITING'`,
    [slot.turfId, slot.startAt, slot.endAt],
  );
}

export interface WaitlistOfferResult {
  entryId: string;
  reservationId: string;
  playerId: string;
  holdExpiresAt: Date;
}

/**
 * Offers the exact canonical slot to the first WAITING entry (FIFO by
 * created_at, id). The caller must hold the turf row lock (at least FOR UPDATE
 * for the whole release transaction). Creates the offer HELD reservation, its
 * CREATED payment row, updates the entry to OFFERED, and writes the offer email
 * to the outbox in the caller's transaction.
 */
export async function offerNextWaitlistEntryInTx(
  client: PoolClient,
  slot: SlotRef,
): Promise<WaitlistOfferResult | null> {
  const turfResult = await client.query<TurfRow>('SELECT * FROM turfs WHERE id = $1', [slot.turfId]);
  const turf = turfResult.rows[0];
  if (!turf) return null;

  // Expire any stale holds overlapping the slot first; expired holds still
  // participate in the exclusion constraint until updated.
  const stale = await expireStaleHoldRowsInRangeInTx(client, slot);
  if (stale.length > 0) {
    await applyExpiredHoldSideEffectsInTx(client, stale);
  }

  if (turf.status !== 'ACTIVE') {
    await cancelWaitingForSlotInTx(client, slot);
    return null;
  }

  const nowResult = await client.query<{ db_now: Date }>('SELECT now() AS db_now');
  const dbNow = nowResult.rows[0]?.db_now;
  if (!dbNow) throw new Error('Database did not return now()');

  const { hours, peaks } = await loadScheduleRows(client, turf.id);
  const schedule = toScheduleConfig(turf, hours, peaks);
  const canonical = findCanonicalSlot(schedule, slot.startAt);
  if (
    !canonical ||
    canonical.endAt.getTime() !== slot.endAt.getTime() ||
    canonical.startAt.getTime() <= dbNow.getTime()
  ) {
    await cancelWaitingForSlotInTx(client, slot);
    return null;
  }

  const active = await client.query(
    `SELECT 1 FROM reservations
      WHERE turf_id = $1 AND status IN ('HELD', 'CONFIRMED', 'BLOCKED')
        AND start_at < $3 AND end_at > $2
      LIMIT 1`,
    [turf.id, slot.startAt, slot.endAt],
  );
  if ((active.rowCount ?? 0) > 0) return null;

  const next = await client.query<{ id: string; player_id: string }>(
    `SELECT id, player_id
       FROM waitlist_entries
      WHERE turf_id = $1 AND start_at = $2 AND end_at = $3 AND status = 'WAITING'
      ORDER BY created_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED`,
    [turf.id, slot.startAt, slot.endAt],
  );
  const entry = next.rows[0];
  if (!entry) return null;

  const breakdown: PriceBreakdownItemDto[] = [{ peak: canonical.isPeak, priceMinor: canonical.priceMinor }];
  const inserted = await client.query<{ id: string; hold_expires_at: Date }>(
    `INSERT INTO reservations
       (turf_id, kind, status, player_id, created_by_user_id, start_at, end_at, hold_expires_at,
        currency, amount_minor, price_breakdown)
     VALUES ($1, 'BOOKING', 'HELD', $2, $2, $3, $4,
             now() + make_interval(mins => $5), 'INR', $6, $7::jsonb)
     RETURNING id, hold_expires_at`,
    [
      turf.id,
      entry.player_id,
      slot.startAt,
      slot.endAt,
      config.waitlistOfferTtlMinutes,
      canonical.priceMinor,
      JSON.stringify(breakdown),
    ],
  );
  const offerReservation = inserted.rows[0];
  if (!offerReservation) throw new Error('Waitlist offer reservation insert returned no row');

  await client.query(
    `INSERT INTO payments (reservation_id, amount_minor, currency) VALUES ($1, $2, 'INR')`,
    [offerReservation.id, canonical.priceMinor],
  );

  const updatedEntry = await client.query(
    `UPDATE waitlist_entries
        SET status = 'OFFERED',
            offer_reservation_id = $2,
            offered_at = now(),
            offer_expires_at = $3
      WHERE id = $1 AND status = 'WAITING'`,
    [entry.id, offerReservation.id, offerReservation.hold_expires_at],
  );
  if (updatedEntry.rowCount !== 1) {
    throw new Error(`Waitlist entry ${entry.id} was no longer WAITING while creating an offer`);
  }

  const playerResult = await client.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [
    entry.player_id,
  ]);
  const player = playerResult.rows[0];
  if (!player) throw new Error('Waitlist entry player not found');

  await enqueueOutbox(client, {
    topic: 'waitlist_offer',
    recipientEmail: player.email,
    dedupeKey: `waitlist_offer:${entry.id}`,
    payload: {
      entryId: entry.id,
      bookingId: offerReservation.id,
      turfId: turf.id,
      turfName: turf.name,
      timezone: turf.timezone,
      startAt: toIso(slot.startAt),
      endAt: toIso(slot.endAt),
      amountMinor: canonical.priceMinor,
      currency: 'INR',
      holdExpiresAt: toIso(offerReservation.hold_expires_at),
    },
  });

  return {
    entryId: entry.id,
    reservationId: offerReservation.id,
    playerId: entry.player_id,
    holdExpiresAt: offerReservation.hold_expires_at,
  };
}

/**
 * Emits the next waitlist offer for a slot whose previous active claim just
 * ended (cancellation, decline, expiry, or late capture). Must be called in the
 * same transaction after the old reservation left the active statuses.
 */
export async function releaseSlotAndOfferNextInTx(client: PoolClient, slot: SlotRef): Promise<WaitlistOfferResult | null> {
  const stale = await expireStaleHoldRowsInRangeInTx(client, slot);
  if (stale.length > 0) {
    await applyExpiredHoldSideEffectsInTx(client, stale);
  }
  return offerNextWaitlistEntryInTx(client, slot);
}

/**
 * Committed pre-step for POST /bookings and owner blocks: expire stale holds on
 * a range and run any resulting waitlist offers in their own transaction so a
 * later direct-booking/block conflict cannot roll the offer back.
 */
export async function expireStaleHoldsForRangeStandalone(
  pool: Pool,
  params: { turfId: string; startAt: Date; endAt: Date },
): Promise<{ expiredHolds: number; offers: number }> {
  return withTransaction(pool, async (client) => {
    const turf = await client.query<{ id: string }>('SELECT id FROM turfs WHERE id = $1 FOR UPDATE', [params.turfId]);
    if ((turf.rowCount ?? 0) === 0) return { expiredHolds: 0, offers: 0 };

    const expired = await expireStaleHoldRowsInRangeInTx(client, params);
    if (expired.length === 0) return { expiredHolds: 0, offers: 0 };
    await applyExpiredHoldSideEffectsInTx(client, expired);

    let offers = 0;
    for (const slot of uniqueSlotsForExpiredRows(params.turfId, expired)) {
      const offer = await offerNextWaitlistEntryInTx(client, slot);
      if (offer) offers += 1;
    }
    return { expiredHolds: expired.length, offers };
  });
}

/**
 * Periodic expiry sweep: expires HELD rows past their hold deadline, closes
 * unpaid payments, closes linked OFFERED entries, makes the next waitlist
 * offers in the same transaction, and cancels stale WAITING entries whose slot
 * has started or whose turf is no longer ACTIVE.
 */
export async function sweepExpiredHolds(
  pool: Pool,
  options: { limit?: number } = {},
): Promise<{ expiredHolds: number; offers: number; cancelledWaiting: number }> {
  const limit = options.limit ?? 200;
  return withTransaction(pool, async (client) => {
    const candidates = await client.query<{ id: string; turf_id: string }>(
      `SELECT id, turf_id
         FROM reservations
        WHERE status = 'HELD' AND hold_expires_at <= now()
        ORDER BY hold_expires_at, id
        LIMIT $1`,
      [limit],
    );

    let expiredHolds = 0;
    let offers = 0;

    if (candidates.rows.length > 0) {
      const turfIds = [...new Set(candidates.rows.map((row) => row.turf_id))].sort();
      await client.query('SELECT id FROM turfs WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [turfIds]);

      const ids = candidates.rows.map((row) => row.id);
      const expired = await client.query<{ id: string; turf_id: string; start_at: Date; end_at: Date }>(
        `UPDATE reservations
            SET status = 'EXPIRED', hold_expires_at = NULL
          WHERE id = ANY($1::uuid[]) AND status = 'HELD' AND hold_expires_at <= now()
          RETURNING id, turf_id, start_at, end_at`,
        [ids],
      );
      expiredHolds = expired.rows.length;
      if (expiredHolds > 0) {
        await applyExpiredHoldSideEffectsInTx(client, expired.rows);

        const slotsByKey = new Map<string, SlotRef>();
        for (const row of expired.rows) {
          for (const slot of uniqueSlotsForExpiredRows(row.turf_id, [row])) {
            const key = `${slot.turfId}:${slot.startAt.getTime()}:${slot.endAt.getTime()}`;
            if (!slotsByKey.has(key)) slotsByKey.set(key, slot);
          }
        }
        const slots = [...slotsByKey.values()].sort((a, b) => {
          if (a.turfId !== b.turfId) return a.turfId < b.turfId ? -1 : 1;
          return a.startAt.getTime() - b.startAt.getTime();
        });
        for (const slot of slots) {
          const offer = await offerNextWaitlistEntryInTx(client, slot);
          if (offer) offers += 1;
        }
      }
    }

    const cancelled = await client.query(
      `UPDATE waitlist_entries w
          SET status = 'CANCELLED'
         FROM turfs t
        WHERE w.turf_id = t.id
          AND w.status = 'WAITING'
          AND (w.start_at <= now() OR t.status <> 'ACTIVE')`,
    );

    return { expiredHolds, offers, cancelledWaiting: cancelled.rowCount ?? 0 };
  });
}

// --- Player endpoints ---

export interface WaitlistJoinResponseBody {
  data: WaitlistEntryDto;
}

export async function joinWaitlist(
  pool: Pool,
  params: { user: AuthUser; input: WaitlistJoinInput; idempotencyKey: string },
): Promise<{ status: number; body: WaitlistJoinResponseBody; replayed: boolean }> {
  const { user, input, idempotencyKey } = params;
  const requestHash = hashRequestBody(input);
  const requestedStart = new Date(input.startAt);

  try {
    return await withTransaction(pool, async (client) => {
      const started = await beginIdempotent(client, {
        userId: user.id,
        scope: WAITLIST_JOIN_SCOPE,
        key: idempotencyKey,
        requestHash,
      });
      if (started.kind === 'replay' && started.response) {
        return {
          status: started.response.status,
          body: started.response.body as WaitlistJoinResponseBody,
          replayed: true,
        };
      }

      const turfResult = await client.query<TurfRow>('SELECT * FROM turfs WHERE id = $1 FOR SHARE', [input.turfId]);
      const turf = turfResult.rows[0];
      if (!turf) throw new AppError(404, 'NOT_FOUND', 'Turf not found.');
      if (turf.status !== 'ACTIVE') {
        throw new AppError(422, 'WAITLIST_NOT_ALLOWED', 'Waitlist is not available for this slot.');
      }

      const nowResult = await client.query<{ db_now: Date }>('SELECT now() AS db_now');
      const dbNow = nowResult.rows[0]?.db_now;
      if (!dbNow) throw new Error('Database did not return now()');

      const { hours, peaks } = await loadScheduleRows(client, turf.id);
      const schedule = toScheduleConfig(turf, hours, peaks);
      const slot = findCanonicalSlot(schedule, requestedStart);
      if (!slot || slot.startAt.getTime() <= dbNow.getTime()) {
        throw new AppError(422, 'WAITLIST_NOT_ALLOWED', 'Waitlist is not available for this slot.');
      }

      const claims = await client.query<{ id: string; player_id: string; kind: string; status: string }>(
        `SELECT id, player_id, kind, status
           FROM reservations
          WHERE turf_id = $1
            AND start_at < $3 AND end_at > $2
            AND (status = 'BLOCKED' OR status = 'CONFIRMED' OR (status = 'HELD' AND hold_expires_at > $4))
          FOR SHARE`,
        [turf.id, slot.startAt, slot.endAt, dbNow],
      );

      if (claims.rows.some((claim) => claim.status === 'BLOCKED')) {
        throw new AppError(422, 'WAITLIST_NOT_ALLOWED', 'Waitlist is not available for a blocked slot.');
      }
      if (claims.rows.length === 0) {
        throw new AppError(409, 'SLOT_AVAILABLE', 'This slot is available to book directly.', {
          details: { turfId: turf.id, startAt: slot.startAt.toISOString() },
        });
      }
      if (claims.rows.some((claim) => claim.kind === 'BOOKING' && claim.player_id === user.id)) {
        throw new AppError(409, 'ALREADY_HAS_SLOT', 'You already hold or have booked this slot.');
      }

      const existing = await client.query(
        `SELECT id FROM waitlist_entries
          WHERE turf_id = $1 AND start_at = $2 AND end_at = $3 AND player_id = $4
            AND status IN ('WAITING', 'OFFERED')
          FOR UPDATE`,
        [turf.id, slot.startAt, slot.endAt, user.id],
      );
      if ((existing.rowCount ?? 0) > 0) {
        throw new AppError(409, 'ALREADY_WAITLISTED', 'You already have an open waitlist entry for this slot.');
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO waitlist_entries (turf_id, player_id, start_at, end_at)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [turf.id, user.id, slot.startAt, slot.endAt],
      );
      const entryId = inserted.rows[0]?.id;
      if (!entryId) throw new Error('Waitlist insert returned no row');

      const loaded = await client.query<WaitlistRow>(`${WAITLIST_SELECT} WHERE w.id = $1`, [entryId]);
      const row = loaded.rows[0];
      if (!row) throw new Error('Waitlist entry reload returned no row');

      const body: WaitlistJoinResponseBody = { data: toWaitlistDto(row) };
      await completeIdempotent(client, {
        userId: user.id,
        scope: WAITLIST_JOIN_SCOPE,
        key: idempotencyKey,
        status: 201,
        body,
      });
      return { status: 201, body, replayed: false };
    });
  } catch (error) {
    if (isPgError(error, '23505', 'waitlist_one_open_per_player_slot')) {
      throw new AppError(409, 'ALREADY_WAITLISTED', 'You already have an open waitlist entry for this slot.');
    }
    throw error;
  }
}

export async function listOwnWaitlistEntries(
  pool: Pool,
  user: AuthUser,
  query: { page: number; limit: number },
): Promise<{ items: WaitlistEntryDto[]; pagination: PaginationDto }> {
  const countResult = await pool.query<{ total: string }>(
    'SELECT count(*)::text AS total FROM waitlist_entries WHERE player_id = $1',
    [user.id],
  );
  const total = Number(countResult.rows[0]?.total ?? 0);

  const offset = (query.page - 1) * query.limit;
  const rows = await pool.query<WaitlistRow>(
    `${WAITLIST_SELECT}
      WHERE w.player_id = $1
      ORDER BY w.created_at DESC, w.id DESC
      LIMIT $2 OFFSET $3`,
    [user.id, query.limit, offset],
  );

  return {
    items: rows.rows.map(toWaitlistDto),
    pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
  };
}

/**
 * Withdraws a WAITING entry or declines an OFFERED one. Declining cancels the
 * offer hold and offers the slot to the next WAITING entry in the same
 * transaction. Terminal states are returned unchanged (idempotent 200).
 */
export async function deleteWaitlistEntry(
  pool: Pool,
  user: AuthUser,
  entryId: string,
): Promise<WaitlistEntryDto> {
  return withTransaction(pool, async (client) => {
    const initialResult = await client.query<{ id: string; player_id: string; turf_id: string; offer_reservation_id: string | null }>(
      'SELECT id, player_id, turf_id, offer_reservation_id FROM waitlist_entries WHERE id = $1',
      [entryId],
    );
    const initial = initialResult.rows[0];
    if (!initial || initial.player_id !== user.id) {
      throw new AppError(404, 'NOT_FOUND', 'Waitlist entry not found.');
    }

    // Lock order: turf -> reservation -> waitlist entry.
    await client.query('SELECT id FROM turfs WHERE id = $1 FOR UPDATE', [initial.turf_id]);
    if (initial.offer_reservation_id) {
      await client.query('SELECT id FROM reservations WHERE id = $1 FOR UPDATE', [initial.offer_reservation_id]);
    }

    const entryResult = await client.query<WaitlistRow>(
      `SELECT w.id, w.turf_id, t.name AS turf_name, t.city AS turf_city, t.timezone AS turf_timezone,
              w.player_id, w.start_at, w.end_at, w.status,
              w.offer_reservation_id, w.offered_at, w.offer_expires_at, w.created_at, w.updated_at,
              w.offer_expires_at AS offer_hold_expires_at,
              ro.amount_minor AS offer_amount_minor, ro.currency AS offer_currency,
              NULL::int AS position,
              (w.status = 'OFFERED' AND w.offer_expires_at IS NOT NULL AND w.offer_expires_at <= now()) AS offer_expired
         FROM waitlist_entries w
         JOIN turfs t ON t.id = w.turf_id
         LEFT JOIN reservations ro ON ro.id = w.offer_reservation_id
        WHERE w.id = $1
        FOR UPDATE OF w`,
      [entryId],
    );
    const entry = entryResult.rows[0];
    if (!entry) throw new AppError(404, 'NOT_FOUND', 'Waitlist entry not found.');
    if (entry.player_id !== user.id) throw new AppError(404, 'NOT_FOUND', 'Waitlist entry not found.');

    if (entry.status === 'WAITING') {
      const updated = await client.query<{ updated_at: Date }>(
        `UPDATE waitlist_entries SET status = 'CANCELLED' WHERE id = $1 RETURNING updated_at`,
        [entry.id],
      );
      entry.status = 'CANCELLED';
      entry.updated_at = updated.rows[0]?.updated_at ?? entry.updated_at;
      return toWaitlistDto(entry);
    }

    if (entry.status !== 'OFFERED') {
      return toWaitlistDto(entry);
    }

    const reservationId = entry.offer_reservation_id;
    if (reservationId) {
      const reservationResult = await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM reservations WHERE id = $1 FOR UPDATE',
        [reservationId],
      );
      const reservation = reservationResult.rows[0];
      if (reservation && reservation.status === 'CONFIRMED') {
        // A confirmation that won the race already fulfilled this offer.
        const fulfilled = await client.query<{ updated_at: Date }>(
          `UPDATE waitlist_entries SET status = 'FULFILLED' WHERE id = $1 RETURNING updated_at`,
          [entry.id],
        );
        entry.status = 'FULFILLED';
        entry.updated_at = fulfilled.rows[0]?.updated_at ?? entry.updated_at;
        return toWaitlistDto(entry);
      }
      if (reservation && reservation.status === 'HELD') {
        await client.query(
          `UPDATE reservations
              SET status = 'CANCELLED',
                  hold_expires_at = NULL,
                  cancelled_at = now(),
                  cancelled_by_user_id = $2,
                  cancellation_reason = 'WAITLIST_DECLINED'
            WHERE id = $1`,
          [reservation.id, user.id],
        );
        await client.query(
          `UPDATE payments
              SET status = 'CLOSED', closed_at = now()
            WHERE reservation_id = $1 AND status IN ('CREATED', 'PENDING')`,
          [reservation.id],
        );
      }
    }

    const declined = await client.query<{ updated_at: Date }>(
      `UPDATE waitlist_entries SET status = 'DECLINED' WHERE id = $1 RETURNING updated_at`,
      [entry.id],
    );
    entry.status = 'DECLINED';
    entry.updated_at = declined.rows[0]?.updated_at ?? entry.updated_at;

    await releaseSlotAndOfferNextInTx(client, {
      turfId: entry.turf_id,
      startAt: entry.start_at,
      endAt: entry.end_at,
    });

    return toWaitlistDto(entry);
  });
}
