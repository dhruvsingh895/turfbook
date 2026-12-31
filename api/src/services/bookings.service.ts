import type { Pool } from 'pg';
import { config } from '../config';
import { isPgError } from '../db/errors';
import { withTransaction, type Queryable } from '../db/pool';
import type {
  AuthUser,
  BookingDto,
  BookingPaymentDto,
  PaginationDto,
  PaymentStatus,
  PriceBreakdownItemDto,
  RefundDto,
  RefundStatus,
} from '../domain/types';
import { AppError } from '../http/errors';
import type { CreateBookingInput, ListBookingsQuery } from '../http/booking-schemas';
import type { ListOwnerBookingsQuery } from '../http/payment-schemas';
import { beginIdempotent, completeIdempotent, hashRequestBody } from './idempotency';
import { findCanonicalSlot } from './slots';
import { loadScheduleRows, toScheduleConfig, type TurfRow } from './schedule';
import { currentMonthBoundsInZone, localDayRangeToUtc } from './time';
import { toIso } from './users';
import { expireStaleHoldsForRangeStandalone } from './waitlist.service';

export const CREATE_BOOKING_SCOPE = 'POST /api/v1/bookings';

export interface CreateBookingResponseBody {
  data: { booking: BookingDto; payment: BookingPaymentDto };
}

export interface CreateHoldResult {
  status: number;
  body: CreateBookingResponseBody;
  replayed: boolean;
}

export interface BookingRow {
  id: string;
  turf_id: string;
  status: BookingDto['status'];
  player_id: string;
  start_at: Date;
  end_at: Date;
  hold_expires_at: Date | null;
  currency: 'INR';
  amount_minor: number;
  price_breakdown: unknown;
  cancelled_at: Date | null;
  cancellation_reason: string | null;
  created_at: Date;
  updated_at: Date;
  turf_name: string;
  turf_city: string;
  turf_timezone: string;
  turf_owner_id: string;
  payment_id: string;
  payment_status: PaymentStatus;
  payment_amount_minor: number;
  payment_currency: 'INR';
  payment_paid_at: Date | null;
  player_full_name: string;
  player_email: string;
}

export interface RefundRow {
  id: string;
  payment_id: string;
  amount_minor: number;
  status: RefundStatus;
  reason: string;
  processed_at: Date | null;
  created_at: Date;
}

export const BOOKING_SELECT = `
  SELECT r.id, r.turf_id, r.status, r.player_id, r.start_at, r.end_at, r.hold_expires_at,
         r.currency, r.amount_minor, r.price_breakdown, r.cancelled_at, r.cancellation_reason,
         r.created_at, r.updated_at,
         t.name AS turf_name, t.city AS turf_city, t.timezone AS turf_timezone, t.owner_id AS turf_owner_id,
         p.id AS payment_id, p.status AS payment_status, p.amount_minor AS payment_amount_minor,
         p.currency AS payment_currency, p.paid_at AS payment_paid_at,
         u.full_name AS player_full_name, u.email AS player_email
    FROM reservations r
    JOIN turfs t ON t.id = r.turf_id
    JOIN payments p ON p.reservation_id = r.id
    JOIN users u ON u.id = r.player_id`;

export function toRefundDto(row: RefundRow): RefundDto {
  return {
    id: row.id,
    amountMinor: row.amount_minor,
    status: row.status,
    reason: row.reason,
    processedAt: row.processed_at ? toIso(row.processed_at) : null,
    createdAt: toIso(row.created_at),
  };
}

async function loadRefundsByPayment(db: Queryable, paymentIds: string[]): Promise<Map<string, RefundDto[]>> {
  const map = new Map<string, RefundDto[]>();
  if (paymentIds.length === 0) return map;
  const result = await db.query<RefundRow>(
    `SELECT id, payment_id, amount_minor, status, reason, processed_at, created_at
       FROM refunds
      WHERE payment_id = ANY($1::uuid[])
      ORDER BY created_at, id`,
    [paymentIds],
  );
  for (const row of result.rows) {
    const list = map.get(row.payment_id) ?? [];
    list.push(toRefundDto(row));
    map.set(row.payment_id, list);
  }
  return map;
}

