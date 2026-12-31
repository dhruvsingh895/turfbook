import { localDateInZone, localMinuteToInstant, weekdayOfLocalDate } from './time';

export interface OpeningWindowMinutes {
  weekday: number;
  opensAtMinute: number;
  closesAtMinute: number;
}

export interface PeakRuleMinutes {
  weekday: number;
  startsAtMinute: number;
  endsAtMinute: number;
  priceMinor: number;
}

export interface ScheduleConfig {
  timezone: string;
  slotMinutes: number;
  basePriceMinor: number;
  openingHours: OpeningWindowMinutes[];
  peakPrices: PeakRuleMinutes[];
}

export interface GeneratedSlot {
  startAt: Date;
  endAt: Date;
  localStartMinute: number;
  localEndMinute: number;
  priceMinor: number;
  isPeak: boolean;
}

/**
 * Price for one slot. A slot is peak-priced when its local START minute-of-day
 * lies in [startsAtMinute, endsAtMinute) of a matching weekday's rule. The
 * database exclusion constraint guarantees at most one matching rule.
 */
export function quoteSlot(
  schedule: Pick<ScheduleConfig, 'basePriceMinor' | 'peakPrices'>,
  weekday: number,
  localStartMinute: number,
): { priceMinor: number; isPeak: boolean } {
  const rule = schedule.peakPrices.find(
    (candidate) =>
      candidate.weekday === weekday &&
      candidate.startsAtMinute <= localStartMinute &&
      localStartMinute < candidate.endsAtMinute,
  );
  if (rule) return { priceMinor: rule.priceMinor, isPeak: true };
  return { priceMinor: schedule.basePriceMinor, isPeak: false };
}

/**
 * Canonical slot grid for one local date: for each opening window on that weekday,
 * starts advance from opensAt by slotMinutes while a full slot fits before closesAt.
 * Past slots are included; callers decide how to present or filter them.
 */
export function generateDaySlots(schedule: ScheduleConfig, localDate: string): GeneratedSlot[] {
  const weekday = weekdayOfLocalDate(localDate);
  // Resolve the local day start once per date, then derive every boundary by
  // adding elapsed milliseconds. This is exactly the same UTC arithmetic as
  // localMinuteToInstant(date, minute, zone) (minutes are elapsed from local
  // midnight, so DST days still advance by exact wall-clock duration), but it
  // avoids rebuilding a Luxon DateTime for every slot boundary.
  const dayStartMs = localMinuteToInstant(localDate, 0, schedule.timezone).getTime();
  const slotMs = schedule.slotMinutes * 60_000;
  const peakPrices = schedule.peakPrices; // already scoped to the turf

  const windows = schedule.openingHours.filter((window) => window.weekday === weekday);
  windows.sort((a, b) => a.opensAtMinute - b.opensAtMinute);
  if (windows.length === 0) return [];

  const slots: GeneratedSlot[] = [];
  for (const window of windows) {
    for (
      let localStart = window.opensAtMinute;
      localStart + schedule.slotMinutes <= window.closesAtMinute;
      localStart += schedule.slotMinutes
    ) {
      const startMs = dayStartMs + localStart * 60_000;
      const endMs = startMs + slotMs;
      // Defensive: never emit a zero/negative-length slot on unusual DST zones.
      if (endMs <= startMs) continue;
      const rule = peakPrices.find(
        (candidate) =>
          candidate.weekday === weekday &&
          candidate.startsAtMinute <= localStart &&
          localStart < candidate.endsAtMinute,
      );
      slots.push({
        startAt: new Date(startMs),
        endAt: new Date(endMs),
        localStartMinute: localStart,
        localEndMinute: localStart + schedule.slotMinutes,
        priceMinor: rule ? rule.priceMinor : schedule.basePriceMinor,
        isPeak: rule !== undefined,
      });
    }
  }
  return slots;
}

/** Returns the canonical slot whose start equals `startAt`, or undefined. */
export function findCanonicalSlot(schedule: ScheduleConfig, startAt: Date): GeneratedSlot | undefined {
  if (Number.isNaN(startAt.getTime())) return undefined;
  const localDate = localDateInZone(startAt, schedule.timezone);
  const target = startAt.getTime();
  return generateDaySlots(schedule, localDate).find((slot) => slot.startAt.getTime() === target);
}

/** True when [startAt, endAt) is exactly a canonical slot of the schedule (regardless of past/future). */
export function isCanonicalSlotRange(
  schedule: ScheduleConfig,
  startAt: Date,
  endAt: Date,
): boolean {
  const slot = findCanonicalSlot(schedule, startAt);
  return slot !== undefined && slot.endAt.getTime() === endAt.getTime();
}
