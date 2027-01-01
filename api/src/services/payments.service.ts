import type { Pool, PoolClient } from 'pg';
import { config } from '../config';
import { withTransaction } from '../db/pool';
import type { AuthUser, BookingDto, PaymentStatus, RefundDto, UserRole } from '../domain/types';
import { AppError } from '../http/errors';
import type { DemoConfirmInput, VerifyRazorpayPaymentInput } from '../http/payment-schemas';
import { writeAudit } from './audit';
import { demoPaymentId } from './demo-gateway';
import { enqueueOutbox } from './outbox';
import { isGatewayError, type GatewayPayment, type PaymentGateway } from './payment-gateway';
import { verifyCheckoutSignature } from './payment-signatures';
import {
  createRefundObligationInTx,
  refundDtoPublic,
  type PaymentRow,
  type RefundRow,
  REFUND_SELECT_COLUMNS,
} from './refunds.service';
import { openReconciliationIssue } from './reconciliation-issues';
import type { ReservationStatus } from '../domain/types';
import { offerNextWaitlistEntryInTx } from './waitlist.service';
import { toIso } from './users';

export interface ApplyCaptureInput {
  /** Order id used to locate the local payment (from checkout body or webhook entity). */
  orderId: string;
  providerPaymentId: string;
  gatewayPayment: Pick<
    GatewayPayment,
    'id' | 'orderId' | 'amountMinor' | 'currency' | 'status' | 'capturedAt' | 'createdAt'
  >;
  source: 'verify' | 'webhook' | 'reconciliation' | 'demo';
  actorUserId?: string | null;
  actorRole?: UserRole | null;
  /** Set when called from a reconciliation run so any issue links to that run. */
  reconciliationRunId?: string | null;
}

export type ApplyCaptureOutcome =
  | 'CONFIRMED'
  | 'DUPLICATE_CONFIRMED'
  | 'UNALLOCATED'
  | 'DUPLICATE_UNALLOCATED'
  | 'MISMATCH';

export interface ApplyCaptureResult {
  outcome: ApplyCaptureOutcome;
  paymentId: string | null;
  bookingId: string | null;
  bookingStatus: ReservationStatus | null;
  paymentStatus: PaymentRow['status'] | null;
  refund: RefundDto | null;
  issueId: string | null;
}

interface ReservationRow {
  id: string;
  turf_id: string;
  kind: 'BOOKING' | 'OWNER_BLOCK';
  status: ReservationStatus;
  player_id: string | null;
  created_by_user_id: string;
  start_at: Date;
  end_at: Date;
  hold_expires_at: Date | null;
  currency: 'INR';
  amount_minor: number;
  created_at: Date;
  updated_at: Date;
}

interface BookingEmailContext {
  player_email: string;
  player_name: string;
  turf_name: string;
  turf_city: string;
  timezone: string;
}

