import { z } from 'zod';
import { limitSchema, pageSchema, uuidPattern } from './schemas';

const utcTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?Z$/;

export const createBookingBodySchema = z.strictObject({
  turfId: z
    .string()
    .regex(uuidPattern, 'Invalid turfId.')
    .transform((value) => value.toLowerCase()),
  startAt: z
    .string()
    .trim()
    .regex(utcTimestampPattern, 'startAt must be an ISO-8601 UTC timestamp ending in Z.')
    .refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid startAt.')
    .transform((value) => new Date(value).toISOString()),
});

export const listBookingsQuerySchema = z.object({
  scope: z.enum(['all', 'upcoming', 'past']).default('all'),
  status: z.enum(['HELD', 'CONFIRMED', 'CANCELLED', 'EXPIRED']).optional(),
  page: pageSchema,
  limit: limitSchema,
});

export type CreateBookingInput = z.output<typeof createBookingBodySchema>;
export type ListBookingsQuery = z.output<typeof listBookingsQuerySchema>;
