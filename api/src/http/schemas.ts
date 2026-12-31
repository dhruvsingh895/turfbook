import { z } from 'zod';

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emailPattern = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const isoDateTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'Email must be at most 254 characters.')
  .regex(emailPattern, 'Enter a valid email address.');

export const registerBodySchema = z.strictObject({
  fullName: z
    .string()
    .trim()
    .min(2, 'Full name must be 2 to 100 characters.')
    .max(100, 'Full name must be 2 to 100 characters.'),
  email: emailSchema,
  password: z
    .string()
    .min(12, 'Password must be 12 to 128 characters.')
    .max(128, 'Password must be 12 to 128 characters.'),
});

export const loginBodySchema = z.strictObject({
  email: emailSchema,
  password: z.string().min(1, 'Password is required.').max(256, 'Password is too long.'),
});

const contactPhoneSchema = z
  .string()
  .trim()
  .min(5, 'Enter a valid contact phone number.')
  .max(30, 'Contact phone must be at most 30 characters.')
  .regex(/^[0-9+\-() ]+$/, 'Contact phone may contain only digits, spaces, +, -, and parentheses.')
  .refine((value) => {
    const digits = value.replace(/\D/g, '').length;
    return digits >= 7 && digits <= 15;
  }, 'Enter a valid contact phone number.');

export const ownerApplicationBodySchema = z.strictObject({
  businessName: z
    .string()
    .trim()
    .min(2, 'Business name must be 2 to 120 characters.')
    .max(120, 'Business name must be 2 to 120 characters.'),
  contactPhone: contactPhoneSchema,
  note: z.string().trim().max(1000, 'Note must be at most 1000 characters.').optional(),
});

export const idParamSchema = z.object({
  id: z.string().regex(uuidPattern, 'Invalid id.'),
});

export const approveApplicationBodySchema = z.strictObject({
  note: z.string().trim().max(500, 'Note must be at most 500 characters.').optional(),
});

export const rejectApplicationBodySchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(1, 'Rejection reason is required.')
    .max(500, 'Rejection reason must be at most 500 characters.'),
});

export const pageSchema = z.coerce
  .number()
  .int('page must be an integer.')
  .min(1, 'page must be at least 1.')
  .default(1);
export const limitSchema = z.coerce
  .number()
  .int('limit must be an integer.')
  .min(1, 'limit must be at least 1.')
  .max(100, 'limit must be at most 100.')
  .default(20);

export const listOwnerApplicationsQuerySchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
  page: pageSchema,
  limit: limitSchema,
});

const optionalTrimmed = (max: number) => z.string().trim().min(1, 'Must not be empty.').max(max).optional();

const isoDateTimeSchema = z
  .string()
  .trim()
  .refine(
    (value) => isoDateTimePattern.test(value) && !Number.isNaN(Date.parse(value)),
    'Must be an ISO-8601 timestamp, for example 2026-12-28T09:00:00Z.',
  );

export const auditLogsQuerySchema = z
  .object({
    actorUserId: z.string().regex(uuidPattern, 'actorUserId must be a UUID.').optional(),
    action: optionalTrimmed(100),
    entityType: optionalTrimmed(100),
    entityId: optionalTrimmed(200),
    from: isoDateTimeSchema.optional(),
    to: isoDateTimeSchema.optional(),
    page: pageSchema,
    limit: limitSchema,
  })
  .superRefine((value, ctx) => {
    if (value.from && value.to && Date.parse(value.from) > Date.parse(value.to)) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: '`to` must be on or after `from`.' });
    }
  });

export interface RegisterInput {
  fullName: string;
  email: string;
  password: string;
}
export interface LoginInput {
  email: string;
  password: string;
}
export interface OwnerApplicationInput {
  businessName: string;
  contactPhone: string;
  note?: string;
}
export interface ListOwnerApplicationsQuery {
  status?: 'PENDING' | 'APPROVED' | 'REJECTED';
  page: number;
  limit: number;
}
export interface AuditLogsQuery {
  actorUserId?: string;
  action?: string;
  entityType?: string;
  entityId?: string;
  from?: string;
  to?: string;
  page: number;
  limit: number;
}
