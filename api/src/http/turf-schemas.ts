import { z } from 'zod';
import {
  HHMM_OR_2400_PATTERN,
  HHMM_PATTERN,
  daysBetweenInclusive,
  hhmmToMinutes,
  isValidLocalDate,
  isValidTimeZone,
} from '../services/time';
import { limitSchema, pageSchema } from './schemas';

export const ALLOWED_SPORTS = [
  'football',
  'cricket',
  'badminton',
  'tennis',
  'basketball',
  'volleyball',
  'pickleball',
  'futsal',
] as const;

/** Upper bound per slot: 10,000,000 paise = INR 1,00,000. Keeps sums well inside a 32-bit integer. */
export const MAX_PRICE_MINOR = 10_000_000;
/** Longest owner-block and date-filter range, inclusive. */
export const MAX_RANGE_DAYS = 366;
/** Longest public availability range, inclusive. */
export const MAX_AVAILABILITY_DAYS = 14;

const sportSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine((value) => (ALLOWED_SPORTS as readonly string[]).includes(value), 'Unsupported sport.');

const sportsSchema = z
  .array(sportSchema)
  .min(1, 'Choose at least one sport.')
  .max(ALLOWED_SPORTS.length, 'Too many sports.')
  .transform((values) => [...new Set(values)]);

const nameSchema = z
  .string()
  .trim()
  .min(2, 'Name must be 2 to 120 characters.')
  .max(120, 'Name must be 2 to 120 characters.');

const addressSchema = z
  .string()
  .trim()
  .min(1, 'Address is required.')
  .max(300, 'Address must be at most 300 characters.');

const citySchema = z.string().trim().min(1, 'City is required.').max(100, 'City must be at most 100 characters.');

// undefined = leave unchanged (PATCH); null or blank = clear.
const descriptionSchema = z
  .string()
  .trim()
  .max(1000, 'Description must be at most 1000 characters.')
  .nullable()
  .transform((value) => (value === null || value.length === 0 ? null : value));

const timezoneSchema = z
  .string()
  .trim()
  .min(1, 'Timezone is required.')
  .max(64, 'Timezone must be at most 64 characters.')
  .refine(isValidTimeZone, 'Enter a valid IANA timezone, for example Asia/Kolkata.');

const slotMinutesSchema = z
  .number()
  .int('slotMinutes must be an integer.')
  .min(15, 'slotMinutes must be between 15 and 240.')
  .max(240, 'slotMinutes must be between 15 and 240.')
  .refine((value) => value % 15 === 0, 'slotMinutes must be a multiple of 15.');

const priceMinorSchema = z
  .number()
  .int('Price must be an integer number of paise.')
  .min(1, 'Price must be positive.')
  .max(MAX_PRICE_MINOR, 'Price is too large.');

const cancellationCutoffHoursSchema = z
  .number()
  .int('cancellationCutoffHours must be an integer.')
  .min(0, 'cancellationCutoffHours must be between 0 and 168.')
  .max(168, 'cancellationCutoffHours must be between 0 and 168.');

const timeOfDaySchema = z.string().regex(HHMM_PATTERN, 'Use HH:mm between 00:00 and 23:59.');
const timeOfDayOr2400Schema = z.string().regex(HHMM_OR_2400_PATTERN, 'Use HH:mm between 00:00 and 24:00.');

export const localDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date in YYYY-MM-DD format.')
  .refine(isValidLocalDate, 'Not a real calendar date.');

interface IntervalEntry {
  index: number;
  weekday: number;
  start: number;
  end: number;
}

function addOverlapIssues(
  ctx: z.RefinementCtx,
  entries: IntervalEntry[],
  pathField: 'opensAt' | 'startsAt',
  message: string,
): void {
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i]!;
      const b = entries[j]!;
      if (a.weekday === b.weekday && a.start < b.end && b.start < a.end) {
        ctx.addIssue({ code: 'custom', path: [b.index, pathField], message });
      }
    }
  }
}

const openingWindowSchema = z
  .strictObject({
    weekday: z.number().int('weekday must be an integer.').min(0, 'weekday must be 0 (Sunday) to 6 (Saturday).').max(6, 'weekday must be 0 (Sunday) to 6 (Saturday).'),
    opensAt: timeOfDaySchema,
    closesAt: timeOfDayOr2400Schema,
  })
  .superRefine((window, ctx) => {
    if (hhmmToMinutes(window.closesAt) <= hhmmToMinutes(window.opensAt)) {
      ctx.addIssue({
        code: 'custom',
        path: ['closesAt'],
        message: 'closesAt must be after opensAt (overnight windows are not supported).',
      });
    }
  });

export const openingHoursListSchema = z
  .array(openingWindowSchema)
  .min(1, 'Add at least one opening window.')
  .max(42, 'Too many opening windows.')
  .superRefine((windows, ctx) => {
    const entries = windows
      .map((window, index) => ({
        index,
        weekday: window.weekday,
        start: hhmmToMinutes(window.opensAt),
        end: hhmmToMinutes(window.closesAt),
      }))
      .filter((entry) => entry.end > entry.start);
    addOverlapIssues(ctx, entries, 'opensAt', 'Opening windows on the same weekday must not overlap.');
  });

const peakPriceSchema = z
  .strictObject({
    weekday: z.number().int('weekday must be an integer.').min(0, 'weekday must be 0 (Sunday) to 6 (Saturday).').max(6, 'weekday must be 0 (Sunday) to 6 (Saturday).'),
    startsAt: timeOfDaySchema,
    endsAt: timeOfDayOr2400Schema,
    priceMinor: priceMinorSchema,
  })
  .superRefine((rule, ctx) => {
    if (hhmmToMinutes(rule.endsAt) <= hhmmToMinutes(rule.startsAt)) {
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'endsAt must be after startsAt.' });
    }
  });

