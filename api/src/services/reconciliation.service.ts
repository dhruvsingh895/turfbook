import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { config } from '../config';
import { withTransaction } from '../db/pool';
import type {
  AuthUser,
  PaginationDto,
  ReconciliationIssueDto,
  ReconciliationIssueStatus,
  ReconciliationIssueTypeValue,
  ReconciliationRunDto,
  ReconciliationRunStatus,
  RefundDto,
} from '../domain/types';
import { AppError } from '../http/errors';
import type { ReconciliationIssuesQuery, ResolveReconciliationIssueInput } from '../http/payment-schemas';
import type { RequestMeta } from '../http/request-meta';
import { logger } from '../logger';
import { writeAudit } from './audit';
import {
  isGatewayError,
  type GatewayPayment,
  type GatewayRefund,
  type PaymentGateway,
} from './payment-gateway';
import { applyCapture } from './payments.service';
import { openReconciliationIssue, type ReconciliationIssueType } from './reconciliation-issues';
import {
  applyGatewayRefundStateInTx,
  createRefundObligationInTx,
  normalizeGatewayRefundStatus,
  refundDtoPublic,
  REFUND_SELECT_COLUMNS,
  type PaymentRow,
  type RefundRow,
} from './refunds.service';
import { toIso } from './users';
import { releaseSlotAndOfferNextInTx, sweepExpiredHolds } from './waitlist.service';
import { retryUnprocessedWebhookEvents } from './webhook.service';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STALE_PENDING_REFUND_MS = 60 * 60 * 1000;

interface ReconciliationRunRow {
  id: string;
  provider: string;
  status: ReconciliationRunStatus;
  window_start: Date;
  window_end: Date;
  payments_checked: number;
  refunds_checked: number;
  issues_found: number;
  started_at: Date;
  finished_at: Date | null;
  error_message: string | null;
}