function toBookingDto(row: BookingRow, refunds: RefundDto[], includePlayer: boolean): BookingDto {
  const dto: BookingDto = {
    id: row.id,
    turfId: row.turf_id,
    turf: { id: row.turf_id, name: row.turf_name, city: row.turf_city, timezone: row.turf_timezone },
    playerId: row.player_id,
    status: row.status,
    startAt: toIso(row.start_at),
    endAt: toIso(row.end_at),
    holdExpiresAt: row.status === 'HELD' && row.hold_expires_at ? toIso(row.hold_expires_at) : null,
    currency: row.currency,
    amountMinor: row.amount_minor,
    priceBreakdown: Array.isArray(row.price_breakdown) ? (row.price_breakdown as PriceBreakdownItemDto[]) : [],
    payment: {
      id: row.payment_id,
      status: row.payment_status,
      amountMinor: row.payment_amount_minor,
      currency: row.payment_currency,
      paidAt: row.payment_paid_at ? toIso(row.payment_paid_at) : null,
    },
    refunds,
    cancelledAt: row.cancelled_at ? toIso(row.cancelled_at) : null,
    cancellationReason: row.cancellation_reason,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
  if (includePlayer) {
    dto.player = { id: row.player_id, fullName: row.player_full_name, email: row.player_email };
  }
  return dto;
}

export async function mapBookingRows(
  db: Queryable,
  rows: BookingRow[],
  includePlayer: boolean,
): Promise<BookingDto[]> {
  const refunds = await loadRefundsByPayment(
    db,
    rows.map((row) => row.payment_id),
  );
  return rows.map((row) => toBookingDto(row, refunds.get(row.payment_id) ?? [], includePlayer));
}

/** Reloads one booking with its payment/refunds using the given queryable (often a transaction client). */
export async function loadBookingDtoById(
  db: Queryable,
  bookingId: string,
  includePlayer: boolean,
): Promise<BookingDto> {
  const result = await db.query<BookingRow>(`${BOOKING_SELECT} WHERE r.id = $1 AND r.kind = 'BOOKING'`, [bookingId]);
  const row = result.rows[0];
  if (!row) throw new Error(`Booking ${bookingId} not found after mutation`);
  const [dto] = await mapBookingRows(db, [row], includePlayer);
  if (!dto) throw new Error(`Booking ${bookingId} DTO mapping returned no row`);
  return dto;
}

interface TurfRowWithSchedule extends TurfRow {}

/**
 * Resolves the exact canonical slot for a booking request without taking a
 * lock. Used only by the committed stale-hold pre-step; the main transaction
 * re-validates everything under the turf lock.
 */
async function resolveCanonicalSlotForPreStep(
  db: Queryable,
  turfId: string,
  requestedStart: Date,
): Promise<{ startAt: Date; endAt: Date } | null> {
  const turfResult = await db.query<TurfRowWithSchedule & { db_now: Date }>(
    'SELECT t.*, now() AS db_now FROM turfs t WHERE t.id = $1',
    [turfId],
  );
  const turf = turfResult.rows[0];
  if (!turf || turf.status !== 'ACTIVE') return null;
  const dbNow = turf.db_now;
  if (!dbNow) throw new Error('Database did not return now()');
  const { hours, peaks } = await loadScheduleRows(db, turf.id);
  const schedule = toScheduleConfig(turf, hours, peaks);
  const slot = findCanonicalSlot(schedule, requestedStart);
  if (!slot || slot.startAt.getTime() <= dbNow.getTime()) return null;
  return { startAt: slot.startAt, endAt: slot.endAt };
}

async function hasUnexpiredIdempotencyRecord(
  db: Queryable,
  params: { userId: string; scope: string; key: string },
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM idempotency_keys
      WHERE user_id = $1 AND scope = $2 AND key = $3 AND expires_at > now()`,
    [params.userId, params.scope, params.key],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Creates a HELD reservation and its CREATED payment row in one transaction,
 * protected by the reservations_no_overlap exclusion constraint and an
 * Idempotency-Key. Stale holds on the target range are expired first because
 * expired-but-unswept holds still take part in the exclusion constraint.
 */
export async function createHold(
  pool: Pool,
  params: { user: AuthUser; input: CreateBookingInput; idempotencyKey: string },
): Promise<CreateHoldResult> {
  const { user, input, idempotencyKey } = params;
  const requestHash = hashRequestBody(input);
  const requestedStart = new Date(input.startAt);

  // Expire stale holds on the target slot in a transaction of their own BEFORE
  // attempting the direct hold. Expiry can create a waitlist offer hold, and
  // that offer must survive even if this direct request then loses the
  // exclusion constraint (409 SLOT_UNAVAILABLE) and rolls back. Replays of an
  // unexpired idempotency key skip this pre-step.
  const hasExistingKey = await hasUnexpiredIdempotencyRecord(pool, {
    userId: user.id,
    scope: CREATE_BOOKING_SCOPE,
    key: idempotencyKey,
  });
  if (!hasExistingKey) {
    const canonical = await resolveCanonicalSlotForPreStep(pool, input.turfId, requestedStart);
    if (canonical) {
      await expireStaleHoldsForRangeStandalone(pool, {
        turfId: input.turfId,
        startAt: canonical.startAt,
        endAt: canonical.endAt,
      });
    }
  }

  try {
    return await withTransaction(pool, async (client) => {
      const started = await beginIdempotent(client, {
        userId: user.id,
        scope: CREATE_BOOKING_SCOPE,
        key: idempotencyKey,
        requestHash,
      });
      if (started.kind === 'replay' && started.response) {
        return {
          status: started.response.status,
          body: started.response.body as CreateBookingResponseBody,
          replayed: true,
        };
      }

      // FOR SHARE lets concurrent holds on this turf proceed while blocking owner
      // schedule/block edits (which take FOR UPDATE) until this transaction ends.
      const turfResult = await client.query<TurfRow & { db_now: Date }>(
        'SELECT t.*, now() AS db_now FROM turfs t WHERE t.id = $1 FOR SHARE',
        [input.turfId],
      );
      const turf = turfResult.rows[0];
      if (!turf) throw new AppError(404, 'NOT_FOUND', 'Turf not found.');
      if (turf.status !== 'ACTIVE') {
        throw new AppError(422, 'INVALID_SLOT', 'This slot is not a valid future slot for the turf.');
      }

      const dbNow = turf.db_now;
      if (!dbNow) throw new Error('Database did not return now()');

      const { hours, peaks } = await loadScheduleRows(client, turf.id);
      const schedule = toScheduleConfig(turf, hours, peaks);
      const slot = findCanonicalSlot(schedule, requestedStart);
      if (!slot || slot.startAt.getTime() <= dbNow.getTime()) {
        throw new AppError(422, 'INVALID_SLOT', 'This slot is not a valid future slot for the turf.');
      }

      const breakdown: PriceBreakdownItemDto[] = [{ peak: slot.isPeak, priceMinor: slot.priceMinor }];
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO reservations
           (turf_id, kind, status, player_id, created_by_user_id, start_at, end_at, hold_expires_at, currency, amount_minor, price_breakdown)
         VALUES ($1, 'BOOKING', 'HELD', $2, $2, $3, $4, now() + make_interval(secs => $5), 'INR', $6, $7::jsonb)
         RETURNING id`,
        [turf.id, user.id, slot.startAt, slot.endAt, config.holdTtlSeconds, slot.priceMinor, JSON.stringify(breakdown)],
      );
      const reservationId = inserted.rows[0]?.id;
      if (!reservationId) throw new Error('Reservation insert returned no row');

      await client.query(
        `INSERT INTO payments (reservation_id, amount_minor, currency) VALUES ($1, $2, 'INR')`,
        [reservationId, slot.priceMinor],
      );

      const bookingResult = await client.query<BookingRow>(`${BOOKING_SELECT} WHERE r.id = $1`, [reservationId]);
      const bookingRow = bookingResult.rows[0];
      if (!bookingRow) throw new Error('Booking reload returned no row');
      const booking = toBookingDto(bookingRow, [], false);
      const body: CreateBookingResponseBody = { data: { booking, payment: booking.payment } };

      await completeIdempotent(client, {
        userId: user.id,
        scope: CREATE_BOOKING_SCOPE,
        key: idempotencyKey,
        status: 201,
        body,
      });

      return { status: 201, body, replayed: false };
    });
  } catch (error) {
    if (isPgError(error, '23P01', 'reservations_no_overlap')) {
      throw new AppError(409, 'SLOT_UNAVAILABLE', 'This slot is no longer available.', {
        details: { turfId: input.turfId, startAt: input.startAt },
      });
    }
    throw error;
  }
}

