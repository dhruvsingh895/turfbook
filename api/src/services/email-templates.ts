import { DateTime } from 'luxon';
import { config } from '../config';

export class EmailTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmailTemplateError';
  }
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export interface RenderEmailOptions {
  appOrigin?: string;
}

const REFUND_REASON_LABELS: Record<string, string> = {
  PLAYER_CANCELLED: 'Player cancellation',
  OWNER_CANCELLED: 'Owner cancellation',
  LATE_PAYMENT: 'Late payment',
  DUPLICATE_PAYMENT: 'Duplicate payment',
  ADMIN_ACTION: 'Admin action',
};

const CANCELLATION_REASON_LABELS: Record<string, string> = {
  PLAYER_CANCELLED: 'Cancelled by the player',
  PLAYER_CANCELLED_NO_REFUND: 'Cancelled by the player outside the refund cutoff',
  OWNER_CANCELLED: 'Cancelled by the turf owner',
  WAITLIST_DECLINED: 'Waitlist offer declined',
};

function requireString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new EmailTemplateError(`Email payload field "${key}" must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new EmailTemplateError(`Email payload field "${key}" must be a string or null.`);
  }
  return value.trim().length > 0 ? value.trim() : null;
}

function requireNumber(payload: Record<string, unknown>, key: string): number {
  const value = payload[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new EmailTemplateError(`Email payload field "${key}" must be a number.`);
  }
  return value;
}

function requireBoolean(payload: Record<string, unknown>, key: string): boolean {
  const value = payload[key];
  if (typeof value !== 'boolean') {
    throw new EmailTemplateError(`Email payload field "${key}" must be a boolean.`);
  }
  return value;
}

function requireObject(payload: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = payload[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new EmailTemplateError(`Email payload field "${key}" must be an object or null.`);
  }
  return value as Record<string, unknown>;
}

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function formatMoney(amountMinor: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amountMinor / 100);
  } catch {
    return `${(amountMinor / 100).toFixed(2)} ${currency}`;
  }
}

function safeDateTime(value: string, timezone: string): DateTime | null {
  const parsed = DateTime.fromISO(value, { zone: 'utc' });
  if (!parsed.isValid) return null;
  const local = parsed.setZone(timezone);
  return local.isValid ? local : null;
}

function formatSlot(startAt: string, endAt: string, timezone: string): string {
  const start = safeDateTime(startAt, timezone);
  const end = safeDateTime(endAt, timezone);
  if (!start || !end) return `${startAt} – ${endAt} (${timezone})`;
  const startLabel = start.toFormat('ccc, d LLL yyyy, h:mm a');
  const endLabel = start.hasSame(end, 'day') ? end.toFormat('h:mm a') : end.toFormat('ccc, d LLL yyyy, h:mm a');
  return `${startLabel} – ${endLabel} (${timezone})`;
}

function formatInstant(value: string, timezone: string): string {
  const local = safeDateTime(value, timezone);
  if (!local) return value;
  return local.toFormat('ccc, d LLL yyyy, h:mm a') + ` (${timezone})`;
}

function formatShortSlot(startAt: string, timezone: string): string {
  const local = safeDateTime(startAt, timezone);
  if (!local) return startAt;
  return local.toFormat('ccc, d LLL yyyy, h:mm a');
}

function reasonLabel(reason: string, labels: Record<string, string>): string {
  const known = labels[reason];
  if (known) return known;
  const words = reason.replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function linkify(escaped: string): string {
  return escaped.replace(
    /(https?:\/\/[^\s<]+)/g,
    '<a href="$1" style="color:#0b5d45;text-decoration:underline;">$1</a>',
  );
}

function buildHtml(title: string, paragraphs: string[]): string {
  const body = paragraphs
    .map(
      (paragraph) =>
        `<p style="margin:0 0 14px;line-height:1.55;color:#1b2a24;">${linkify(
          escapeHtml(paragraph).replace(/\r?\n/g, '<br />'),
        )}</p>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(title)}</title>
  </head>
  <body style="margin:0;padding:24px;background:#f2f6f3;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #d8e4dc;border-radius:12px;padding:28px;">
      <p style="margin:0 0 18px;font-size:13px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#0b6b49;">TurfBook</p>
      <h1 style="margin:0 0 18px;font-size:22px;line-height:1.3;color:#102a20;">${escapeHtml(title)}</h1>
      ${body}
      <p style="margin:24px 0 0;padding-top:14px;border-top:1px solid #e3ebe6;font-size:12px;line-height:1.5;color:#62736a;">
        This is a transactional email about your TurfBook account or booking.
      </p>
    </div>
  </body>