interface ReconciliationIssueRow {
  id: string;
  run_id: string | null;
  type: ReconciliationIssueTypeValue;
  provider_ref: string;
  payment_id: string | null;
  refund_id: string | null;
  status: ReconciliationIssueStatus;
  details: Record<string, unknown>;
  resolution_note: string | null;
  resolved_by_user_id: string | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toRunDto(row: ReconciliationRunRow): ReconciliationRunDto {
  return {
    id: row.id,
    provider: row.provider,
    status: row.status,
    windowStart: toIso(row.window_start),
    windowEnd: toIso(row.window_end),
    paymentsChecked: row.payments_checked,
    refundsChecked: row.refunds_checked,
    issuesFound: row.issues_found,
    startedAt: toIso(row.started_at),
    finishedAt: row.finished_at ? toIso(row.finished_at) : null,
    errorMessage: row.error_message,
  };
}

function toIssueDto(row: ReconciliationIssueRow): ReconciliationIssueDto {
  return {
    id: row.id,
    runId: row.run_id,
    type: row.type,
    providerRef: row.provider_ref,
    paymentId: row.payment_id,
    refundId: row.refund_id,
    status: row.status,
    details: row.details ?? {},
    note: row.resolution_note,
    resolvedByUserId: row.resolved_by_user_id,
    resolvedAt: row.resolved_at ? toIso(row.resolved_at) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 1000);
  return String(error).slice(0, 1000);
}

// --- Admin run creation and lookup ---

export async function createReconciliationRun(
  pool: Pool,
  params: { provider: string; windowHours?: number },
): Promise<ReconciliationRunDto> {
  const windowHours = params.windowHours ?? config.reconciliationWindowHours;
  const result = await pool.query<ReconciliationRunRow>(
    `INSERT INTO reconciliation_runs (provider, status, window_start, window_end)
     SELECT $1, 'RUNNING', now() - ($2 * interval '1 hour'), now()
     RETURNING *`,
    [params.provider, windowHours],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Reconciliation run insert returned no row');
  return toRunDto(row);
}

/**
 * Creates a scheduled run only when no run is already pending/running. A
 * transaction-scoped advisory lock keeps two API processes' schedulers from
 * inserting duplicate RUNNING runs at the same instant.
 */
export async function createScheduledReconciliationRun(
  pool: Pool,
  provider: string,
): Promise<ReconciliationRunDto | null> {
  return withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('turfbook_reconciliation_schedule'))`);
    const result = await client.query<ReconciliationRunRow>(
      `INSERT INTO reconciliation_runs (provider, status, window_start, window_end)
       SELECT $1, 'RUNNING', now() - ($2 * interval '1 hour'), now()
        WHERE NOT EXISTS (SELECT 1 FROM reconciliation_runs WHERE status = 'RUNNING')
       RETURNING *`,
      [provider, config.reconciliationWindowHours],
    );
    const row = result.rows[0];
    return row ? toRunDto(row) : null;
  });
}

export async function getReconciliationRun(pool: Pool, runId: string): Promise<ReconciliationRunDto> {
  const result = await pool.query<ReconciliationRunRow>('SELECT * FROM reconciliation_runs WHERE id = $1', [runId]);
  const row = result.rows[0];
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Reconciliation run not found.');
  return toRunDto(row);
}

// --- Reconciliation engine ---

interface PaymentScopeRow extends PaymentRow {
  reservation_status: 'HELD' | 'CONFIRMED' | 'BLOCKED' | 'EXPIRED' | 'CANCELLED';
  hold_expires_at: Date | null;
  reservation_start_at: Date;
  reservation_end_at: Date;
  turf_id: string;
}

interface RefundScopeRow extends RefundRow {
  provider_payment_id: string | null;
  reservation_id: string;
  payment_status: PaymentRow['status'];
}

interface CloseStaleResult {
  closed: boolean;
  needsStatusIssue: boolean;
  reason?: string;
  paymentStatus?: string;
  reservationStatus?: string;
  previousReservationStatus?: string;
  reservationExpired?: boolean;
}

function isReservationPayable(payment: PaymentScopeRow, dbNow: Date): boolean {
  return (
    payment.reservation_status === 'HELD' &&
    payment.hold_expires_at !== null &&
    payment.hold_expires_at.getTime() > dbNow.getTime() &&
    payment.reservation_start_at.getTime() > dbNow.getTime()
  );
}

/**
 * Closes an unpaid payment whose reservation can no longer be confirmed and
 * expires a stale HELD reservation if the expiry sweeper has not caught it yet.
 * Lock order matches every other release path: turf -> reservation -> payment.
 */
async function closeStaleUnpaidPayment(pool: Pool, paymentId: string): Promise<CloseStaleResult> {
  return withTransaction(pool, async (client) => {
    const reference = await client.query<{ reservation_id: string; turf_id: string }>(
      `SELECT p.reservation_id, r.turf_id
         FROM payments p
         JOIN reservations r ON r.id = p.reservation_id
        WHERE p.id = $1`,
      [paymentId],
    );
    const initial = reference.rows[0];
    if (!initial) return { closed: false, needsStatusIssue: false };

    // Lock order: turf -> reservation -> payment.
    await client.query('SELECT id FROM turfs WHERE id = $1 FOR UPDATE', [initial.turf_id]);
    const reservationResult = await client.query<{
      id: string;
      kind: 'BOOKING' | 'OWNER_BLOCK';
      status: 'HELD' | 'CONFIRMED' | 'BLOCKED' | 'EXPIRED' | 'CANCELLED';
      start_at: Date;
      end_at: Date;
      hold_expires_at: Date | null;
    }>(
      `SELECT id, kind, status, start_at, end_at, hold_expires_at
         FROM reservations
        WHERE id = $1 FOR UPDATE`,
      [initial.reservation_id],
    );
    const reservation = reservationResult.rows[0];
    const paymentResult = await client.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [
      paymentId,
    ]);
    const payment = paymentResult.rows[0];
    if (!reservation || !payment) return { closed: false, needsStatusIssue: false };
    if (payment.status !== 'CREATED' && payment.status !== 'PENDING') {
      return { closed: false, needsStatusIssue: false };
    }
    if (reservation.kind !== 'BOOKING') return { closed: false, needsStatusIssue: false };

    const nowResult = await client.query<{ db_now: Date }>('SELECT now() AS db_now');
    const dbNow = nowResult.rows[0]?.db_now;
    if (!dbNow) throw new Error('Database did not return now()');

    const startPassed = reservation.start_at.getTime() <= dbNow.getTime();
    const holdPassed = reservation.hold_expires_at === null || reservation.hold_expires_at.getTime() <= dbNow.getTime();

    if (reservation.status === 'CONFIRMED') {
      return {
        closed: false,
        needsStatusIssue: true,
        reason: 'confirmed_reservation_has_unpaid_payment',
        paymentStatus: payment.status,
        reservationStatus: reservation.status,
      };
    }
    if (reservation.status === 'HELD') {
      if (!startPassed && !holdPassed) return { closed: false, needsStatusIssue: false };
      await client.query(`UPDATE reservations SET status = 'EXPIRED', hold_expires_at = NULL WHERE id = $1`, [
        reservation.id,
      ]);
      await client.query(
        `UPDATE waitlist_entries
            SET status = 'EXPIRED'
          WHERE status = 'OFFERED' AND offer_reservation_id = $1`,
        [reservation.id],
      );
    } else if (reservation.status !== 'EXPIRED' && reservation.status !== 'CANCELLED') {
      return { closed: false, needsStatusIssue: false };
    }

    const closed = await client.query<PaymentRow>(
      `UPDATE payments
          SET status = 'CLOSED', closed_at = now()
        WHERE id = $1 AND status IN ('CREATED', 'PENDING')
        RETURNING *`,
      [payment.id],
    );
    if ((closed.rowCount ?? 0) === 0) return { closed: false, needsStatusIssue: false };

    await releaseSlotAndOfferNextInTx(client, {
      turfId: initial.turf_id,
      startAt: reservation.start_at,
      endAt: reservation.end_at,
    });

    return {
      closed: true,
      needsStatusIssue: false,
      paymentStatus: payment.status,
      previousReservationStatus: reservation.status,
      reservationStatus: reservation.status === 'HELD' ? 'EXPIRED' : reservation.status,
      reservationExpired: reservation.status === 'HELD',
    };
  });
}

async function executeReconciliationRun(
  pool: Pool,
  gateway: PaymentGateway,
  run: ReconciliationRunRow,
): Promise<ReconciliationRunDto> {
  const runId = run.id;
  const issueIds = new Set<string>();

  const recordIssue = async (
    type: ReconciliationIssueType,
    providerRef: string,
    details: Record<string, unknown>,
    links: { paymentId?: string | null; refundId?: string | null } = {},
  ): Promise<void> => {
    const opened = await openReconciliationIssue(pool, {
      runId,
      type,
      providerRef,
      paymentId: links.paymentId ?? null,
      refundId: links.refundId ?? null,
      details,
    });
    issueIds.add(opened.id);
  };

  // First let normal hold expiry close expired unpaid orders and release slots,
  // then retry any verified webhook events left unprocessed by an earlier error.
  await sweepExpiredHolds(pool, { limit: 500 });
  const webhookRetry = await retryUnprocessedWebhookEvents(pool, gateway, 50);
  if (webhookRetry.attempted > 0) {
    logger.info('reconciliation.webhook_retry', { runId, ...webhookRetry });
  }

  const dbNowResult = await pool.query<{ db_now: Date }>('SELECT now() AS db_now');
  const dbNow = dbNowResult.rows[0]?.db_now;
  if (!dbNow) throw new Error('Database did not return now()');

  const range = { from: run.window_start, to: run.window_end };
  const [gatewayPayments, gatewayRefunds] = await Promise.all([
    gateway.listPayments(range),
    gateway.listRefunds(range),
  ]);

  const localPaymentsResult = await pool.query<PaymentScopeRow>(
    `SELECT p.*, r.status AS reservation_status, r.hold_expires_at,
            r.start_at AS reservation_start_at, r.end_at AS reservation_end_at, r.turf_id
       FROM payments p
       JOIN reservations r ON r.id = p.reservation_id
      WHERE (p.created_at >= $1 AND p.created_at <= $2)
         OR p.status IN ('CREATED', 'PENDING')
      ORDER BY p.created_at, p.id`,
    [run.window_start, run.window_end],
  );
  const localPayments = localPaymentsResult.rows;

  const localRefundsResult = await pool.query<RefundScopeRow>(
    `SELECT r.*, p.provider_payment_id, p.reservation_id, p.status AS payment_status
       FROM refunds r
       JOIN payments p ON p.id = r.payment_id
      WHERE (r.created_at >= $1 AND r.created_at <= $2)
         OR r.status IN ('PENDING', 'PROCESSING')
      ORDER BY r.created_at, r.id`,
    [run.window_start, run.window_end],
  );
  const localRefunds = localRefundsResult.rows;

  const localPaymentByProviderPaymentId = new Map<string, PaymentScopeRow>();
  const localPaymentByOrderId = new Map<string, PaymentScopeRow>();
  for (const payment of localPayments) {
    if (payment.provider_payment_id) localPaymentByProviderPaymentId.set(payment.provider_payment_id, payment);
    if (payment.provider_order_id) localPaymentByOrderId.set(payment.provider_order_id, payment);
  }
  const localRefundByProviderRefundId = new Map<string, RefundScopeRow>();
  for (const refund of localRefunds) {
    if (refund.provider_refund_id) localRefundByProviderRefundId.set(refund.provider_refund_id, refund);
  }
  const gatewayPaymentsById = new Map(gatewayPayments.map((payment) => [payment.id, payment]));
  const gatewayRefundsById = new Map(gatewayRefunds.map((refund) => [refund.id, refund]));

  const handledGatewayPaymentIds = new Set<string>();
  const handledGatewayRefundIds = new Set<string>();
  let gatewayOnlyPayments = 0;
  let gatewayOnlyRefunds = 0;

  const applyGatewayCapture = async (gatewayPayment: GatewayPayment, fallbackOrderId?: string | null): Promise<void> => {
    const orderId = gatewayPayment.orderId ?? fallbackOrderId ?? '';
    const result = await applyCapture(pool, {
      orderId,
      providerPaymentId: gatewayPayment.id,
      gatewayPayment,
      source: 'reconciliation',
      reconciliationRunId: runId,
    });
    if (result.issueId) issueIds.add(result.issueId);
  };

  const loadLocalPaymentFromLedger = async (
    providerPaymentId: string,
    orderId: string | null,
  ): Promise<PaymentScopeRow | undefined> => {
    // The gateway window is based on payment/refund creation time, while a local
    // row may have been created just before the window opened. Look it up before
    // treating a gateway record as missing from our ledger.
    const result = await pool.query<PaymentScopeRow>(
      `SELECT p.*, r.status AS reservation_status, r.hold_expires_at,
              r.start_at AS reservation_start_at, r.end_at AS reservation_end_at, r.turf_id
         FROM payments p
         JOIN reservations r ON r.id = p.reservation_id
        WHERE p.provider_payment_id = $1
           OR ($2::text IS NOT NULL AND p.provider_order_id = $2)
        ORDER BY (p.provider_payment_id = $1) DESC
        LIMIT 1`,
      [providerPaymentId, orderId],
    );
    const found = result.rows[0];
    if (!found) return undefined;
    if (found.provider_payment_id) localPaymentByProviderPaymentId.set(found.provider_payment_id, found);
    if (found.provider_order_id) localPaymentByOrderId.set(found.provider_order_id, found);
    return found;
  };

  const handleGatewayPayment = async (gatewayPayment: GatewayPayment): Promise<void> => {
    if (handledGatewayPaymentIds.has(gatewayPayment.id)) return;
    handledGatewayPaymentIds.add(gatewayPayment.id);

    const local =
      localPaymentByProviderPaymentId.get(gatewayPayment.id) ??
      (gatewayPayment.orderId ? localPaymentByOrderId.get(gatewayPayment.orderId) : undefined) ??
      (await loadLocalPaymentFromLedger(gatewayPayment.id, gatewayPayment.orderId ?? null));

    if (!local) {
      gatewayOnlyPayments += 1;
      await recordIssue('MISSING_LOCAL_PAYMENT', gatewayPayment.id, {
        reason: 'gateway_payment_not_in_local_ledger',
        gatewayOrderId: gatewayPayment.orderId,
        amountMinor: gatewayPayment.amountMinor,
        currency: gatewayPayment.currency,
        gatewayStatus: gatewayPayment.status,
        gatewayCreatedAt: toIso(gatewayPayment.createdAt),
        gatewayCapturedAt: gatewayPayment.capturedAt ? toIso(gatewayPayment.capturedAt) : null,
      });
      return;
    }

    if (
      local.provider_payment_id === gatewayPayment.id &&
      (local.status === 'PAID' || local.status === 'UNALLOCATED')
    ) {
      if (gatewayPayment.status !== 'captured') {
        await recordIssue(
          'PAYMENT_STATUS_MISMATCH',
          gatewayPayment.id,
          {
            reason: 'gateway_payment_not_captured_but_local_finalized',
            paymentId: local.id,
            bookingId: local.reservation_id,
            localStatus: local.status,
            gatewayStatus: gatewayPayment.status,
            gatewayOrderId: gatewayPayment.orderId,
          },
          { paymentId: local.id },
        );
      }
      if (gatewayPayment.orderId !== local.provider_order_id) {
        await recordIssue(
          'PAYMENT_STATUS_MISMATCH',
          gatewayPayment.id,
          {
            reason: 'gateway_order_id_mismatch',
            paymentId: local.id,
            localOrderId: local.provider_order_id,
            gatewayOrderId: gatewayPayment.orderId,
            localStatus: local.status,
            gatewayStatus: gatewayPayment.status,
          },
          { paymentId: local.id },
        );
      }
      if (gatewayPayment.amountMinor !== local.amount_minor || gatewayPayment.currency !== local.currency) {
        await recordIssue(
          'AMOUNT_MISMATCH',
          gatewayPayment.id,
          {
            reason: 'gateway_payment_amount_or_currency_mismatch',
            paymentId: local.id,
            bookingId: local.reservation_id,
            localAmountMinor: local.amount_minor,
            gatewayAmountMinor: gatewayPayment.amountMinor,
            localCurrency: local.currency,
            gatewayCurrency: gatewayPayment.currency,
            localStatus: local.status,
            gatewayStatus: gatewayPayment.status,
          },
          { paymentId: local.id },
        );
      }
      return;
    }

    if (local.provider_payment_id && local.provider_payment_id !== gatewayPayment.id) {
      // A second gateway payment against an already-captured order. Only a
      // capture needs action; applyCapture records the duplicate-capture issue
      // without changing the booking.
      if (gatewayPayment.status === 'captured') {
        await applyGatewayCapture(gatewayPayment, local.provider_order_id);
      }
      return;
    }

    if (gatewayPayment.status === 'captured') {
      await applyGatewayCapture(gatewayPayment, local.provider_order_id);
      return;
    }

    if (gatewayPayment.amountMinor !== local.amount_minor || gatewayPayment.currency !== local.currency) {
      await recordIssue(
        'AMOUNT_MISMATCH',
        gatewayPayment.id,
        {
          reason: 'gateway_payment_amount_or_currency_mismatch',
          paymentId: local.id,
          bookingId: local.reservation_id,
          localAmountMinor: local.amount_minor,
          gatewayAmountMinor: gatewayPayment.amountMinor,
          localCurrency: local.currency,
          gatewayCurrency: gatewayPayment.currency,
          localStatus: local.status,
          gatewayStatus: gatewayPayment.status,
        },
        { paymentId: local.id },
      );
    }
  };

  // --- Local payments: verify captures and close stale unpaid orders ---
  for (const local of localPayments) {
    if (local.status === 'PAID' || local.status === 'UNALLOCATED') {
      if (!local.provider_payment_id) continue; // schema forbids this; guard only
      const inWindow = gatewayPaymentsById.get(local.provider_payment_id);
      if (inWindow) {
        await handleGatewayPayment(inWindow);
      } else {
        try {
          const fetched = await gateway.fetchPayment(local.provider_payment_id);
          await handleGatewayPayment(fetched);
        } catch (error) {
          if (isGatewayError(error) && error.notFound) {
            await recordIssue(
              'PAYMENT_STATUS_MISMATCH',
              local.provider_payment_id,
              {
                reason: 'local_captured_payment_missing_at_gateway',
                paymentId: local.id,
                bookingId: local.reservation_id,
                providerOrderId: local.provider_order_id,
                localStatus: local.status,
                localAmountMinor: local.amount_minor,
              },
              { paymentId: local.id },
            );
          } else {
            throw error;
          }
        }
      }
      continue;
    }

    if (local.status === 'PENDING' && local.provider_order_id) {
      let orderPayments: GatewayPayment[] = [];
      let orderMissingAtGateway = false;
      try {
        orderPayments = await gateway.listOrderPayments(local.provider_order_id);
      } catch (error) {
        if (isGatewayError(error) && error.notFound) {
          orderMissingAtGateway = true;
          orderPayments = [];
        } else {
          throw error;
        }
      }

      let hasGatewayCapture = false;
      for (const gatewayPayment of orderPayments) {
        if (gatewayPayment.status === 'captured') hasGatewayCapture = true;
        await handleGatewayPayment(gatewayPayment);
      }

      if (hasGatewayCapture) continue;

      if (orderMissingAtGateway) {
        await recordIssue(
          'PAYMENT_STATUS_MISMATCH',
          local.provider_order_id,
          {
            reason: 'gateway_order_missing_for_pending_payment',
            paymentId: local.id,
            bookingId: local.reservation_id,
            providerOrderId: local.provider_order_id,
            localStatus: local.status,
          },
          { paymentId: local.id },
        );
      }

      if (!isReservationPayable(local, dbNow)) {
        const closed = await closeStaleUnpaidPayment(pool, local.id);
        if (closed.closed) {
          await recordIssue(
            'STALE_PENDING',
            local.provider_order_id,
            {
              reason: 'unpaid_order_closed_during_reconciliation',
              paymentId: local.id,
              bookingId: local.reservation_id,
              previousPaymentStatus: closed.paymentStatus,
              previousReservationStatus: closed.previousReservationStatus,
              reservationStatus: closed.reservationStatus,
              reservationExpired: closed.reservationExpired,
            },
            { paymentId: local.id },
          );
        } else if (closed.needsStatusIssue) {
          await recordIssue(
            'PAYMENT_STATUS_MISMATCH',
            local.provider_order_id,
            {
              reason: closed.reason ?? 'unpaid_payment_in_conflicting_state',
              paymentId: local.id,
              bookingId: local.reservation_id,
              paymentStatus: closed.paymentStatus,
              reservationStatus: closed.reservationStatus,
            },
            { paymentId: local.id },
          );
        }
      }
      continue;
    }

    if (local.status === 'CREATED') {
      if (!isReservationPayable(local, dbNow)) {
        const closed = await closeStaleUnpaidPayment(pool, local.id);
        if (closed.closed) {
          await recordIssue(
            'STALE_PENDING',
            `payment:${local.id}`,
            {
              reason: 'unpaid_payment_closed_during_reconciliation',
              paymentId: local.id,
              bookingId: local.reservation_id,
              previousPaymentStatus: closed.paymentStatus,
              previousReservationStatus: closed.previousReservationStatus,
              reservationStatus: closed.reservationStatus,
              reservationExpired: closed.reservationExpired,
            },
            { paymentId: local.id },
          );
        } else if (closed.needsStatusIssue) {
          await recordIssue(
            'PAYMENT_STATUS_MISMATCH',
            `payment:${local.id}`,
            {
              reason: closed.reason ?? 'unpaid_payment_in_conflicting_state',
              paymentId: local.id,
              bookingId: local.reservation_id,
              paymentStatus: closed.paymentStatus,
              reservationStatus: closed.reservationStatus,
            },
            { paymentId: local.id },
          );
        }
      }
      continue;
    }
  }

  // Any gateway payment in the window not handled above is either matched to a
  // local CLOSED/other payment or exists only at the gateway.
  for (const gatewayPayment of gatewayPayments) {
    await handleGatewayPayment(gatewayPayment);
  }

  // --- Refunds ---
  const findLocalRefundForGateway = async (
    gatewayRefund: GatewayRefund,
  ): Promise<{ local: RefundScopeRow | null; ambiguousIds?: string[] }> => {
    const byProviderId = localRefundByProviderRefundId.get(gatewayRefund.id);
    if (byProviderId) return { local: byProviderId };

    const directByProviderId = await pool.query<RefundScopeRow>(
      `SELECT r.*, p.provider_payment_id, p.reservation_id, p.status AS payment_status
         FROM refunds r
         JOIN payments p ON p.id = r.payment_id
        WHERE r.provider_refund_id = $1`,
      [gatewayRefund.id],
    );
    if (directByProviderId.rows[0]) return { local: directByProviderId.rows[0] };

    const noteRefundId = gatewayRefund.notes.refundId;
    if (noteRefundId && UUID_PATTERN.test(noteRefundId)) {
      const byNote = await pool.query<RefundScopeRow>(
        `SELECT r.*, p.provider_payment_id, p.reservation_id, p.status AS payment_status
           FROM refunds r
           JOIN payments p ON p.id = r.payment_id
          WHERE r.id = $1`,
        [noteRefundId],
      );
      if (byNote.rows[0]) return { local: byNote.rows[0] };
    }

    const paymentResult = await pool.query<{ id: string }>('SELECT id FROM payments WHERE provider_payment_id = $1', [
      gatewayRefund.paymentId,
    ]);
    const localPaymentId = paymentResult.rows[0]?.id;
    if (localPaymentId) {
      const candidates = await pool.query<RefundScopeRow>(
        `SELECT r.*, p.provider_payment_id, p.reservation_id, p.status AS payment_status
           FROM refunds r
           JOIN payments p ON p.id = r.payment_id
          WHERE r.payment_id = $1
            AND r.status IN ('PENDING', 'PROCESSING')
            AND r.amount_minor = $2
            AND r.currency = $3
            AND (r.provider_refund_id IS NULL OR r.provider_refund_id = $4)
          ORDER BY r.created_at, r.id
          LIMIT 2`,
        [localPaymentId, gatewayRefund.amountMinor, gatewayRefund.currency, gatewayRefund.id],
      );
      if (candidates.rows.length === 1 && candidates.rows[0]) return { local: candidates.rows[0] };
      if (candidates.rows.length > 1) return { local: null, ambiguousIds: candidates.rows.map((row) => row.id) };
    }
    return { local: null };
  };

  const handleGatewayRefund = async (gatewayRefund: GatewayRefund): Promise<void> => {
    if (handledGatewayRefundIds.has(gatewayRefund.id)) return;
    handledGatewayRefundIds.add(gatewayRefund.id);

    const match = await findLocalRefundForGateway(gatewayRefund);
    if (!match.local) {
      if (match.ambiguousIds && match.ambiguousIds.length > 1) {
        await recordIssue('REFUND_STATUS_MISMATCH', gatewayRefund.id, {
          reason: 'ambiguous_local_refund_candidates',
          providerRefundId: gatewayRefund.id,
          gatewayPaymentId: gatewayRefund.paymentId,
          gatewayAmountMinor: gatewayRefund.amountMinor,
          gatewayCurrency: gatewayRefund.currency,
          gatewayStatus: gatewayRefund.status,
          candidateRefundIds: match.ambiguousIds,
          notes: gatewayRefund.notes,
        });
      } else {
        gatewayOnlyRefunds += 1;
        await recordIssue('MISSING_LOCAL_REFUND', gatewayRefund.id, {
          reason: 'gateway_refund_not_in_local_ledger',
          providerRefundId: gatewayRefund.id,
          gatewayPaymentId: gatewayRefund.paymentId,
          gatewayAmountMinor: gatewayRefund.amountMinor,
          gatewayCurrency: gatewayRefund.currency,
          gatewayStatus: gatewayRefund.status,
          gatewayCreatedAt: toIso(gatewayRefund.createdAt),
          notes: gatewayRefund.notes,
        });
      }
      return;
    }

    const local = match.local;
    if (
      local.provider_payment_id !== gatewayRefund.paymentId ||
      local.amount_minor !== gatewayRefund.amountMinor ||
      local.currency !== gatewayRefund.currency
    ) {
      await recordIssue(
        'REFUND_STATUS_MISMATCH',
        gatewayRefund.id,
        {
          reason: 'gateway_refund_does_not_match_local_refund',
          providerRefundId: gatewayRefund.id,
          localRefundId: local.id,
          localPaymentProviderId: local.provider_payment_id,
          localAmountMinor: local.amount_minor,
          localCurrency: local.currency,
          localStatus: local.status,
          gatewayPaymentId: gatewayRefund.paymentId,
          gatewayAmountMinor: gatewayRefund.amountMinor,
          gatewayCurrency: gatewayRefund.currency,
          gatewayStatus: gatewayRefund.status,
        },
        { paymentId: local.payment_id, refundId: local.id },
      );
      return;
    }

    const normalized = normalizeGatewayRefundStatus(gatewayRefund.status);
    const result = await withTransaction(pool, (client) =>
      applyGatewayRefundStateInTx(client, {
        refundId: local.id,
        providerRefundId: gatewayRefund.id,
        status: normalized,
        processedAt: normalized === 'processed' ? gatewayRefund.processedAt ?? new Date() : null,
        errorDescription: normalized === 'failed' ? gatewayRefund.errorDescription ?? gatewayRefund.status : null,
        source: 'reconciliation',
        extraDetails: {
          gatewayStatus: gatewayRefund.status,
          gatewayPaymentId: gatewayRefund.paymentId,
        },
        runId,
      }),
    );
    if (result?.issueId) issueIds.add(result.issueId);
    if (result && !result.mismatch) {
      localRefundByProviderRefundId.set(gatewayRefund.id, local);
    }
  };

  for (const local of localRefunds) {
    if (local.provider_refund_id) {
      const inWindow = gatewayRefundsById.get(local.provider_refund_id);
      if (inWindow) {
        await handleGatewayRefund(inWindow);
      } else {
        try {
          const fetched = await gateway.fetchRefund(local.provider_refund_id);
          await handleGatewayRefund(fetched);
        } catch (error) {
          if (isGatewayError(error) && error.notFound) {
            await recordIssue(
              'REFUND_STATUS_MISMATCH',
              local.provider_refund_id,
              {
                reason: 'local_refund_missing_at_gateway',
                refundId: local.id,
                paymentId: local.payment_id,
                bookingId: local.reservation_id,
                providerPaymentId: local.provider_payment_id,
                localStatus: local.status,
                localAmountMinor: local.amount_minor,
              },
              { paymentId: local.payment_id, refundId: local.id },
            );
          } else {
            throw error;
          }
        }
      }
      continue;
    }

    if (local.status === 'PENDING' || local.status === 'PROCESSING') {
      if (local.status === 'PROCESSING' && local.provider_payment_id) {
        try {
          const paymentRefunds = await gateway.listPaymentRefunds(local.provider_payment_id);
          for (const gatewayRefund of paymentRefunds) {
            await handleGatewayRefund(gatewayRefund);
          }
        } catch (error) {
          if (isGatewayError(error) && error.notFound) {
            await recordIssue(
              'REFUND_STATUS_MISMATCH',
              `local:${local.id}`,
              {
                reason: 'provider_payment_missing_at_gateway_for_processing_refund',
                refundId: local.id,
                paymentId: local.payment_id,
                bookingId: local.reservation_id,
                providerPaymentId: local.provider_payment_id,
                localStatus: local.status,
              },
              { paymentId: local.payment_id, refundId: local.id },
            );
          } else {
            throw error;
          }
        }
      }

      if (dbNow.getTime() - local.created_at.getTime() > STALE_PENDING_REFUND_MS) {
        const fresh = await pool.query<{ status: string; provider_refund_id: string | null }>(
          'SELECT status, provider_refund_id FROM refunds WHERE id = $1',
          [local.id],
        );
        const current = fresh.rows[0];
        if (
          current &&
          (current.status === 'PENDING' || current.status === 'PROCESSING') &&
          current.provider_refund_id === null
        ) {
          await recordIssue(
            'STALE_PENDING',
            `refund:${local.id}`,
            {
              reason: 'refund_without_provider_id',
              refundId: local.id,
              paymentId: local.payment_id,
              bookingId: local.reservation_id,
              providerPaymentId: local.provider_payment_id,
              localStatus: current.status,
              amountMinor: local.amount_minor,
              createdAt: toIso(local.created_at),
            },
            { paymentId: local.payment_id, refundId: local.id },
          );
        }
      }
    }
  }

  for (const gatewayRefund of gatewayRefunds) {
    await handleGatewayRefund(gatewayRefund);
  }

  const paymentsChecked = localPayments.length + gatewayOnlyPayments;
  const refundsChecked = localRefunds.length + gatewayOnlyRefunds;

  const completed = await pool.query<ReconciliationRunRow>(
    `UPDATE reconciliation_runs
        SET status = 'COMPLETED',
            finished_at = now(),
            payments_checked = $2,
            refunds_checked = $3,
            issues_found = $4,
            error_message = NULL
      WHERE id = $1
      RETURNING *`,
    [runId, paymentsChecked, refundsChecked, issueIds.size],
  );
  const row = completed.rows[0];
  if (!row) throw new Error('Reconciliation run completion returned no row');
  return toRunDto(row);
}

/**
 * Processes one RUNNING reconciliation run. A session advisory lock keyed by the
 * run id ensures two API processes cannot execute the same run concurrently;
 * no database row locks are held while calling the gateway.
 */
export async function processReconciliationRun(
  pool: Pool,
  gateway: PaymentGateway,
  runId: string,
): Promise<ReconciliationRunDto | null> {
  const lockClient = await pool.connect();
  let locked = false;
  try {
    const lockResult = await lockClient.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(hashtext('turfbook_reconciliation_run'), hashtext($1::text)) AS locked`,
      [runId],
    );
    locked = lockResult.rows[0]?.locked === true;
    if (!locked) return null;