export async function listOwnBookings(
  pool: Pool,
  user: AuthUser,
  query: ListBookingsQuery,
): Promise<{ items: BookingDto[]; pagination: PaginationDto }> {
  const conditions: string[] = [`r.kind = 'BOOKING'`, `r.player_id = $1`];
  const params: unknown[] = [user.id];

  if (query.scope === 'upcoming') {
    conditions.push(`r.start_at > now() AND r.status IN ('HELD', 'CONFIRMED')`);
  } else if (query.scope === 'past') {
    conditions.push(`(r.start_at <= now() OR r.status NOT IN ('HELD', 'CONFIRMED'))`);
  }
  if (query.status !== undefined) {
    params.push(query.status);
    conditions.push(`r.status = $${params.length}::reservation_status`);
  }
  const where = conditions.join(' AND ');

  const countResult = await pool.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM reservations r WHERE ${where}`,
    params,
  );
  const total = Number(countResult.rows[0]?.total ?? 0);

  const offset = (query.page - 1) * query.limit;
  const rows = await pool.query<BookingRow>(
    `${BOOKING_SELECT}
      WHERE ${where}
      ORDER BY r.start_at DESC, r.id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, query.limit, offset],
  );
  const items = await mapBookingRows(pool, rows.rows, false);

  return {
    items,
    pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
  };
}

