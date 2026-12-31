import type { Queryable } from '../db/pool';
import type { TurfStatus } from '../domain/types';
import type { ScheduleConfig } from './slots';

export interface TurfRow {
  id: string;
  owner_id: string;
  name: string;
  description: string | null;
  address: string;
  city: string;
  sports: string[];
  timezone: string;
  slot_minutes: number;
  currency: 'INR';
  base_price_minor: number;
  cancellation_cutoff_hours: number;
  status: TurfStatus;
  created_at: Date;
  updated_at: Date;
}

export interface OpeningHourRow {
  turf_id: string;
  weekday: number;
  opens_at_minute: number;
  closes_at_minute: number;
}

export interface PeakPriceRow {
  id: string;
  turf_id: string;
  weekday: number;
  starts_at_minute: number;
  ends_at_minute: number;
  price_minor: number;
}

interface ScheduleRowsJson {
  hours: OpeningHourRow[];
  peaks: PeakPriceRow[];
}

/**
 * Loads opening hours and peak rules for one or more turfs in a single
 * round trip. `json_agg` keeps both ordered lists in one row; both subqueries
 * use the existing turf_id indexes and are empty-safe via COALESCE.
 */
export async function loadScheduleRowsForTurfs(
  db: Queryable,
  turfIds: string[],
): Promise<{ hours: OpeningHourRow[]; peaks: PeakPriceRow[] }> {
  if (turfIds.length === 0) return { hours: [], peaks: [] };
  const result = await db.query<ScheduleRowsJson>(
    `SELECT
       COALESCE((
         SELECT json_agg(json_build_object(
           'turf_id', h.turf_id,
           'weekday', h.weekday,
           'opens_at_minute', h.opens_at_minute,
           'closes_at_minute', h.closes_at_minute
         ) ORDER BY h.turf_id, h.weekday, h.opens_at_minute)
           FROM turf_opening_hours h
          WHERE h.turf_id = ANY($1::uuid[])
       ), '[]'::json) AS hours,
       COALESCE((
         SELECT json_agg(json_build_object(
           'id', p.id,
           'turf_id', p.turf_id,
           'weekday', p.weekday,
           'starts_at_minute', p.starts_at_minute,
           'ends_at_minute', p.ends_at_minute,
           'price_minor', p.price_minor
         ) ORDER BY p.turf_id, p.weekday, p.starts_at_minute, p.id)
           FROM turf_peak_prices p
          WHERE p.turf_id = ANY($1::uuid[])
       ), '[]'::json) AS peaks`,
    [turfIds],
  );
  const row = result.rows[0];
  return { hours: row?.hours ?? [], peaks: row?.peaks ?? [] };
}

export async function loadScheduleRows(
  db: Queryable,
  turfId: string,
): Promise<{ hours: OpeningHourRow[]; peaks: PeakPriceRow[] }> {
  return loadScheduleRowsForTurfs(db, [turfId]);
}

export function toScheduleConfig(turf: TurfRow, hours: OpeningHourRow[], peaks: PeakPriceRow[]): ScheduleConfig {
  return {
    timezone: turf.timezone,
    slotMinutes: turf.slot_minutes,
    basePriceMinor: turf.base_price_minor,
    openingHours: hours
      .filter((hour) => hour.turf_id === turf.id)
      .map((hour) => ({
        weekday: hour.weekday,
        opensAtMinute: hour.opens_at_minute,
        closesAtMinute: hour.closes_at_minute,
      })),
    peakPrices: peaks
      .filter((peak) => peak.turf_id === turf.id)
      .map((peak) => ({
        weekday: peak.weekday,
        startsAtMinute: peak.starts_at_minute,
        endsAtMinute: peak.ends_at_minute,
        priceMinor: peak.price_minor,
      })),
  };
}