    const existingResult = await pool.query<ReconciliationRunRow>('SELECT * FROM reconciliation_runs WHERE id = $1', [
      runId,
    ]);
    const existing = existingResult.rows[0];
    if (!existing) return null;
    if (existing.status !== 'RUNNING') return toRunDto(existing);

    try {
      return await executeReconciliationRun(pool, gateway, existing);
    } catch (error) {
      const message = describeError(error);
      logger.error('reconciliation.run_failed', { runId, error: message });
      const failed = await pool.query<ReconciliationRunRow>(
        `UPDATE reconciliation_runs
            SET status = 'FAILED', finished_at = now(), error_message = $2
          WHERE id = $1
          RETURNING *`,
        [runId, message],
      );
      const row = failed.rows[0];
      return row ? toRunDto(row) : null;
    }
  } finally {
    if (locked) {
      try {
        await lockClient.query(
          `SELECT pg_advisory_unlock(hashtext('turfbook_reconciliation_run'), hashtext($1::text))`,
          [runId],
        );
      } catch (error) {
        logger.warn('reconciliation.unlock_failed', { runId, error: describeError(error) });
      }
    }
    lockClient.release();
  }
}

export async function processPendingReconciliationRuns(
  pool: Pool,
  gateway: PaymentGateway,
  options: { limit?: number } = {},
): Promise<ReconciliationRunDto[]> {
  const limit = options.limit ?? 10;
  const pending = await pool.query<{ id: string }>(
    `SELECT id FROM reconciliation_runs
      WHERE status = 'RUNNING'
      ORDER BY started_at, id
      LIMIT $1`,
    [limit],
  );
  const processed: ReconciliationRunDto[] = [];
  for (const row of pending.rows) {
    const result = await processReconciliationRun(pool, gateway, row.id);
    if (result) processed.push(result);
  }
  return processed;
}

