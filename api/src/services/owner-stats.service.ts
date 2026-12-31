import type { Pool } from 'pg';
import { AppError } from '../http/errors';
import type { OwnerStatsQuery } from '../http/payment-schemas';
import { loadScheduleRows, toScheduleConfig, type TurfRow } from './schedule';
import { generateDaySlots } from './slots';
import { addDays, currentMonthBoundsInZone, daysBetweenInclusive, localDayRangeToUtc } from './time';

export interface OwnerStatsDto {
  turfId: string;
  from: string;
  to: string;
  timezone: string;
  currency: 'INR';
  grossCollectedMinor: number;
  refundedMinor: number;
  refundPendingMinor: number;
  refundFailedMinor: number;
  netEarningsMinor: number;
  bookedSlots: number;
  scheduledSlots: number;
  occupancyPercent: number;
}

interface PaymentTotalsRow {
  gross: string;
  refunded: string;
  pending: string;
  failed: string;
}

/**
 * Owner dashboard metrics for one owned turf over an inclusive local-date
 * range in the turf's timezone (default: current local month). Past ranges use
 * the current schedule for scheduledSlots (documented limitation). This is a
 * test-mode ledger: gateway fees, taxes, and payouts are not modelled.
 */
export async function getOwnerTurfStats(
  pool: Pool,
  params: { ownerId: string; turfId: string; query: OwnerStatsQuery },
): Promise<OwnerStatsDto> {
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

  const totalsResult = await pool.query<PaymentTotalsRow>(
    `SELECT
       COALESCE(SUM(p.amount_minor), 0)::text AS gross,
       COALESCE(SUM(rs.refunded), 0)::text AS refunded,
       COALESCE(SUM(rs.pending), 0)::text AS pending,
       COALESCE(SUM(rs.failed), 0)::text AS failed
     FROM payments p
     JOIN reservations r ON r.id = p.reservation_id
     LEFT JOIN LATERAL (
       SELECT
         COALESCE(SUM(CASE WHEN rf.status = 'SUCCEEDED' THEN rf.amount_minor ELSE 0 END), 0)::bigint AS refunded,
         COALESCE(SUM(CASE WHEN rf.status IN ('PENDING', 'PROCESSING') THEN rf.amount_minor ELSE 0 END), 0)::bigint AS pending,
         COALESCE(SUM(CASE WHEN rf.status = 'FAILED' THEN rf.amount_minor ELSE 0 END), 0)::bigint AS failed
       FROM refunds rf
       WHERE rf.payment_id = p.id
     ) rs ON TRUE
     WHERE p.status = 'PAID'
       AND r.kind = 'BOOKING'
       AND r.turf_id = $1
       AND r.start_at >= $2
       AND r.start_at < $3`,
    [turf.id, range.start, range.end],
  );
  const totals = totalsResult.rows[0];
  const grossCollectedMinor = Number(totals?.gross ?? 0);
  const refundedMinor = Number(totals?.refunded ?? 0);
  const refundPendingMinor = Number(totals?.pending ?? 0);
  const refundFailedMinor = Number(totals?.failed ?? 0);

  const bookedResult = await pool.query<{ booked: number }>(
    `SELECT count(*)::int AS booked
       FROM reservations
      WHERE turf_id = $1
        AND kind = 'BOOKING'
        AND status = 'CONFIRMED'
        AND start_at >= $2
        AND start_at < $3`,
    [turf.id, range.start, range.end],
  );
  const bookedSlots = bookedResult.rows[0]?.booked ?? 0;

  const { hours, peaks } = await loadScheduleRows(pool, turf.id);
  const schedule = toScheduleConfig(turf, hours, peaks);
  const dayCount = daysBetweenInclusive(from, to);
  let scheduledSlots = 0;
  for (let offset = 0; offset < dayCount; offset += 1) {
    scheduledSlots += generateDaySlots(schedule, addDays(from, offset)).length;
  }

  const rawOccupancy = scheduledSlots === 0 ? 0 : (bookedSlots / scheduledSlots) * 100;
  const occupancyPercent = Math.round(rawOccupancy * 10) / 10;

  return {
    turfId: turf.id,
    from,
    to,
    timezone: turf.timezone,
    currency: turf.currency,
    grossCollectedMinor,
    refundedMinor,
    refundPendingMinor,
    refundFailedMinor,
    netEarningsMinor: grossCollectedMinor - refundedMinor,
    bookedSlots,
    scheduledSlots,
    occupancyPercent,
  };
}
