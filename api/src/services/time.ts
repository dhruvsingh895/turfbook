import { DateTime, IANAZone } from 'luxon';

export const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
export const HHMM_OR_2400_PATTERN = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
export const LOCAL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * True for IANA zone names such as "Asia/Kolkata" or "UTC". Fixed-offset strings
 * ("+05:30") are rejected because a turf stores a named zone whose DST rules apply.
 */
export function isValidTimeZone(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  if (/^[+-]/.test(value)) return false;
  if (!IANAZone.isValidZone(value)) return false;
  return value === 'UTC' || value === 'GMT' || value.includes('/');
}

/** "06:30" -> 390, "24:00" -> 1440. Caller must validate the format first. */
export function hhmmToMinutes(value: string): number {
  const [hours, minutes] = value.split(':');
  return Number(hours) * 60 + Number(minutes);
}

/** 390 -> "06:30", 1440 -> "24:00". */
export function minutesToHhmm(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

function utcMidnightForParts(year: number, month: number, day: number): number {
  const date = new Date(0);
  // setUTCFullYear avoids Date.UTC's 0-99 => 1900-1999 legacy mapping.
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime();
}

/** Returns UTC midnight for a valid YYYY-MM-DD local date, or null when invalid. */
function parseLocalDateUtcMs(value: string): number | null {
  if (!LOCAL_DATE_PATTERN.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const ms = utcMidnightForParts(year, month, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function requireLocalDateUtcMs(value: string): number {
  const ms = parseLocalDateUtcMs(value);
  if (ms === null) throw new Error(`Invalid local date ${value}`);
  return ms;
}

/** Strict YYYY-MM-DD that must be a real calendar date (2027-02-30 is rejected). */
export function isValidLocalDate(value: string): boolean {
  return parseLocalDateUtcMs(value) !== null;
}

export function todayInZone(zone: string, now: Date = new Date()): string {
  const iso = DateTime.fromJSDate(now, { zone }).toISODate();
  if (!iso) throw new Error(`Could not determine today in zone ${zone}`);
  return iso;
}

const DAY_MS = 86_400_000;

/** Calendar-day arithmetic on a local date (no timezone needed). */
export function addDays(localDate: string, days: number): string {
  const ms = requireLocalDateUtcMs(localDate) + days * DAY_MS;
  const iso = new Date(ms).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error(`Invalid local date ${localDate}`);
  return iso;
}

/** Inclusive day count between two local dates: same day = 1. NaN if either date is invalid. */
export function daysBetweenInclusive(from: string, to: string): number {
  const fromMs = parseLocalDateUtcMs(from);
  const toMs = parseLocalDateUtcMs(to);
  if (fromMs === null || toMs === null) return Number.NaN;
  return Math.round((toMs - fromMs) / DAY_MS) + 1;
}

/** 0 = Sunday ... 6 = Saturday (same as JavaScript getDay and PostgreSQL EXTRACT(DOW)). */
export function weekdayOfLocalDate(localDate: string): number {
  return new Date(requireLocalDateUtcMs(localDate)).getUTCDay();
}

/** The local calendar date (in the turf's zone) on which an instant falls. */
export function localDateInZone(instant: Date, zone: string): string {
  const iso = DateTime.fromJSDate(instant, { zone }).toISODate();
  if (!iso) throw new Error(`Invalid instant or zone ${zone}`);
  return iso;
}

/**
 * UTC instant for a minute-of-day on a local calendar date in the zone.
 * Minutes are measured from the start of that local day (1440 = next local midnight),
 * so on DST transition days boundaries still advance by exact elapsed minutes and
 * every generated slot has a positive length.
 */
export function localMinuteToInstant(localDate: string, minuteOfDay: number, zone: string): Date {
  const dayStart = DateTime.fromISO(localDate, { zone }).startOf('day');
  if (!dayStart.isValid) throw new Error(`Invalid local date ${localDate} for zone ${zone}`);
  return dayStart.plus({ minutes: minuteOfDay }).toUTC().toJSDate();
}

/** [00:00 on `from`, 00:00 on the day after `to`) as UTC instants. */
export function localDayRangeToUtc(from: string, to: string, zone: string): { start: Date; end: Date } {
  return {
    start: localMinuteToInstant(from, 0, zone),
    end: localMinuteToInstant(addDays(to, 1), 0, zone),
  };
}

/** Inclusive first and last local dates of the month containing `date` (YYYY-MM-DD). */
export function monthBoundsForDate(localDate: string): { startOfMonth: string; endOfMonth: string } {
  const parsed = DateTime.fromISO(localDate, { zone: 'utc' });
  if (!parsed.isValid) throw new Error(`Invalid local date ${localDate}`);
  const startOfMonth = parsed.startOf('month').toISODate();
  const endOfMonth = parsed.endOf('month').toISODate();
  if (!startOfMonth || !endOfMonth) throw new Error(`Invalid local date ${localDate}`);
  return { startOfMonth, endOfMonth };
}

/** Inclusive first and last local dates of the current month in `zone`. */
export function currentMonthBoundsInZone(zone: string, now: Date = new Date()): { from: string; to: string } {
  const today = todayInZone(zone, now);
  const { startOfMonth, endOfMonth } = monthBoundsForDate(today);
  return { from: startOfMonth, to: endOfMonth };
}
