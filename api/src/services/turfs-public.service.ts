import type { Pool } from 'pg';
import type {
  AvailabilityDayDto,
  AvailabilityDto,
  PaginationDto,
  PublicTurfListItemDto,
  SlotStatus,
  TurfDto,
} from '../domain/types';
import { AppError, validationError } from '../http/errors';
import type { AvailabilityQuery, ListPublicTurfsQuery } from '../http/turf-schemas';
import { generateDaySlots } from './slots';
import {
  addDays,
  daysBetweenInclusive,
  localMinuteToInstant,
  minutesToHhmm,
  todayInZone,
  weekdayOfLocalDate,
} from './time';
import {
  toScheduleConfig,
  type OpeningHourRow,
  type PeakPriceRow,
  type TurfRow,
} from './schedule';
import { loadFullTurf } from './turfs.service';
import { toIso } from './users';

interface PublicTurfRow {
  id: string;
  name: string;
  city: string;
  sports: string[];
  timezone: string;
  slot_minutes: number;
  base_price_minor: number;
  currency: 'INR';
  cancellation_cutoff_hours: number;
}

function toPublicListItem(row: PublicTurfRow): PublicTurfListItemDto {
  return {
    id: row.id,
    name: row.name,
    city: row.city,
    sports: row.sports,
    timezone: row.timezone,
    slotMinutes: row.slot_minutes,
    basePriceMinor: row.base_price_minor,
    currency: row.currency,
    cancellationCutoffHours: row.cancellation_cutoff_hours,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export async function listPublicTurfs(
  pool: Pool,
  query: ListPublicTurfsQuery,
): Promise<{ items: PublicTurfListItemDto[]; pagination: PaginationDto }> {
  const conditions: string[] = [`status = 'ACTIVE'`];
  const params: unknown[] = [];

  if (query.city !== undefined) {
    params.push(query.city);
    conditions.push(`lower(city) = lower($${params.length})`);
  }
  if (query.sport !== undefined) {
    params.push(query.sport);
    conditions.push(`sports @> ARRAY[$${params.length}]::text[]`);
  }
  if (query.q !== undefined) {
    params.push(`%${escapeLike(query.q)}%`);
    conditions.push(`(name ILIKE $${params.length} ESCAPE '\\' OR city ILIKE $${params.length} ESCAPE '\\')`);
  }
  const where = conditions.join(' AND ');

  const offset = (query.page - 1) * query.limit;
  // Window count avoids the separate count query on every non-empty page.
  // When the page is past the end (no rows), one fallback count still returns
  // the accurate total for pagination.
  const listResult = await pool.query<PublicTurfRow & { total_count: string }>(
    `SELECT id, name, city, sports, timezone, slot_minutes, base_price_minor, currency, cancellation_cutoff_hours,
            count(*) OVER()::text AS total_count
       FROM turfs
      WHERE ${where}
      ORDER BY name, id
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, query.limit, offset],
  );
  let total: number;
  if (listResult.rows.length > 0) {
    total = Number(listResult.rows[0]?.total_count ?? 0);
  } else {
    const countResult = await pool.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM turfs WHERE ${where}`,
      params,
    );
    total = Number(countResult.rows[0]?.total ?? 0);
  }

  return {
    items: listResult.rows.map(toPublicListItem),
    pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
  };
}

export async function getPublicTurf(pool: Pool, turfId: string): Promise<TurfDto> {
  const result = await pool.query<TurfRow>(
    `SELECT * FROM turfs WHERE id = $1 AND status = 'ACTIVE'`,
    [turfId],
  );
  const turf = result.rows[0];
  if (!turf) throw new AppError(404, 'NOT_FOUND', 'Turf not found.');
  return loadFullTurf(pool, turf);
}

interface ActiveClaimJsonRow {
  kind: 'BOOKING' | 'OWNER_BLOCK';
  status: 'HELD' | 'CONFIRMED' | 'BLOCKED';
  start_at: string;
  end_at: string;
}

interface ActiveClaimRow {
  kind: 'BOOKING' | 'OWNER_BLOCK';
  status: 'HELD' | 'CONFIRMED' | 'BLOCKED';
  start_at: Date;
  end_at: Date;
}

interface AvailabilityContextRow {
  hours: OpeningHourRow[];
  peaks: PeakPriceRow[];
  claims: ActiveClaimJsonRow[];
}

export async function getAvailability(
  pool: Pool,
  turfId: string,
  query: AvailabilityQuery,
): Promise<AvailabilityDto> {
  const turfResult = await pool.query<TurfRow & { db_now: Date }>(
    `SELECT t.*, now() AS db_now FROM turfs t WHERE t.id = $1 AND t.status = 'ACTIVE'`,
    [turfId],
  );
  const turf = turfResult.rows[0];
  if (!turf) throw new AppError(404, 'NOT_FOUND', 'Turf not found.');
  const now = turf.db_now;
  if (!now) throw new Error('Database did not return now()');

  const today = todayInZone(turf.timezone, now);
  const from = query.from ?? today;
  const to = query.to ?? addDays(from, 6);
  if (to < today) {
    throw validationError('to', 'Range cannot be entirely in the past.');
  }

  const rangeStart = localMinuteToInstant(from, 0, turf.timezone);
  const rangeEnd = localMinuteToInstant(addDays(to, 1), 0, turf.timezone);
  // Opening hours, peak prices, and overlapping active claims all belong to
  // one turf read snapshot. Fetching them in a single SQL statement saves two
  // pool acquisitions/round trips per availability request while keeping the
  // JS timezone arithmetic authoritative for the requested local date range.
  const contextResult = await pool.query<AvailabilityContextRow>(
    `SELECT
       COALESCE((
         SELECT json_agg(json_build_object(
           'turf_id', h.turf_id,
           'weekday', h.weekday,
           'opens_at_minute', h.opens_at_minute,
           'closes_at_minute', h.closes_at_minute
         ) ORDER BY h.weekday, h.opens_at_minute)
           FROM turf_opening_hours h
          WHERE h.turf_id = $1
       ), '[]'::json) AS hours,
       COALESCE((
         SELECT json_agg(json_build_object(
           'id', p.id,
           'turf_id', p.turf_id,
           'weekday', p.weekday,
           'starts_at_minute', p.starts_at_minute,
           'ends_at_minute', p.ends_at_minute,
           'price_minor', p.price_minor
         ) ORDER BY p.weekday, p.starts_at_minute, p.id)
           FROM turf_peak_prices p
          WHERE p.turf_id = $1
       ), '[]'::json) AS peaks,
       COALESCE((
         SELECT json_agg(json_build_object(
           'kind', r.kind,
           'status', r.status,
           'start_at', r.start_at,
           'end_at', r.end_at
         ) ORDER BY r.start_at)
           FROM active_reservations r
          WHERE r.turf_id = $1 AND r.start_at < $2 AND r.end_at > $3
       ), '[]'::json) AS claims`,
    [turf.id, rangeEnd, rangeStart],
  );
  const context = contextResult.rows[0];
  if (!context) throw new Error('Availability context query returned no row');
  const schedule = toScheduleConfig(turf, context.hours, context.peaks);
  const claims: ActiveClaimRow[] = context.claims.map((claim) => ({
    kind: claim.kind,
    status: claim.status,
    start_at: new Date(claim.start_at),
    end_at: new Date(claim.end_at),
  }));

  const days: AvailabilityDayDto[] = [];
  const totalDays = daysBetweenInclusive(from, to);
  // Claims and generated slots are both chronological, and active reservations
  // cannot overlap (enforced by reservations_no_overlap), so one pointer sweep
  // matches every slot in O(slots + claims) instead of scanning all claims.
  let claimIndex = 0;
  const nowMs = now.getTime();
  for (let offset = 0; offset < totalDays; offset += 1) {
    const date = addDays(from, offset);
    const weekday = weekdayOfLocalDate(date);
    const slots = generateDaySlots(schedule, date).map((slot) => {
      const startMs = slot.startAt.getTime();
      const endMs = slot.endAt.getTime();
      let status: SlotStatus;
      if (startMs <= nowMs) {
        status = 'PAST';
      } else {
        while (claimIndex < claims.length && claims[claimIndex]!.end_at.getTime() <= startMs) {
          claimIndex += 1;
        }
        const claim = claims[claimIndex];
        if (!claim || claim.start_at.getTime() >= endMs) status = 'AVAILABLE';
        else if (claim.kind === 'OWNER_BLOCK') status = 'BLOCKED';
        else if (claim.status === 'CONFIRMED') status = 'BOOKED';
        else status = 'HELD';
      }
      return {
        startAt: toIso(slot.startAt),
        endAt: toIso(slot.endAt),
        localStart: minutesToHhmm(slot.localStartMinute),
        localEnd: minutesToHhmm(slot.localEndMinute),
        priceMinor: slot.priceMinor,
        isPeak: slot.isPeak,
        status,
        canJoinWaitlist: status === 'HELD' || status === 'BOOKED',
      };
    });
    days.push({ date, weekday, slots });
  }

  return { turfId: turf.id, timezone: turf.timezone, from, to, days };
}
