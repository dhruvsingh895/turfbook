import type { Pool } from 'pg';
import { withTransaction } from '../db/pool';
import { logger } from '../logger';
import { isGatewayError, type GatewayRefund, type PaymentGateway } from './payment-gateway';
import { openReconciliationIssue } from './reconciliation-issues';
import {
  applyGatewayRefundStateInTx,
  markRefundFailedInTx,
  normalizeGatewayRefundStatus,
  REFUND_SELECT_COLUMNS,
  type PaymentRow,
  type RefundRow,
} from './refunds.service';

export interface RefundExecutorResult {
  attempted: number;
  succeeded: number;
  pending: number;
  failed: number;
  unknown: number;
}

interface ClaimedRefund {
  refundId: string;
  localPaymentId: string;
  providerPaymentId: string;
  amountMinor: number;
  currency: 'INR';
  idempotencyKey: string;
  notes: Record<string, string>;
}

type ClaimOutcome =
  | { kind: 'skip' }
  | { kind: 'failed'; refundId: string }
  | { kind: 'ready'; claimed: ClaimedRefund };

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 1000);
  return String(error).slice(0, 1000);
}

/**
 * Marks one refund PROCESSING before the HTTP call and returns everything the
 * gateway needs. The payment row is locked first, then the refund row, matching
 * every other payment/refund transition in the system. No lock is held while
 * calling the gateway.
 */
async function claimRefundForGateway(pool: Pool, refundId: string): Promise<ClaimOutcome> {
  return withTransaction(pool, async (client) => {
    const initial = await client.query<{ payment_id: string }>('SELECT payment_id FROM refunds WHERE id = $1', [
      refundId,
    ]);
    const paymentId = initial.rows[0]?.payment_id;
    if (!paymentId) return { kind: 'skip' };

    // Lock order: payment, then refund.
    const paymentResult = await client.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [
      paymentId,
    ]);
    const payment = paymentResult.rows[0];
    const refundResult = await client.query<RefundRow>(
      `SELECT ${REFUND_SELECT_COLUMNS} FROM refunds WHERE id = $1 FOR UPDATE`,
      [refundId],
    );
    const refund = refundResult.rows[0];
    if (!payment || !refund || refund.payment_id !== payment.id) return { kind: 'skip' };

    if (refund.status === 'SUCCEEDED' || refund.status === 'FAILED') return { kind: 'skip' };
    if (refund.status === 'PROCESSING' && refund.provider_refund_id !== null) return { kind: 'skip' };

    if (!payment.provider_payment_id) {
      const failed = await markRefundFailedInTx(client, {
        refundId: refund.id,
        providerRefundId: null,
        errorDescription: 'Cannot refund a payment that has no captured gateway payment id.',
        source: 'executor',
        extraDetails: { phase: 'claim' },
      });
      if (failed) return { kind: 'failed', refundId: refund.id };
      return { kind: 'skip' };
    }

    if (refund.status === 'PENDING') {
      await client.query(
        `UPDATE refunds
            SET status = 'PROCESSING', last_error = NULL
          WHERE id = $1 AND status = 'PENDING'`,
        [refund.id],
      );
    }

    return {
      kind: 'ready',
      claimed: {
        refundId: refund.id,
        localPaymentId: payment.id,
        providerPaymentId: payment.provider_payment_id,
        amountMinor: refund.amount_minor,
        currency: refund.currency,
        idempotencyKey: refund.idempotency_key,
        notes: {
          refundId: refund.id,
          paymentId: payment.id,
          bookingId: payment.reservation_id,
          reason: refund.reason,
        },
      },
    };
  });
}

function gatewayRefundMatches(claimed: ClaimedRefund, refund: GatewayRefund): boolean {
  return (
    typeof refund.id === 'string' &&
    refund.id.length > 0 &&
    refund.paymentId === claimed.providerPaymentId &&
    refund.amountMinor === claimed.amountMinor &&
    refund.currency === claimed.currency
  );
}

async function applyUnknownOutcome(pool: Pool, refundId: string, message: string): Promise<void> {
  await pool.query(
    `UPDATE refunds
        SET last_error = $2
      WHERE id = $1
        AND status = 'PROCESSING'
        AND provider_refund_id IS NULL`,
    [refundId, message.slice(0, 1000)],
  );
}

