import { describe, expect, it } from 'vitest';
import { findCanonicalSlot, generateDaySlots, isCanonicalSlotRange, quoteSlot, type ScheduleConfig } from '../src/services/slots';
import {
  addDays,
  daysBetweenInclusive,
  hhmmToMinutes,
  isValidLocalDate,
  isValidTimeZone,
  localDateInZone,
  localDayRangeToUtc,
  localMinuteToInstant,
  minutesToHhmm,
  todayInZone,
  weekdayOfLocalDate,
} from '../src/services/time';

const IST = 'Asia/Kolkata';

function schedule(overrides: Partial<ScheduleConfig> = {}): ScheduleConfig {
  return {
    timezone: IST,
    slotMinutes: 60,
    basePriceMinor: 100000,
    openingHours: [
      { weekday: 1, opensAtMinute: 6 * 60, closesAtMinute: 10 * 60 },
      { weekday: 1, opensAtMinute: 18 * 60, closesAtMinute: 23 * 60 },
    ],
    peakPrices: [{ weekday: 1, startsAtMinute: 18 * 60, endsAtMinute: 22 * 60, priceMinor: 150000 }],
    ...overrides,
  };
}

describe('time helpers', () => {
  it('converts HH:mm values and minutes-from-midnight, including 24:00', () => {
    expect(hhmmToMinutes('00:00')).toBe(0);
    expect(hhmmToMinutes('06:30')).toBe(390);
    expect(hhmmToMinutes('24:00')).toBe(1440);
    expect(minutesToHhmm(390)).toBe('06:30');
    expect(minutesToHhmm(1440)).toBe('24:00');
  });

  it('validates real local calendar dates strictly', () => {
    expect(isValidLocalDate('2027-01-04')).toBe(true);
    expect(isValidLocalDate('2028-02-29')).toBe(true);
    expect(isValidLocalDate('2027-02-29')).toBe(false);
    expect(isValidLocalDate('2027-02-30')).toBe(false);
    expect(isValidLocalDate('2027-1-4')).toBe(false);
    expect(isValidLocalDate('2027-01-04T00:00:00Z')).toBe(false);
  });

  it('accepts IANA zones and rejects fixed offsets and unknown zones', () => {
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Etc/UTC')).toBe(true);
    expect(isValidTimeZone('+05:30')).toBe(false);
    expect(isValidTimeZone('UTC+5')).toBe(false);
    expect(isValidTimeZone('Mars/Phobos')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });

  it('maps weekdays with Sunday = 0 and handles calendar arithmetic', () => {
    expect(weekdayOfLocalDate('2027-01-03')).toBe(0); // Sunday
    expect(weekdayOfLocalDate('2027-01-04')).toBe(1); // Monday
    expect(weekdayOfLocalDate('2027-01-09')).toBe(6); // Saturday
    expect(addDays('2027-01-04', 6)).toBe('2027-01-10');
    expect(addDays('2027-12-31', 1)).toBe('2028-01-01');
    expect(daysBetweenInclusive('2027-01-04', '2027-01-04')).toBe(1);
    expect(daysBetweenInclusive('2027-01-04', '2027-01-10')).toBe(7);
    expect(todayInZone(IST, new Date('2027-01-04T18:29:59.000Z'))).toBe('2027-01-04');
    expect(todayInZone(IST, new Date('2027-01-04T18:30:00.000Z'))).toBe('2027-01-05');
    expect(localDateInZone(new Date('2027-01-04T18:30:00.000Z'), IST)).toBe('2027-01-05');
  });

  it('converts local minutes in the turf timezone to UTC instants', () => {
    expect(localMinuteToInstant('2027-01-04', 6 * 60, IST).toISOString()).toBe('2027-01-04T00:30:00.000Z');
    expect(localMinuteToInstant('2027-01-04', 24 * 60, IST).toISOString()).toBe('2027-01-04T18:30:00.000Z');
    const range = localDayRangeToUtc('2027-01-15', '2027-01-16', IST);
    expect(range.start.toISOString()).toBe('2027-01-14T18:30:00.000Z');
    expect(range.end.toISOString()).toBe('2027-01-16T18:30:00.000Z');
  });
});

describe('slot generation and pricing', () => {
  it('builds the grid from each window start, not from midnight', () => {
    const slots = generateDaySlots(schedule(), '2027-01-04');
    expect(slots.map((slot) => minutesToHhmm(slot.localStartMinute))).toEqual([
      '06:00',
      '07:00',
      '08:00',
      '09:00',
      '18:00',
      '19:00',
      '20:00',
      '21:00',
      '22:00',
    ]);
    expect(slots[0]!.startAt.toISOString()).toBe('2027-01-04T00:30:00.000Z');
    expect(slots[0]!.endAt.toISOString()).toBe('2027-01-04T01:30:00.000Z');
    expect(slots.at(-1)!.endAt.toISOString()).toBe('2027-01-04T17:30:00.000Z');
    expect(minutesToHhmm(slots.at(-1)!.localEndMinute)).toBe('23:00');
  });

  it('drops trailing partial slots for slot lengths that do not divide the window', () => {
    const slots = generateDaySlots(
      schedule({
        slotMinutes: 90,
        openingHours: [{ weekday: 1, opensAtMinute: 360, closesAtMinute: 600 }],
        peakPrices: [],
      }),
      '2027-01-04',
    );
    // 06:00-10:00 is 240 minutes: 06:00-07:30 and 07:30-09:00 fit; the remaining 60 minutes cannot hold a 90-minute slot.
    expect(slots.map((slot) => minutesToHhmm(slot.localStartMinute))).toEqual(['06:00', '07:30']);
    expect(slots.map((slot) => minutesToHhmm(slot.localEndMinute))).toEqual(['07:30', '09:00']);
  });

  it('returns no slots on weekdays without opening windows', () => {
    expect(generateDaySlots(schedule(), '2027-01-05')).toEqual([]); // Tuesday
  });

  it('prices a slot by its start minute inside a peak rule and replaces the base price', () => {
    const slots = generateDaySlots(schedule(), '2027-01-04');
    const evening = slots.filter((slot) => slot.localStartMinute >= 18 * 60);
    expect(evening.map((slot) => [minutesToHhmm(slot.localStartMinute), slot.isPeak, slot.priceMinor])).toEqual([
      ['18:00', true, 150000],
      ['19:00', true, 150000],
      ['20:00', true, 150000],
      ['21:00', true, 150000],
      ['22:00', false, 100000],
    ]);
    expect(quoteSlot(schedule(), 2, 18 * 60)).toEqual({ priceMinor: 100000, isPeak: false });
    expect(quoteSlot(schedule(), 1, 18 * 60 - 1).isPeak).toBe(false);
  });

  it('matches canonical slots exactly on the UTC instant', () => {
    const config = schedule();
    const sixAm = new Date('2027-01-04T00:30:00.000Z');
    expect(findCanonicalSlot(config, sixAm)?.priceMinor).toBe(100000);
    expect(findCanonicalSlot(config, new Date('2027-01-04T01:00:00.000Z'))).toBeUndefined();
    expect(findCanonicalSlot(config, new Date('2027-01-04T00:29:59.999Z'))).toBeUndefined();
    expect(isCanonicalSlotRange(config, sixAm, new Date('2027-01-04T01:30:00.000Z'))).toBe(true);
    expect(isCanonicalSlotRange(config, sixAm, new Date('2027-01-04T02:30:00.000Z'))).toBe(false);
  });

  it('keeps DST transition days contiguous with positive-length slots', () => {
    const spring = generateDaySlots(
      {
        timezone: 'America/New_York',
        slotMinutes: 60,
        basePriceMinor: 5000,
        openingHours: [{ weekday: 0, opensAtMinute: 1 * 60, closesAtMinute: 4 * 60 }],
        peakPrices: [],
      },
      '2026-03-08', // Sunday, clocks spring forward at 02:00
    );
    expect(spring.map((slot) => [slot.startAt.toISOString(), slot.endAt.toISOString()])).toEqual([
      ['2026-03-08T06:00:00.000Z', '2026-03-08T07:00:00.000Z'],
      ['2026-03-08T07:00:00.000Z', '2026-03-08T08:00:00.000Z'],
      ['2026-03-08T08:00:00.000Z', '2026-03-08T09:00:00.000Z'],
    ]);

    const fall = generateDaySlots(
      {
        timezone: 'America/New_York',
        slotMinutes: 60,
        basePriceMinor: 5000,
        openingHours: [{ weekday: 0, opensAtMinute: 0, closesAtMinute: 3 * 60 }],
        peakPrices: [],
      },
      '2026-11-01', // Sunday, clocks fall back at 02:00
    );
    expect(fall.map((slot) => [slot.startAt.toISOString(), slot.endAt.toISOString()])).toEqual([
      ['2026-11-01T04:00:00.000Z', '2026-11-01T05:00:00.000Z'],
      ['2026-11-01T05:00:00.000Z', '2026-11-01T06:00:00.000Z'],
      ['2026-11-01T06:00:00.000Z', '2026-11-01T07:00:00.000Z'],
    ]);
    for (const slot of [...spring, ...fall]) {
      expect(slot.endAt.getTime()).toBeGreaterThan(slot.startAt.getTime());
    }
  });
});