async function loadBookingEmailContext(client: PoolClient, reservationId: string): Promise<BookingEmailContext> {
  const result = await client.query<BookingEmailContext>(
    `SELECT u.email AS player_email, u.full_name AS player_name,
            t.name AS turf_name, t.city AS turf_city, t.timezone
       FROM reservations r
       JOIN users u ON u.id = r.player_id
       JOIN turfs t ON t.id = r.turf_id
      WHERE r.id = $1`,
    [reservationId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Booking email context not found for ${reservationId}`);
  return row;
}

async function loadRefundDtosForPayment(client: PoolClient, paymentId: string): Promise<RefundDto[]> {
  const result = await client.query<RefundRow>(
    `SELECT ${REFUND_SELECT_COLUMNS} FROM refunds WHERE payment_id = $1 ORDER BY created_at, id`,
    [paymentId],
  );
  return result.rows.map(refundDtoPublic);
}

async function getDbNow(client: PoolClient): Promise<Date> {
  const result = await client.query<{ db_now: Date }>('SELECT now() AS db_now');
  const now = result.rows[0]?.db_now;
  if (!now) throw new Error('Database did not return now()');
  return now;
}

/**
 * Shared capture routine for checkout verification, webhooks, and
 * reconciliation. Lock order is turf -> reservation -> payment, matching
 * cancellation, expiry, and waitlist release paths.
 */
export async function applyCaptureInTx(client: PoolClient, input: ApplyCaptureInput): Promise<ApplyCaptureResult> {
  const lookup = await client.query<{ id: string; reservation_id: string }>(
    `SELECT id, reservation_id FROM payments WHERE provider_order_id = $1`,
    [input.orderId],
  );
  const localPayment = lookup.rows[0];
  if (!localPayment) {
    const opened = await openReconciliationIssue(client, {
      runId: input.reconciliationRunId ?? null,
      type: 'MISSING_LOCAL_PAYMENT',
      providerRef: input.providerPaymentId,
      details: {
        reason: 'capture_for_unknown_order',
        orderId: input.orderId,
        providerPaymentId: input.providerPaymentId,
        gatewayOrderId: input.gatewayPayment.orderId,
        amountMinor: input.gatewayPayment.amountMinor,
        currency: input.gatewayPayment.currency,
        status: input.gatewayPayment.status,
        source: input.source,
      },
    });
    return {
      outcome: 'MISMATCH',
      paymentId: null,
      bookingId: null,
      bookingStatus: null,
      paymentStatus: null,
      refund: null,
      issueId: opened.id,
    };
  }

  const reservationRef = await client.query<{ turf_id: string }>(
    'SELECT turf_id FROM reservations WHERE id = $1',
    [localPayment.reservation_id],
  );
  const turfId = reservationRef.rows[0]?.turf_id;
  if (!turfId) throw new Error('Reservation for payment not found');

  // Lock order: turf -> reservation -> payment.
  const turfResult = await client.query<{ id: string; status: string }>(
    'SELECT id, status FROM turfs WHERE id = $1 FOR UPDATE',
    [turfId],
  );
  const turf = turfResult.rows[0];
  if (!turf) throw new Error('Turf for payment not found');
  const reservationResult = await client.query<ReservationRow>(
    'SELECT * FROM reservations WHERE id = $1 FOR UPDATE',
    [localPayment.reservation_id],
  );
  const reservation = reservationResult.rows[0];
  if (!reservation) throw new Error('Reservation for payment not found');
  const paymentResult = await client.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [
    localPayment.id,
  ]);
  const payment = paymentResult.rows[0];
  if (!payment) throw new Error('Payment disappeared during capture');
  const dbNow = await getDbNow(client);

  const mismatch = async (
    type: 'AMOUNT_MISMATCH' | 'PAYMENT_STATUS_MISMATCH' | 'MISSING_LOCAL_PAYMENT',
    providerRef: string,
    details: Record<string, unknown>,
  ): Promise<ApplyCaptureResult> => {
    const opened = await openReconciliationIssue(client, {
      runId: input.reconciliationRunId ?? null,
      type,
      providerRef,
      paymentId: payment.id,
      details: {
        source: input.source,
        orderId: input.orderId,
        localOrderId: payment.provider_order_id,
        providerPaymentId: input.providerPaymentId,
        gatewayPaymentId: input.gatewayPayment.id,
        gatewayOrderId: input.gatewayPayment.orderId,
        localAmountMinor: payment.amount_minor,
        gatewayAmountMinor: input.gatewayPayment.amountMinor,
        localCurrency: payment.currency,
        gatewayCurrency: input.gatewayPayment.currency,
        gatewayStatus: input.gatewayPayment.status,
        ...details,
      },
    });
    return {
      outcome: 'MISMATCH',
      paymentId: payment.id,
      bookingId: reservation.id,
      bookingStatus: reservation.status,
      paymentStatus: payment.status,
      refund: null,
      issueId: opened.id,
    };
  };

  // Duplicate delivery of the exact same gateway payment is a strict no-op.
  if (
    payment.provider_payment_id === input.providerPaymentId &&
    (payment.status === 'PAID' || payment.status === 'UNALLOCATED')
  ) {
    const refunds = await loadRefundDtosForPayment(client, payment.id);
    const refund = payment.status === 'UNALLOCATED' ? (refunds[refunds.length - 1] ?? null) : null;
    return {
      outcome: payment.status === 'PAID' ? 'DUPLICATE_CONFIRMED' : 'DUPLICATE_UNALLOCATED',
      paymentId: payment.id,
      bookingId: reservation.id,
      bookingStatus: reservation.status,
      paymentStatus: payment.status,
      refund,
      issueId: null,
    };
  }

  if (payment.provider_payment_id && payment.provider_payment_id !== input.providerPaymentId) {
    return mismatch('MISSING_LOCAL_PAYMENT', input.providerPaymentId, {
      reason: 'second_gateway_payment_for_order',
      existingProviderPaymentId: payment.provider_payment_id,
    });
  }

  if (input.gatewayPayment.id !== input.providerPaymentId) {
    return mismatch('PAYMENT_STATUS_MISMATCH', input.providerPaymentId, {
      reason: 'gateway_payment_id_mismatch',
    });
  }
  if (input.gatewayPayment.orderId !== input.orderId || input.gatewayPayment.orderId !== payment.provider_order_id) {
    return mismatch('PAYMENT_STATUS_MISMATCH', input.providerPaymentId, {
      reason: 'gateway_order_id_mismatch',
    });
  }
  if (
    input.gatewayPayment.amountMinor !== payment.amount_minor ||
    input.gatewayPayment.currency !== payment.currency
  ) {
    return mismatch('AMOUNT_MISMATCH', input.providerPaymentId, {
      reason: 'gateway_amount_or_currency_mismatch',
    });
  }
  if (input.gatewayPayment.status !== 'captured') {
    return mismatch('PAYMENT_STATUS_MISMATCH', input.providerPaymentId, {
      reason: 'gateway_payment_not_captured',
    });
  }

  const paidAt = input.gatewayPayment.capturedAt ?? input.gatewayPayment.createdAt ?? dbNow;
  const confirmable =
    reservation.kind === 'BOOKING' &&
    reservation.status === 'HELD' &&
    reservation.hold_expires_at !== null &&
    dbNow.getTime() < reservation.hold_expires_at.getTime() &&
    dbNow.getTime() < reservation.start_at.getTime() &&
    payment.status === 'PENDING' &&
    reservation.player_id !== null;

  if (confirmable) {
    await client.query(
      `UPDATE reservations
          SET status = 'CONFIRMED', hold_expires_at = NULL
        WHERE id = $1`,
      [reservation.id],
    );
    await client.query(
      `UPDATE payments
          SET status = 'PAID', provider_payment_id = $2, paid_at = $3
        WHERE id = $1`,
      [payment.id, input.providerPaymentId, paidAt],
    );
    const fulfilled = await client.query(
      `UPDATE waitlist_entries
          SET status = 'FULFILLED'
        WHERE offer_reservation_id = $1 AND status = 'OFFERED'
        RETURNING id`,
      [reservation.id],
    );
    const waitlistFulfilled = (fulfilled.rowCount ?? 0) > 0;

    const context = await loadBookingEmailContext(client, reservation.id);
    const basePayload: Record<string, unknown> = {
      bookingId: reservation.id,
      paymentId: payment.id,
      turfId: reservation.turf_id,
      turfName: context.turf_name,
      turfCity: context.turf_city,
      timezone: context.timezone,
      playerName: context.player_name,
      startAt: toIso(reservation.start_at),
      endAt: toIso(reservation.end_at),
      amountMinor: payment.amount_minor,
      currency: payment.currency,
      paidAt: toIso(paidAt),
    };
    await enqueueOutbox(client, {
      topic: 'booking_confirmed',
      recipientEmail: context.player_email,
      dedupeKey: `booking_confirmed:${reservation.id}`,
      payload: basePayload,
    });
    const reminder24h = new Date(reservation.start_at.getTime() - 24 * 60 * 60 * 1000);
    if (reminder24h.getTime() > dbNow.getTime()) {
      await enqueueOutbox(client, {
        topic: 'booking_reminder_24h',
        recipientEmail: context.player_email,
        dedupeKey: `reminder_24h:${reservation.id}`,
        scheduledFor: reminder24h,
        payload: { ...basePayload, reminder: '24h' },
      });
    }
    const reminder2h = new Date(reservation.start_at.getTime() - 2 * 60 * 60 * 1000);
    if (reminder2h.getTime() > dbNow.getTime()) {
      await enqueueOutbox(client, {
        topic: 'booking_reminder_2h',
        recipientEmail: context.player_email,
        dedupeKey: `reminder_2h:${reservation.id}`,
        scheduledFor: reminder2h,
        payload: { ...basePayload, reminder: '2h' },
      });
    }
    await writeAudit(client, {
      actorUserId: input.actorUserId ?? null,
      actorRole: input.actorRole ?? null,
      action: 'booking.confirmed',
      entityType: 'booking',
      entityId: reservation.id,
      metadata: {
        paymentId: payment.id,
        providerOrderId: input.orderId,
        providerPaymentId: input.providerPaymentId,
        amountMinor: payment.amount_minor,
        source: input.source,
        waitlistFulfilled,
      },
    });
    return {
      outcome: 'CONFIRMED',
      paymentId: payment.id,
      bookingId: reservation.id,
      bookingStatus: 'CONFIRMED',
      paymentStatus: 'PAID',
      refund: null,
      issueId: null,
    };
  }

  // Not confirmable: late capture, cancelled/expired hold, or already-started slot.
  let triggerNextOffer = false;
  if (reservation.kind === 'BOOKING' && reservation.status === 'HELD') {
    await client.query(
      `UPDATE reservations
          SET status = 'EXPIRED', hold_expires_at = NULL
        WHERE id = $1`,
      [reservation.id],
    );
    await client.query(
      `UPDATE waitlist_entries SET status = 'EXPIRED'
        WHERE offer_reservation_id = $1 AND status = 'OFFERED'`,
      [reservation.id],
    );
    // The stale hold just left the slot; whoever was waiting should get the
    // next offer in this same transaction.
    triggerNextOffer = true;
  }

  const updatedPaymentResult = await client.query<PaymentRow>(
    `UPDATE payments
        SET status = 'UNALLOCATED', provider_payment_id = $2, paid_at = $3, closed_at = NULL
      WHERE id = $1
      RETURNING *`,
    [payment.id, input.providerPaymentId, paidAt],
  );
  const updatedPayment = updatedPaymentResult.rows[0];
  if (!updatedPayment) throw new Error('Payment update to UNALLOCATED returned no row');

  const { refund, created: refundCreated } = await createRefundObligationInTx(client, {
    payment: updatedPayment,
    amountMinor: updatedPayment.amount_minor,
    reason: 'LATE_PAYMENT',
    idempotencyKey: `late_capture_${payment.id}`,
    note: 'Automatic refund: payment was captured after the hold or booking was no longer confirmable.',
    requestedByUserId: null,
  });

  const reservationStatusResult = await client.query<{ status: ReservationStatus }>(
    'SELECT status FROM reservations WHERE id = $1',
    [reservation.id],
  );
  const bookingStatus = reservationStatusResult.rows[0]?.status ?? (reservation.status === 'HELD' ? 'EXPIRED' : reservation.status);
  const context = await loadBookingEmailContext(client, reservation.id);

  if (refundCreated) {
    await enqueueOutbox(client, {
      topic: 'payment_unallocated',
      recipientEmail: context.player_email,
      dedupeKey: `payment_unallocated:${payment.id}`,
      payload: {
        bookingId: reservation.id,
        paymentId: payment.id,
        turfId: reservation.turf_id,
        turfName: context.turf_name,
        turfCity: context.turf_city,
        timezone: context.timezone,
        playerName: context.player_name,
        startAt: toIso(reservation.start_at),
        endAt: toIso(reservation.end_at),
        amountMinor: refund.amount_minor,
        currency: refund.currency,
        refundId: refund.id,
        refundStatus: refund.status,
        refundReason: refund.reason,
        bookingStatus,
      },
    });
  }
  await writeAudit(client, {
    actorUserId: null,
    actorRole: null,
    action: 'payment.unallocated',
    entityType: 'payment',
    entityId: payment.id,
    metadata: {
      bookingId: reservation.id,
      providerOrderId: input.orderId,
      providerPaymentId: input.providerPaymentId,
      amountMinor: payment.amount_minor,
      bookingStatus,
      refundId: refund.id,
      refundReason: refund.reason,
      source: input.source,
    },
  });
  if (refundCreated) {
    await writeAudit(client, {
      actorUserId: null,
      actorRole: null,
      action: 'refund.created',
      entityType: 'refund',
      entityId: refund.id,
      metadata: {
        paymentId: payment.id,
        bookingId: reservation.id,
        amountMinor: refund.amount_minor,
        reason: refund.reason,
        status: refund.status,
      },
    });
  }

  if (triggerNextOffer) {
    await offerNextWaitlistEntryInTx(client, {
      turfId: reservation.turf_id,
      startAt: reservation.start_at,
      endAt: reservation.end_at,
    });
  }

  return {
    outcome: 'UNALLOCATED',
    paymentId: payment.id,
    bookingId: reservation.id,
    bookingStatus,
    paymentStatus: 'UNALLOCATED',
    refund: refundDtoPublic(refund),
    issueId: null,
  };
}

export async function applyCapture(pool: Pool, input: ApplyCaptureInput): Promise<ApplyCaptureResult> {
  return withTransaction(pool, (client) => applyCaptureInTx(client, input));
}

// --- Payment order creation ---

export interface PaymentOrderDto {
  bookingId: string;
  /** `demo` uses the simulated local flow; `razorpay` opens Razorpay Checkout. */
  provider: 'razorpay' | 'demo';
  /** True when the order belongs to the simulated demo gateway (no real money). */
  simulated: boolean;
  razorpayOrderId: string;
  razorpayKeyId: string;
  amountMinor: number;
  currency: 'INR';
  holdExpiresAt: string;
  prefill: { name: string; email: string };
}

interface PaymentOrderLookupRow extends PaymentRow {
  reservation_status: ReservationStatus;
  player_id: string | null;
  start_at: Date;
  hold_expires_at: Date | null;
  turf_id: string;
  full_name: string;
  email: string;
  db_now: Date;
}

function toPaymentOrderDto(params: {
  bookingId: string;
  orderId: string;
  provider: 'razorpay' | 'demo';
  gateway: PaymentGateway;
  amountMinor: number;
  holdExpiresAt: Date;
  fullName: string;
  email: string;
}): PaymentOrderDto {
  const simulated = params.provider === 'demo';
  return {
    bookingId: params.bookingId,
    provider: params.provider,
    simulated,
    razorpayOrderId: params.orderId,
    razorpayKeyId: simulated ? '' : params.gateway.publicKeyId,
    amountMinor: params.amountMinor,
    currency: 'INR',
    holdExpiresAt: toIso(params.holdExpiresAt),
    prefill: { name: params.fullName, email: params.email },
  };
}

function uiProvider(provider: string): 'razorpay' | 'demo' {
  return provider === 'demo' ? 'demo' : 'razorpay';
}

function isHoldPayable(row: { reservation_status: ReservationStatus; hold_expires_at: Date | null; start_at: Date; db_now: Date }): boolean {
  return (
    row.reservation_status === 'HELD' &&
    row.hold_expires_at !== null &&
    row.hold_expires_at.getTime() > row.db_now.getTime() &&
    row.start_at.getTime() > row.db_now.getTime()
  );
}

function paymentOrderStateError(row: {
  bookingId: string;
  reservation_status: ReservationStatus;
  payment_status: PaymentRow['status'];
}): AppError {
  if (
    row.payment_status === 'PAID' ||
    row.payment_status === 'UNALLOCATED' ||
    row.reservation_status === 'CONFIRMED'
  ) {
    return new AppError(409, 'ALREADY_PROCESSED', 'This booking has already been processed.', {
      details: {
        bookingId: row.bookingId,
        bookingStatus: row.reservation_status,
        paymentStatus: row.payment_status,
      },
    });
  }
  return new AppError(409, 'HOLD_EXPIRED', 'This hold has expired. Please choose a slot and book again.');
}

export async function createPaymentOrder(
  pool: Pool,
  gateway: PaymentGateway,
  params: { user: AuthUser; bookingId: string },
): Promise<PaymentOrderDto> {
  const { user, bookingId } = params;
  const lookup = await pool.query<PaymentOrderLookupRow>(
    `SELECT p.*, r.status AS reservation_status, r.player_id, r.start_at, r.hold_expires_at,
            r.turf_id, u.full_name, u.email, now() AS db_now
       FROM reservations r
       JOIN payments p ON p.reservation_id = r.id
       JOIN users u ON u.id = r.player_id
      WHERE r.id = $1 AND r.kind = 'BOOKING'`,
    [bookingId],
  );
  const initial = lookup.rows[0];
  if (!initial || initial.player_id !== user.id) {
    throw new AppError(404, 'NOT_FOUND', 'Booking not found.');
  }

  if (!isHoldPayable(initial)) {
    throw paymentOrderStateError({
      bookingId,
      reservation_status: initial.reservation_status,
      payment_status: initial.status,
    });
  }
  if (initial.status === 'PAID' || initial.status === 'UNALLOCATED' || initial.status === 'CLOSED') {
    throw paymentOrderStateError({
      bookingId,
      reservation_status: initial.reservation_status,
      payment_status: initial.status,
    });
  }
  if (initial.status === 'PENDING') {
    if (!initial.provider_order_id || !initial.hold_expires_at) {
      throw new Error('PENDING payment is missing its provider order id');
    }
    return toPaymentOrderDto({
      bookingId,
      orderId: initial.provider_order_id,
      provider: uiProvider(initial.provider),
      gateway,
      amountMinor: initial.amount_minor,
      holdExpiresAt: initial.hold_expires_at,
      fullName: initial.full_name,
      email: initial.email,
    });
  }

  // payment.status === 'CREATED': create the gateway order outside any DB transaction.
  let gatewayOrder;
  try {
    gatewayOrder = await gateway.createOrder({
      amountMinor: initial.amount_minor,
      currency: 'INR',
      receipt: initial.id,
      notes: {
        paymentId: initial.id,
        reservationId: initial.reservation_id,
        turfId: initial.turf_id,
        playerId: user.id,
      },
    });
  } catch (error) {
    if (isGatewayError(error)) {
      throw new AppError(502, 'PAYMENT_GATEWAY_ERROR', 'Could not create a payment order. Please try again.', {
        details: { retryable: true },
      });
    }
    throw error;
  }
  if (
    gatewayOrder.amountMinor !== initial.amount_minor ||
    gatewayOrder.currency !== 'INR' ||
    gatewayOrder.receipt !== initial.id ||
    !gatewayOrder.id
  ) {
    throw new AppError(502, 'PAYMENT_GATEWAY_ERROR', 'The payment gateway returned an unexpected order. Please try again.', {
      details: { retryable: true },
    });
  }

  return withTransaction(pool, async (client) => {
    // Lock order: turf -> reservation -> payment (matches expiry/release paths
    // that may race with this request; the turf lock prevents schedule edits).
    const turfLock = await client.query<{ id: string }>('SELECT id FROM turfs WHERE id = $1 FOR UPDATE', [
      initial.turf_id,
    ]);
    if ((turfLock.rowCount ?? 0) === 0) {
      throw new AppError(404, 'NOT_FOUND', 'Booking not found.');
    }
    const reservationResult = await client.query<{
      id: string;
      status: ReservationStatus;
      player_id: string | null;
      start_at: Date;
      hold_expires_at: Date | null;
      turf_id: string;
    }>(
      `SELECT id, status, player_id, start_at, hold_expires_at, turf_id
         FROM reservations WHERE id = $1 FOR UPDATE`,
      [bookingId],
    );
    const reservation = reservationResult.rows[0];
    const paymentResult = await client.query<PaymentRow>(
      'SELECT * FROM payments WHERE reservation_id = $1 FOR UPDATE',
      [bookingId],
    );
    const payment = paymentResult.rows[0];
    if (!reservation || !payment || reservation.player_id !== user.id) {
      throw new AppError(404, 'NOT_FOUND', 'Booking not found.');
    }
    const nowResult = await client.query<{ db_now: Date }>('SELECT now() AS db_now');
    const dbNow = nowResult.rows[0]?.db_now;
    if (!dbNow) throw new Error('Database did not return now()');

    if (payment.status === 'PENDING' && payment.provider_order_id && isHoldPayable({
      reservation_status: reservation.status,
      hold_expires_at: reservation.hold_expires_at,
      start_at: reservation.start_at,
      db_now: dbNow,
    })) {
      return toPaymentOrderDto({
        bookingId,
        orderId: payment.provider_order_id,
        provider: uiProvider(payment.provider),
        gateway,
        amountMinor: payment.amount_minor,
        holdExpiresAt: reservation.hold_expires_at!,
        fullName: initial.full_name,
        email: initial.email,
      });
    }
    const freshCheck = {
      reservation_status: reservation.status,
      hold_expires_at: reservation.hold_expires_at,
      start_at: reservation.start_at,
      db_now: dbNow,
    };
    if (!isHoldPayable(freshCheck) || payment.status === 'CLOSED' || payment.status !== 'CREATED') {
      throw paymentOrderStateError({
        bookingId,
        reservation_status: reservation.status,
        payment_status: payment.status,
      });
    }

    const updated = await client.query<PaymentRow>(
      `UPDATE payments
          SET status = 'PENDING', provider_order_id = $2, provider = $3
        WHERE id = $1 AND status = 'CREATED'
        RETURNING *`,
      [payment.id, gatewayOrder.id, gateway.provider],
    );
    const saved = updated.rows[0];
    if (!saved || !saved.provider_order_id) {
      throw new AppError(409, 'HOLD_EXPIRED', 'This hold can no longer be paid.');
    }
    return toPaymentOrderDto({
      bookingId,
      orderId: saved.provider_order_id,
      provider: uiProvider(saved.provider),
      gateway,
      amountMinor: saved.amount_minor,
      holdExpiresAt: reservation.hold_expires_at!,
      fullName: initial.full_name,
      email: initial.email,
    });
  });
}

// --- Checkout verification ---

export interface VerifyPaymentResponseDto {
  bookingId: string;
  bookingStatus: ReservationStatus;
  /** Local payment status when the gateway has not captured yet; final status otherwise. */
  paymentStatus: PaymentStatus;
  refund: RefundDto | null;
}

export async function verifyRazorpayPayment(
  pool: Pool,
  gateway: PaymentGateway,
  params: { user: AuthUser; input: VerifyRazorpayPaymentInput },
): Promise<{ status: 200 | 202; data: VerifyPaymentResponseDto }> {
  const { user, input } = params;
  if (gateway.provider !== 'razorpay') {
    throw new AppError(404, 'NOT_FOUND', 'Razorpay payments are not enabled.');
  }

  const lookup = await pool.query<{
    id: string;
    reservation_id: string;
    player_id: string | null;
    amount_minor: number;
  }>(
    `SELECT p.id, p.reservation_id, r.player_id, p.amount_minor
       FROM payments p
       JOIN reservations r ON r.id = p.reservation_id
      WHERE p.provider_order_id = $1 AND r.kind = 'BOOKING'`,
    [input.razorpayOrderId],
  );
  const local = lookup.rows[0];
  if (!local || local.player_id !== user.id) {
    throw new AppError(404, 'NOT_FOUND', 'Payment order not found.');
  }

  if (
    !verifyCheckoutSignature({
      orderId: input.razorpayOrderId,
      paymentId: input.razorpayPaymentId,
      signature: input.razorpaySignature,
      keySecret: config.razorpayKeySecret,
    })
  ) {
    throw new AppError(400, 'PAYMENT_NOT_VERIFIED', 'Payment signature could not be verified.');
  }

  let gatewayPayment: GatewayPayment;
  try {
    gatewayPayment = await gateway.fetchPayment(input.razorpayPaymentId);
  } catch (error) {
    if (isGatewayError(error)) {
      if (error.notFound) {
        throw new AppError(400, 'PAYMENT_NOT_VERIFIED', 'Payment could not be verified.');
      }
      throw new AppError(502, 'PAYMENT_GATEWAY_ERROR', 'Could not verify the payment right now. Please try again.');
    }
    throw error;
  }

  const fieldsMatch =
    gatewayPayment.id === input.razorpayPaymentId &&
    gatewayPayment.orderId === input.razorpayOrderId &&
    gatewayPayment.amountMinor === local.amount_minor &&
    gatewayPayment.currency === 'INR';
  if (!fieldsMatch) {
    // Record the anomaly as an open reconciliation issue without changing the booking.
    await applyCapture(pool, {
      orderId: input.razorpayOrderId,
      providerPaymentId: input.razorpayPaymentId,
      gatewayPayment,
      source: 'verify',
      actorUserId: user.id,
      actorRole: user.role,
    });
    throw new AppError(400, 'PAYMENT_NOT_VERIFIED', 'Payment details do not match this order.');
  }

  if (gatewayPayment.status !== 'captured') {
    const statusResult = await pool.query<{ booking_status: ReservationStatus; payment_status: PaymentStatus }>(
      `SELECT r.status AS booking_status, p.status AS payment_status
         FROM payments p
         JOIN reservations r ON r.id = p.reservation_id
        WHERE p.id = $1`,
      [local.id],
    );
    return {
      status: 202,
      data: {
        bookingId: local.reservation_id,
        bookingStatus: statusResult.rows[0]?.booking_status ?? 'HELD',
        paymentStatus: statusResult.rows[0]?.payment_status ?? 'PENDING',
        refund: null,
      },
    };
  }

  const result = await applyCapture(pool, {
    orderId: input.razorpayOrderId,
    providerPaymentId: input.razorpayPaymentId,
    gatewayPayment,
    source: 'verify',
    actorUserId: user.id,
    actorRole: user.role,
  });
  if (result.outcome === 'MISMATCH' || !result.bookingId || !result.bookingStatus || !result.paymentStatus) {
    throw new AppError(400, 'PAYMENT_NOT_VERIFIED', 'Payment details do not match this order.');
  }
  const paymentStatus =
    result.paymentStatus === 'PAID'
      ? 'PAID'
      : result.paymentStatus === 'UNALLOCATED'
        ? 'UNALLOCATED'
        : 'PENDING';
  return {
    status: 200,
    data: {
      bookingId: result.bookingId,
      bookingStatus: result.bookingStatus,
      paymentStatus,
      refund: result.refund,
    },
  };
}

/**
 * Completes a simulated demo payment. Only available when the configured
 * gateway is `demo`: it validates that the order belongs to the caller's
 * booking and feeds a synthetic captured payment into the same applyCapture
 * transaction used by verified Razorpay captures. No external provider is
 * contacted and no real money moves. Repeated calls are idempotent.
 */
export async function confirmDemoPayment(
  pool: Pool,
  gateway: PaymentGateway,
  params: { user: AuthUser; input: DemoConfirmInput },
): Promise<{ status: 200; data: VerifyPaymentResponseDto }> {
  if (gateway.provider !== 'demo') {
    throw new AppError(404, 'NOT_FOUND', 'Demo payments are not enabled.');
  }
  const { user, input } = params;

  const lookup = await pool.query<{
    id: string;
    reservation_id: string;
    provider: string;
    provider_order_id: string;
    amount_minor: number;
    currency: 'INR';
    player_id: string | null;
  }>(
    `SELECT p.id, p.reservation_id, p.provider, p.provider_order_id, p.amount_minor, p.currency,
            r.player_id
       FROM payments p
       JOIN reservations r ON r.id = p.reservation_id
      WHERE p.provider_order_id = $1 AND r.kind = 'BOOKING'`,
    [input.orderId],
  );
  const local = lookup.rows[0];
  if (!local || local.player_id !== user.id || local.provider !== 'demo') {
    throw new AppError(404, 'NOT_FOUND', 'Payment order not found.');
  }

  const providerPaymentId = demoPaymentId(local.id);
  const capturedAt = new Date();
  const result = await applyCapture(pool, {
    orderId: local.provider_order_id,
    providerPaymentId,
    gatewayPayment: {
      id: providerPaymentId,
      orderId: local.provider_order_id,
      amountMinor: local.amount_minor,
      currency: local.currency,
      status: 'captured',
      createdAt: capturedAt,
      capturedAt,
    },
    source: 'demo',
    actorUserId: user.id,
    actorRole: user.role,
  });
  if (result.outcome === 'MISMATCH' || !result.bookingId || !result.bookingStatus || !result.paymentStatus) {
    throw new AppError(400, 'PAYMENT_NOT_VERIFIED', 'Demo payment could not be verified.');
  }
  const paymentStatus =
    result.paymentStatus === 'PAID'
      ? 'PAID'
      : result.paymentStatus === 'UNALLOCATED'
        ? 'UNALLOCATED'
        : 'PENDING';
  return {
    status: 200,
    data: {
      bookingId: result.bookingId,
      bookingStatus: result.bookingStatus,
      paymentStatus,
      refund: result.refund,
    },
  };
}

// Keep BookingDto import used for consumers that re-export payment result shapes.
export type PaymentBookingDto = BookingDto;