export async function getBookingForUser(
  pool: Pool,
  user: AuthUser,
  bookingId: string,
): Promise<BookingDto> {
  const result = await pool.query<BookingRow>(`${BOOKING_SELECT} WHERE r.id = $1 AND r.kind = 'BOOKING'`, [bookingId]);
  const row = result.rows[0];
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Booking not found.');

  const isOwnerOfTurf = row.turf_owner_id === user.id;
  const isAdmin = user.role === 'ADMIN';
  const isPlayer = row.player_id === user.id;
  if (!isPlayer && !isOwnerOfTurf && !isAdmin) {
    // Do not reveal that the booking exists to unrelated users.
    throw new AppError(404, 'NOT_FOUND', 'Booking not found.');
  }

  const [dto] = await mapBookingRows(pool, [row], isOwnerOfTurf || isAdmin);
  if (!dto) throw new Error('Booking DTO mapping returned no row');
  return dto;
}

export async function listOwnerBookings(
  pool: Pool,
  params: { ownerId: string; turfId: string; query: ListOwnerBookingsQuery },
): Promise<{ items: BookingDto[]; pagination: PaginationDto }> {
  const { ownerId, turfId, query } = params;

  const turfResult = await pool.query<TurfRow>('SELECT * FROM turfs WHERE id = $1 AND owner_id = $2', [
    turfId,
    ownerId,
  ]);
  const turf = turfResult.rows[0];
  if (!turf) throw new AppError(404, 'NOT_FOUND', 'Turf not found.');

  let from = query.from;
  let to = query.to;
  if (from === undefined || to === undefined) {
    const nowResult = await pool.query<{ db_now: Date }>('SELECT now() AS db_now');
    const dbNow = nowResult.rows[0]?.db_now;
    if (!dbNow) throw new Error('Database did not return now()');
    const bounds = currentMonthBoundsInZone(turf.timezone, dbNow);
    from = bounds.from;
    to = bounds.to;
  }

  const range = localDayRangeToUtc(from, to, turf.timezone);
  const conditions: string[] = [
    `r.kind = 'BOOKING'`,
    `r.turf_id = $1`,
    `r.start_at >= $2`,
    `r.start_at < $3`,
  ];
  const values: unknown[] = [turf.id, range.start, range.end];
  if (query.status !== undefined) {
    values.push(query.status);
    conditions.push(`r.status = $${values.length}::reservation_status`);
  }
  const where = conditions.join(' AND ');

  const countResult = await pool.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM reservations r WHERE ${where}`,
    values,
  );
  const total = Number(countResult.rows[0]?.total ?? 0);
  const offset = (query.page - 1) * query.limit;
  const rows = await pool.query<BookingRow>(
    `${BOOKING_SELECT}
      WHERE ${where}
      ORDER BY r.start_at DESC, r.id DESC
      LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, query.limit, offset],
  );
  const items = await mapBookingRows(pool, rows.rows, true);

  return {
    items,
    pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
  };
}
