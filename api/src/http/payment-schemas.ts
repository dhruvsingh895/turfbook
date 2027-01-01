import { z } from 'zod';
import { createBookingBodySchema, type CreateBookingInput } from './booking-schemas';
import { limitSchema, pageSchema } from './schemas';
import { MAX_RANGE_DAYS } from './turf-schemas';
import { daysBetweenInclusive, isValidLocalDate } from '../services/time';

const localDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a YYYY-MM-DD local date.')
  .refine(isValidLocalDate, 'Enter a valid calendar date.');

function optionalQueryDate() {
  return z.preprocess((value) => (value === '' ? undefined : value), localDateSchema.optional());
}

export const waitlistJoinBodySchema = createBookingBodySchema;
export type WaitlistJoinInput = CreateBookingInput;

export const listWaitlistQuerySchema = z.object({
  page: pageSchema,
  limit: limitSchema,
});

export const ownerCancelBodySchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(1, 'A cancellation reason is required.')
    .max(500, 'Cancellation reason must be at most 500 characters.'),
});
export type OwnerCancelInput = z.output<typeof ownerCancelBodySchema>;

export const ownerBookingsQuerySchema = z
  .object({
    from: optionalQueryDate(),
    to: optionalQueryDate(),
    status: z.enum(['HELD', 'CONFIRMED', 'CANCELLED', 'EXPIRED']).optional(),
    page: pageSchema,
    limit: limitSchema,
  })
  .superRefine((value, ctx) => {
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
      } else if (daysBetweenInclusive(value.from, value.to) > MAX_RANGE_DAYS) {
        ctx.addIssue({ code: 'custom', path: ['to'], message: `Range cannot exceed ${MAX_RANGE_DAYS} days.` });
      }
    }
  });
export type ListOwnerBookingsQuery = z.output<typeof ownerBookingsQuerySchema>;

export const ownerStatsQuerySchema = z
  .object({
    from: optionalQueryDate(),
    to: optionalQueryDate(),
  })
  .superRefine((value, ctx) => {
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
      } else if (daysBetweenInclusive(value.from, value.to) > MAX_RANGE_DAYS) {
        ctx.addIssue({ code: 'custom', path: ['to'], message: `Range cannot exceed ${MAX_RANGE_DAYS} days.` });
      }
    }
  });
export type OwnerStatsQuery = z.output<typeof ownerStatsQuerySchema>;

export const verifyRazorpayPaymentBodySchema = z.strictObject({
  razorpayOrderId: z.string().trim().min(1, 'razorpayOrderId is required.').max(200, 'razorpayOrderId is too long.'),
  razorpayPaymentId: z.string().trim().min(1, 'razorpayPaymentId is required.').max(200, 'razorpayPaymentId is too long.'),
  razorpaySignature: z.string().trim().min(1, 'razorpaySignature is required.').max(512, 'razorpaySignature is too long.'),
});
export type VerifyRazorpayPaymentInput = z.output<typeof verifyRazorpayPaymentBodySchema>;

export const demoConfirmBodySchema = z.strictObject({
  orderId: z.string().trim().min(1, 'orderId is required.').max(200, 'orderId is too long.'),
});
export type DemoConfirmInput = z.output<typeof demoConfirmBodySchema>;

export const reconciliationIssuesQuerySchema = z.object({
  status: z.enum(['OPEN', 'RESOLVED', 'IGNORED']).optional(),
  page: pageSchema,
  limit: limitSchema,
});
export type ReconciliationIssuesQuery = z.output<typeof reconciliationIssuesQuerySchema>;

export const resolveReconciliationIssueBodySchema = z.strictObject({
  status: z.enum(['RESOLVED', 'IGNORED']),
  note: z.string().trim().min(1, 'Note must not be empty.').max(1000, 'Note must be at most 1000 characters.').optional(),
});
export type ResolveReconciliationIssueInput = z.output<typeof resolveReconciliationIssueBodySchema>;