export const peakPricesListSchema = z
  .array(peakPriceSchema)
  .max(56, 'Too many peak rules.')
  .superRefine((rules, ctx) => {
    const entries = rules
      .map((rule, index) => ({
        index,
        weekday: rule.weekday,
        start: hhmmToMinutes(rule.startsAt),
        end: hhmmToMinutes(rule.endsAt),
      }))
      .filter((entry) => entry.end > entry.start);
    addOverlapIssues(ctx, entries, 'startsAt', 'Peak windows on the same weekday must not overlap.');
  });

export const createTurfBodySchema = z.strictObject({
  name: nameSchema,
  description: descriptionSchema.optional(),
  address: addressSchema,
  city: citySchema,
  sports: sportsSchema,
  timezone: timezoneSchema.default('Asia/Kolkata'),
  slotMinutes: slotMinutesSchema.default(60),
  basePriceMinor: priceMinorSchema,
  cancellationCutoffHours: cancellationCutoffHoursSchema.default(24),
  openingHours: openingHoursListSchema,
  peakPrices: peakPricesListSchema.optional().default([]),
});

export const patchTurfBodySchema = z
  .strictObject({
    name: nameSchema.optional(),
    description: descriptionSchema.optional(),
    address: addressSchema.optional(),
    city: citySchema.optional(),
    sports: sportsSchema.optional(),
    timezone: timezoneSchema.optional(),
    slotMinutes: slotMinutesSchema.optional(),
    basePriceMinor: priceMinorSchema.optional(),
    cancellationCutoffHours: cancellationCutoffHoursSchema.optional(),
    status: z.enum(['DRAFT', 'ACTIVE', 'INACTIVE']).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Provide at least one field to update.' });

export const replaceOpeningHoursBodySchema = z.strictObject({
  windows: openingHoursListSchema,
});

export const replacePeakPricesBodySchema = z.strictObject({
  rules: peakPricesListSchema,
});

export const createBlockBodySchema = z
  .strictObject({
    startDate: localDateSchema,
    endDate: localDateSchema,
    note: z
      .string()
      .trim()
      .max(500, 'Note must be at most 500 characters.')
      .nullable()
      .optional()
      .transform((value) => (value === undefined ? undefined : value === null || value.length === 0 ? null : value)),
  })
  .superRefine((value, ctx) => {
    if (value.endDate < value.startDate) {
      ctx.addIssue({ code: 'custom', path: ['endDate'], message: 'endDate must be on or after startDate.' });
      return;
    }
    if (daysBetweenInclusive(value.startDate, value.endDate) > MAX_RANGE_DAYS) {
      ctx.addIssue({ code: 'custom', path: ['endDate'], message: `A block can cover at most ${MAX_RANGE_DAYS} days.` });
    }
  });

/** Treats an empty query-string value (`?from=`) as absent. */
function optionalQueryString(schema: z.ZodType<string>) {
  return z.preprocess((value) => (value === '' ? undefined : value), schema.optional());
}

function addDateRangeIssues(
  value: { from?: string; to?: string },
  ctx: z.RefinementCtx,
  options: { maxDays: number; maxMessage: string },
): void {
  if ((value.from === undefined) !== (value.to === undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: [value.from === undefined ? 'from' : 'to'],
      message: 'Provide both from and to, or neither.',
    });
    return;
  }
  if (value.from !== undefined && value.to !== undefined) {
    if (value.to < value.from) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: '`to` must be on or after `from`.' });
    } else if (daysBetweenInclusive(value.from, value.to) > options.maxDays) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: options.maxMessage });
    }
  }
}

export const availabilityQuerySchema = z
  .object({
    from: optionalQueryString(localDateSchema),
    to: optionalQueryString(localDateSchema),
  })
  .superRefine((value, ctx) => {
    addDateRangeIssues(value, ctx, {
      maxDays: MAX_AVAILABILITY_DAYS,
      maxMessage: `Availability range cannot exceed ${MAX_AVAILABILITY_DAYS} days.`,
    });
  });

// Either bound may be supplied alone for blocks; when both are present the range is capped.
export const listBlocksQuerySchema = z
  .object({
    from: optionalQueryString(localDateSchema),
    to: optionalQueryString(localDateSchema),
  })
  .superRefine((value, ctx) => {
    if (value.from === undefined || value.to === undefined) return;
    if (value.to < value.from) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: '`to` must be on or after `from`.' });
    } else if (daysBetweenInclusive(value.from, value.to) > MAX_RANGE_DAYS) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: `Range cannot exceed ${MAX_RANGE_DAYS} days.` });
    }
  });

export const listPublicTurfsQuerySchema = z.object({
  city: optionalQueryString(z.string().trim().min(1).max(100, 'city must be at most 100 characters.')),
  sport: optionalQueryString(sportSchema),
  q: optionalQueryString(z.string().trim().min(1, 'q must not be empty.').max(100, 'q must be at most 100 characters.')),
  page: pageSchema,
  limit: limitSchema,
});

export type OpeningWindowInput = z.output<typeof openingWindowSchema>;
export type PeakPriceInput = z.output<typeof peakPriceSchema>;
export type CreateTurfInput = z.output<typeof createTurfBodySchema>;
export type PatchTurfInput = z.output<typeof patchTurfBodySchema>;
export type CreateBlockInput = z.output<typeof createBlockBodySchema>;
export type ListPublicTurfsQuery = z.output<typeof listPublicTurfsQuerySchema>;
export type AvailabilityQuery = z.output<typeof availabilityQuerySchema>;
export type ListBlocksQuery = z.output<typeof listBlocksQuerySchema>;