</html>`;
}

function bookingSlotContext(payload: Record<string, unknown>) {
  return {
    bookingId: requireString(payload, 'bookingId'),
    turfName: requireString(payload, 'turfName'),
    turfCity: optionalString(payload, 'turfCity'),
    timezone: requireString(payload, 'timezone'),
    startAt: requireString(payload, 'startAt'),
    endAt: requireString(payload, 'endAt'),
  };
}

function bookingContext(payload: Record<string, unknown>) {
  return {
    ...bookingSlotContext(payload),
    amountMinor: requireNumber(payload, 'amountMinor'),
    currency: optionalString(payload, 'currency') ?? 'INR',
  };
}

function appBase(options: RenderEmailOptions): string {
  return (options.appOrigin ?? config.appOrigin).replace(/\/+$/, '');
}

/**
 * Renders one transactional email from an outbox row. Unknown topics or
 * malformed payloads throw EmailTemplateError, which the worker treats as a
 * permanent failure (retrying cannot fix bad template input).
 */
export function renderOutboxEmail(
  topic: string,
  payload: Record<string, unknown>,
  options: RenderEmailOptions = {},
): RenderedEmail {
  const base = appBase(options);
  let subject: string;
  let paragraphs: string[];

  switch (topic) {
    case 'booking_confirmed': {
      const ctx = bookingContext(payload);
      const playerName = optionalString(payload, 'playerName') ?? 'there';
      const paidAt = requireString(payload, 'paidAt');
      const slot = formatSlot(ctx.startAt, ctx.endAt, ctx.timezone);
      subject = collapse(`Booking confirmed: ${ctx.turfName} on ${formatShortSlot(ctx.startAt, ctx.timezone)}`);
      paragraphs = [
        `Hi ${playerName}, your booking is confirmed.`,
        [
          `Turf: ${ctx.turfName}${ctx.turfCity ? `, ${ctx.turfCity}` : ''}`,
          `When: ${slot}`,
          `Booking ID: ${ctx.bookingId}`,
          `Amount paid: ${formatMoney(ctx.amountMinor, ctx.currency)}`,
          `Paid at: ${formatInstant(paidAt, ctx.timezone)}`,
        ].join('\n'),
        `View your booking: ${base}/bookings/${ctx.bookingId}`,
      ];
      break;
    }

    case 'booking_reminder_24h':
    case 'booking_reminder_2h': {
      const ctx = bookingContext(payload);
      const playerName = optionalString(payload, 'playerName') ?? 'there';
      const windowLabel = topic === 'booking_reminder_24h' ? '24 hours' : '2 hours';
      const slot = formatSlot(ctx.startAt, ctx.endAt, ctx.timezone);
      subject = collapse(`Reminder: ${ctx.turfName} booking starts in ${windowLabel}`);
      paragraphs = [
        `Hi ${playerName}, this is a reminder that your booking at ${ctx.turfName} starts in about ${windowLabel}.`,
        [
          `When: ${slot}`,
          `Turf: ${ctx.turfName}${ctx.turfCity ? `, ${ctx.turfCity}` : ''}`,
          `Booking ID: ${ctx.bookingId}`,
          `Amount paid: ${formatMoney(ctx.amountMinor, ctx.currency)}`,
        ].join('\n'),
        `View your booking: ${base}/bookings/${ctx.bookingId}`,
      ];
      break;
    }

    case 'booking_cancelled': {
      // Cancellation payloads carry amounts only inside the optional refund block
      // (unpaid holds have no amount to refund), so no top-level amountMinor.
      const ctx = bookingSlotContext(payload);
      const playerName = optionalString(payload, 'playerName') ?? 'there';
      const cancelledBy = requireString(payload, 'cancelledBy');
      const cancellationReason = requireString(payload, 'cancellationReason');
      const ownerReason = optionalString(payload, 'ownerReason');
      const refundEligible = requireBoolean(payload, 'refundEligible');
      const refund = requireObject(payload, 'refund');
      const slot = formatSlot(ctx.startAt, ctx.endAt, ctx.timezone);

      subject = collapse(`Booking cancelled: ${ctx.turfName} on ${formatShortSlot(ctx.startAt, ctx.timezone)}`);
      const lines = [
        `Hi ${playerName}, your booking at ${ctx.turfName} has been cancelled.`,
        [
          `When: ${slot}`,
          `Turf: ${ctx.turfName}${ctx.turfCity ? `, ${ctx.turfCity}` : ''}`,
          `Booking ID: ${ctx.bookingId}`,
          `Cancelled by: ${cancelledBy === 'OWNER' ? 'the turf owner' : 'you'}`,
          `Reason: ${reasonLabel(cancellationReason, CANCELLATION_REASON_LABELS)}`,
        ].join('\n'),
      ];
      if (ownerReason) lines.push(`Owner's note: ${ownerReason}`);
      if (refund) {
        const refundAmount = requireNumber(refund, 'amountMinor');
        const refundCurrency = optionalString(refund, 'currency') ?? 'INR';
        const refundId = requireString(refund, 'id');
        const refundStatus = requireString(refund, 'status');
        const refundReason = optionalString(refund, 'reason');
        const refundLines = [
          `Refund: ${formatMoney(refundAmount, refundCurrency)}`,
          `Refund ID: ${refundId}`,
          `Refund status: ${refundStatus}`,
        ];
        if (refundReason) {
          refundLines.push(`Refund reason: ${reasonLabel(refundReason, REFUND_REASON_LABELS)}`);
        }
        lines.push(refundLines.join('\n'));
        if (refundStatus === 'SUCCEEDED') {
          lines.push('Your refund has been processed by the payment gateway.');
        } else if (refundStatus === 'FAILED') {
          lines.push('The refund could not be completed yet. Our team has been notified and will retry it.');
        } else {
          lines.push('The refund is being processed. We will email you when its status changes.');
        }
      } else if (refundEligible) {
        lines.push('No payment was captured for this booking, so there is nothing to refund.');
      } else {
        lines.push('This cancellation is not eligible for a refund under the turf cancellation policy.');
      }
      lines.push(`View your booking: ${base}/bookings/${ctx.bookingId}`);
      paragraphs = lines;
      break;
    }

    case 'payment_unallocated': {
      const ctx = bookingContext(payload);
      const playerName = optionalString(payload, 'playerName') ?? 'there';
      const bookingStatus = requireString(payload, 'bookingStatus');
      const refundId = requireString(payload, 'refundId');
      const refundStatus = requireString(payload, 'refundStatus');
      const refundReason = optionalString(payload, 'refundReason');
      const slot = formatSlot(ctx.startAt, ctx.endAt, ctx.timezone);
      subject = collapse(`Payment received after your slot closed — refund started (${ctx.turfName})`);
      const lines = [
        `Hi ${playerName}, we received your payment for ${ctx.turfName}, but the slot could no longer be confirmed.`,
        [
          `When: ${slot}`,
          `Booking ID: ${ctx.bookingId}`,
          `Booking status: ${bookingStatus}`,
          `Amount received: ${formatMoney(ctx.amountMinor, ctx.currency)}`,
        ].join('\n'),
        [
          `An automatic refund has been started for ${formatMoney(ctx.amountMinor, ctx.currency)}.`,
          `Refund ID: ${refundId}`,
          `Refund status: ${refundStatus}`,
          ...(refundReason ? [`Refund reason: ${reasonLabel(refundReason, REFUND_REASON_LABELS)}`] : []),
        ].join('\n'),
        'You do not need to do anything else right now. We will email you when the refund succeeds or if it needs attention.',
      ];
      paragraphs = lines;
      break;
    }

    case 'waitlist_offer': {
      const turfName = requireString(payload, 'turfName');
      const timezone = requireString(payload, 'timezone');
      const startAt = requireString(payload, 'startAt');
      const endAt = requireString(payload, 'endAt');
      const bookingId = requireString(payload, 'bookingId');
      const amountMinor = requireNumber(payload, 'amountMinor');
      const currency = optionalString(payload, 'currency') ?? 'INR';
      const holdExpiresAt = requireString(payload, 'holdExpiresAt');
      const slot = formatSlot(startAt, endAt, timezone);
      const deadline = formatInstant(holdExpiresAt, timezone);
      const paymentUrl = `${base}/bookings/${bookingId}`;
      subject = collapse(`A slot opened up at ${turfName} — pay by ${formatShortSlot(holdExpiresAt, timezone)}`);
      paragraphs = [
        'Good news — a slot you were waiting for is now available.',
        [
          `Turf: ${turfName}`,
          `When: ${slot}`,
          `Price: ${formatMoney(amountMinor, currency)}`,
          `Pay before: ${deadline}`,
        ].join('\n'),
        `Complete payment here: ${paymentUrl}`,
        'This offer is time-limited. If payment is not completed before the deadline, the slot will be offered to the next person on the waitlist.',
      ];
      break;
    }

    case 'refund_succeeded': {
      const ctx = bookingContext(payload);
      const refundId = requireString(payload, 'refundId');
      const reason = requireString(payload, 'reason');
      const status = requireString(payload, 'status');
      const processedAt = requireString(payload, 'processedAt');
      const slot = formatSlot(ctx.startAt, ctx.endAt, ctx.timezone);
      subject = collapse(`Refund processed: ${formatMoney(ctx.amountMinor, ctx.currency)} for ${ctx.turfName}`);
      paragraphs = [
        'Your refund has been processed.',
        [
          `Amount: ${formatMoney(ctx.amountMinor, ctx.currency)}`,
          `Refund ID: ${refundId}`,
          `Refund status: ${status}`,
          `Reason: ${reasonLabel(reason, REFUND_REASON_LABELS)}`,
          `Processed at: ${formatInstant(processedAt, ctx.timezone)}`,
          `Turf: ${ctx.turfName}`,
          `Original slot: ${slot}`,
          `Booking ID: ${ctx.bookingId}`,
        ].join('\n'),
        `View your booking: ${base}/bookings/${ctx.bookingId}`,
      ];
      break;
    }

    case 'refund_failed': {
      const ctx = bookingContext(payload);
      const refundId = requireString(payload, 'refundId');
      const reason = requireString(payload, 'reason');
      const status = requireString(payload, 'status');
      const error = requireString(payload, 'error');
      const slot = formatSlot(ctx.startAt, ctx.endAt, ctx.timezone);
      subject = collapse(`Refund needs attention: ${ctx.turfName}`);
      paragraphs = [
        'We could not complete your refund automatically.',
        [
          `Amount: ${formatMoney(ctx.amountMinor, ctx.currency)}`,
          `Refund ID: ${refundId}`,
          `Refund status: ${status}`,
          `Reason: ${reasonLabel(reason, REFUND_REASON_LABELS)}`,
          `Error: ${error}`,
          `Turf: ${ctx.turfName}`,
          `Original slot: ${slot}`,
          `Booking ID: ${ctx.bookingId}`,
        ].join('\n'),
        'Our team has been notified and will review or retry the refund. You do not need to do anything right now.',
        `View your booking: ${base}/bookings/${ctx.bookingId}`,
      ];
      break;
    }

    case 'owner_application_approved': {
      const recipientName = requireString(payload, 'recipientName');
      const businessName = requireString(payload, 'businessName');
      subject = 'Your TurfBook owner account is approved';
      paragraphs = [
        `Hi ${recipientName}, your owner application for ${businessName} has been approved.`,
        'Your account now has owner access. Sign in to create your turf, configure opening hours and peak pricing, and start accepting bookings.',
        `Open your owner studio: ${base}/owner`,
      ];
      break;
    }

    case 'owner_application_rejected': {
      const recipientName = requireString(payload, 'recipientName');
      const businessName = requireString(payload, 'businessName');
      const reason = requireString(payload, 'reason');
      subject = 'Update on your TurfBook owner application';
      paragraphs = [
        `Hi ${recipientName}, we reviewed your owner application for ${businessName}.`,
        `The application was not approved. Reason: ${reason}`,
        'Your account is still a player account. You can submit a new application with updated details at any time.',
        `Open your account: ${base}/owner`,
      ];
      break;
    }

    default:
      throw new EmailTemplateError(`Unknown email topic "${topic}".`);
  }

  return {
    subject,
    text: `${paragraphs.join('\n\n')}\n`,
    html: buildHtml(subject, paragraphs),
  };
}