async function recordGatewayResponseMismatch(pool: Pool, claimed: ClaimedRefund, refund: GatewayRefund): Promise<void> {
  await withTransaction(pool, async (client) => {
    await openReconciliationIssue(client, {
      type: 'REFUND_STATUS_MISMATCH',
      providerRef: refund.id || `local:${claimed.refundId}`,
      paymentId: claimed.localPaymentId,
      refundId: claimed.refundId,
      details: {
        reason: 'gateway_refund_response_does_not_match_local_refund',
        source: 'executor',
        localRefundId: claimed.refundId,
        localAmountMinor: claimed.amountMinor,
        localCurrency: claimed.currency,
        providerPaymentId: claimed.providerPaymentId,
        gatewayRefundId: refund.id,
        gatewayPaymentId: refund.paymentId,
        gatewayAmountMinor: refund.amountMinor,
        gatewayCurrency: refund.currency,
        gatewayStatus: refund.status,
      },
    });
  });
}

/**
 * Executes one refund:
 * - PENDING -> PROCESSING before the gateway call;
 * - gateway accepted -> PROCESSING with provider id (or SUCCEEDED/FAILED if final);
 * - definite gateway rejection -> FAILED + REFUND_FAILED issue + outbox/audit;
 * - timeout/unknown -> stays PROCESSING without a provider id and is retried with
 *   the same idempotency key on the next tick.
 */
async function executeRefund(pool: Pool, gateway: PaymentGateway, refundId: string): Promise<keyof RefundExecutorResult | null> {
  const claim = await claimRefundForGateway(pool, refundId);
  if (claim.kind === 'skip') return null;
  if (claim.kind === 'failed') return 'failed';

  const claimed = claim.claimed;
  let gatewayRefund: GatewayRefund;
  try {
    gatewayRefund = await gateway.createRefund({
      paymentId: claimed.providerPaymentId,
      amountMinor: claimed.amountMinor,
      currency: claimed.currency,
      idempotencyKey: claimed.idempotencyKey,
      notes: claimed.notes,
    });
  } catch (error) {
    if (isGatewayError(error) && error.definite) {
      await withTransaction(pool, (client) =>
        markRefundFailedInTx(client, {
          refundId: claimed.refundId,
          providerRefundId: null,
          errorDescription: error.message,
          source: 'executor',
          extraDetails: {
            phase: 'create',
            gatewayCode: error.gatewayCode,
            httpStatus: error.httpStatus,
          },
        }),
      );
      return 'failed';
    }
    const message = `Refund request outcome unknown; retrying with the same idempotency key. (${describeError(error)})`;
    await applyUnknownOutcome(pool, claimed.refundId, message);
    logger.warn('refund.executor_unknown_outcome', {
      refundId: claimed.refundId,
      error: describeError(error),
    });
    return 'unknown';
  }

  if (!gatewayRefundMatches(claimed, gatewayRefund)) {
    await recordGatewayResponseMismatch(pool, claimed, gatewayRefund);
    await applyUnknownOutcome(pool, claimed.refundId, 'Gateway refund response did not match the local refund.');
    logger.error('refund.executor_response_mismatch', {
      refundId: claimed.refundId,
      providerRefundId: gatewayRefund.id,
    });
    return 'unknown';
  }

  const normalized = normalizeGatewayRefundStatus(gatewayRefund.status);
  const result = await withTransaction(pool, (client) =>
    applyGatewayRefundStateInTx(client, {
      refundId: claimed.refundId,
      providerRefundId: gatewayRefund.id,
      status: normalized,
      processedAt: normalized === 'processed' ? gatewayRefund.processedAt ?? new Date() : null,
      errorDescription: normalized === 'failed' ? gatewayRefund.errorDescription ?? gatewayRefund.status : null,
      source: 'executor',
      extraDetails: { gatewayStatus: gatewayRefund.status, phase: 'create' },
    }),
  );
  if (!result || result.mismatch) return 'unknown';
  if (result.refund.status === 'SUCCEEDED') return 'succeeded';
  if (result.refund.status === 'FAILED') return 'failed';
  return 'pending';
}

/**
 * Polling entry point for the refund worker. Picks PENDING rows and retryable
 * PROCESSING rows that never received a provider refund id.
 */
export async function runRefundExecutor(
  pool: Pool,
  gateway: PaymentGateway,
  options: { limit?: number } = {},
): Promise<RefundExecutorResult> {
  const limit = options.limit ?? 50;
  const summary: RefundExecutorResult = { attempted: 0, succeeded: 0, pending: 0, failed: 0, unknown: 0 };

  const candidates = await pool.query<{ id: string }>(
    `SELECT id
       FROM refunds
      WHERE status = 'PENDING'
         OR (status = 'PROCESSING' AND provider_refund_id IS NULL)
      ORDER BY created_at, id
      LIMIT $1`,
    [limit],
  );

  for (const row of candidates.rows) {
    const outcome = await executeRefund(pool, gateway, row.id);
    if (!outcome) continue;
    summary.attempted += 1;
    summary[outcome] += 1;
  }
  return summary;
}