// --- Admin issue endpoints ---

export async function listReconciliationIssues(
  pool: Pool,
  query: ReconciliationIssuesQuery,
): Promise<{ items: ReconciliationIssueDto[]; pagination: PaginationDto }> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (query.status !== undefined) {
    params.push(query.status);
    conditions.push(`status = $${params.length}::reconciliation_issue_status`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countResult = await pool.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM reconciliation_issues ${where}`,
    params,
  );
  const total = Number(countResult.rows[0]?.total ?? 0);

  const offset = (query.page - 1) * query.limit;
  const rows = await pool.query<ReconciliationIssueRow>(
    `SELECT id, run_id, type, provider_ref, payment_id, refund_id, status, details,
            resolution_note, resolved_by_user_id, resolved_at, created_at, updated_at
       FROM reconciliation_issues
       ${where}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, query.limit, offset],
  );

  return {
    items: rows.rows.map(toIssueDto),
    pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
  };
}

export async function resolveReconciliationIssue(
  pool: Pool,
  params: {
    issueId: string;
    actor: AuthUser;
    input: ResolveReconciliationIssueInput;
    meta: RequestMeta;
  },
): Promise<ReconciliationIssueDto> {
  const { issueId, actor, input, meta } = params;
  return withTransaction(pool, async (client) => {
    const existingResult = await client.query<ReconciliationIssueRow>(
      `SELECT id, run_id, type, provider_ref, payment_id, refund_id, status, details,
              resolution_note, resolved_by_user_id, resolved_at, created_at, updated_at
         FROM reconciliation_issues
        WHERE id = $1
        FOR UPDATE`,
      [issueId],
    );
    const existing = existingResult.rows[0];
    if (!existing) throw new AppError(404, 'NOT_FOUND', 'Reconciliation issue not found.');
    if (existing.status !== 'OPEN') {
      throw new AppError(409, 'ALREADY_PROCESSED', 'This reconciliation issue has already been closed.', {
        details: { issueId, status: existing.status },
      });
    }

    const updatedResult = await client.query<ReconciliationIssueRow>(
      `UPDATE reconciliation_issues
          SET status = $2::reconciliation_issue_status,
              resolution_note = $3,
              resolved_by_user_id = $4,
              resolved_at = now()
        WHERE id = $1
        RETURNING id, run_id, type, provider_ref, payment_id, refund_id, status, details,
                  resolution_note, resolved_by_user_id, resolved_at, created_at, updated_at`,
      [issueId, input.status, input.note ?? null, actor.id],
    );
    const updated = updatedResult.rows[0];
    if (!updated) throw new Error('Reconciliation issue update returned no row');

    await writeAudit(client, {
      actorUserId: actor.id,
      actorRole: actor.role,
      action: 'reconciliation_issue.resolved',
      entityType: 'reconciliation_issue',
      entityId: issueId,
      metadata: {
        issueId,
        type: existing.type,
        providerRef: existing.provider_ref,
        previousStatus: existing.status,
        status: input.status,
        note: input.note ?? null,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    return toIssueDto(updated);
  });
}

/**
 * Admin retry of a FAILED refund: creates a brand-new PENDING refund row for
 * the same payment, amount and reason with a fresh idempotency key. The old
 * failed row stays FAILED for audit/history. Locks payment then refund, and
 * refuses to exceed the captured payment amount.
 */
export async function retryFailedRefund(
  pool: Pool,
  params: { refundId: string; actor: AuthUser; meta: RequestMeta },
): Promise<RefundDto> {
  const { refundId, actor, meta } = params;
  return withTransaction(pool, async (client) => {
    const reference = await client.query<{ payment_id: string }>('SELECT payment_id FROM refunds WHERE id = $1', [
      refundId,
    ]);
    const paymentId = reference.rows[0]?.payment_id;
    if (!paymentId) throw new AppError(404, 'NOT_FOUND', 'Refund not found.');

    // Lock order: payment, then refund (matching every refund state transition).
    const paymentResult = await client.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
    const payment = paymentResult.rows[0];
    const refundResult = await client.query<RefundRow>(
      `SELECT ${REFUND_SELECT_COLUMNS} FROM refunds WHERE id = $1 FOR UPDATE`,
      [refundId],
    );
    const failedRefund = refundResult.rows[0];
    if (!payment || !failedRefund || failedRefund.payment_id !== payment.id) {
      throw new AppError(404, 'NOT_FOUND', 'Refund not found.');
    }
    if (failedRefund.status !== 'FAILED') {
      throw new AppError(422, 'REFUND_NOT_RETRYABLE', 'Only failed refunds can be retried.', {
        details: { refundId, status: failedRefund.status },
      });
    }

    const idempotencyKey = `retry_${failedRefund.id}_${randomUUID()}`;
    const { refund } = await createRefundObligationInTx(client, {
      payment,
      amountMinor: failedRefund.amount_minor,
      reason: failedRefund.reason,
      idempotencyKey,
      note: `Admin retry of failed refund ${failedRefund.id}.`,
      requestedByUserId: actor.id,
    });

    await writeAudit(client, {
      actorUserId: actor.id,
      actorRole: actor.role,
      action: 'refund.retry_requested',
      entityType: 'refund',
      entityId: refund.id,
      metadata: {
        refundId: refund.id,
        previousRefundId: failedRefund.id,
        paymentId: payment.id,
        bookingId: payment.reservation_id,
        amountMinor: refund.amount_minor,
        reason: refund.reason,
        status: refund.status,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    return refundDtoPublic(refund);
  });
}
