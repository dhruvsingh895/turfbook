import type { PoolClient } from 'pg';
import { AppError } from '../http/errors';
import type { RefundDto, RefundStatus } from '../domain/types';
import { writeAudit } from './audit';
import { enqueueOutbox } from './outbox';
import { openReconciliationIssue } from './reconciliation-issues';
import { toIso } from './users';

export type RefundReason =
  | 'PLAYER_CANCELLED'
  | 'OWNER_CANCELLED'
  | 'LATE_PAYMENT'
  | 'DUPLICATE_PAYMENT'
  | 'ADMIN_ACTION';

export interface PaymentRow {
  id: string;
  reservation_id: string;
  provider: string;
  provider_order_id: string | null;
  provider_payment_id: string | null;
  amount_minor: number;
  currency: 'INR';
  status: 'CREATED' | 'PENDING' | 'PAID' | 'UNALLOCATED' | 'CLOSED';
  paid_at: Date | null;
  closed_at: Date | null;
  last_failure_code: string | null;
  last_failure_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface RefundRow {
  id: string;
  payment_id: string;
  amount_minor: number;
  currency: 'INR';
  reason: RefundReason;
  note: string | null;
  status: RefundStatus;
  idempotency_key: string;
  provider_refund_id: string | null;
  requested_by_user_id: string | null;
  processed_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export const REFUND_SELECT_COLUMNS = `
  id, payment_id, amount_minor, currency, reason, note, status, idempotency_key,
  provider_refund_id, requested_by_user_id, processed_at, last_error, created_at, updated_at
`;

export function toRefundDto(row: RefundRow, note?: string | null): RefundDto & { note: string | null } {
  return {
    id: row.id,
    amountMinor: row.amount_minor,
    status: row.status,
    reason: row.reason,
    processedAt: row.processed_at ? toIso(row.processed_at) : null,
    createdAt: toIso(row.created_at),
    note: note !== undefined ? note : row.note,
  };
}

export function refundDtoPublic(row: RefundRow): RefundDto {
  return {
    id: row.id,
    amountMinor: row.amount_minor,
    status: row.status,
    reason: row.reason,
    processedAt: row.processed_at ? toIso(row.processed_at) : null,
    createdAt: toIso(row.created_at),
  };
}

export interface CreateRefundObligationInput {
  payment: PaymentRow;
  amountMinor: number;
  reason: RefundReason;
  idempotencyKey: string;
  note?: string | null;
  requestedByUserId?: string | null;
}

/**
 * Creates a full-refund obligation for a captured payment. The caller must
 * already hold `FOR UPDATE` on the payment row, which serializes every refund
 * creation/retry for that payment and keeps the non-failed refund sum invariant.
 * Repeating the same idempotency key returns the existing row.
 */
export async function createRefundObligationInTx(
  client: PoolClient,
  input: CreateRefundObligationInput,
): Promise<{ refund: RefundRow; created: boolean }> {
  const existing = await client.query<RefundRow>(
    `SELECT ${REFUND_SELECT_COLUMNS} FROM refunds WHERE idempotency_key = $1`,
    [input.idempotencyKey],
  );
  if (existing.rows[0]) {
    return { refund: existing.rows[0], created: false };
  }

  if (input.payment.status !== 'PAID' && input.payment.status !== 'UNALLOCATED') {
    throw new AppError(409, 'REFUND_NOT_ALLOWED', 'A refund can only be created for a captured payment.');
  }
  if (input.amountMinor <= 0 || input.amountMinor > input.payment.amount_minor) {
    throw new AppError(409, 'REFUND_NOT_ALLOWED', 'Refund amount exceeds the captured payment amount.');
  }

  const totalResult = await client.query<{ total: string }>(
    `SELECT COALESCE(sum(amount_minor), 0)::text AS total
       FROM refunds
      WHERE payment_id = $1 AND status IN ('PENDING', 'PROCESSING', 'SUCCEEDED')`,
    [input.payment.id],
  );
  const committedMinor = Number(totalResult.rows[0]?.total ?? 0);
  if (committedMinor + input.amountMinor > input.payment.amount_minor) {
    throw new AppError(409, 'REFUND_NOT_ALLOWED', 'Refunds for this payment would exceed the captured amount.');
  }

  const inserted = await client.query<RefundRow>(
    `INSERT INTO refunds
       (payment_id, amount_minor, currency, reason, note, idempotency_key, requested_by_user_id)
     VALUES ($1, $2, 'INR', $3, $4, $5, $6)
     RETURNING ${REFUND_SELECT_COLUMNS}`,
    [
      input.payment.id,
      input.amountMinor,
      input.reason,
      input.note ?? null,
      input.idempotencyKey,
      input.requestedByUserId ?? null,
    ],
  );
  const refund = inserted.rows[0];
  if (!refund) throw new Error('Refund insert returned no row');
  return { refund, created: true };
}

interface PaymentEmailContext {
  payment_id: string;
  reservation_id: string;
  turf_id: string;
  turf_name: string;
  timezone: string;
  start_at: Date;
  end_at: Date;
  player_email: string;
  amount_minor: number;
  currency: 'INR';
}

async function loadPaymentEmailContext(client: PoolClient, paymentId: string): Promise<PaymentEmailContext> {
  const result = await client.query<PaymentEmailContext>(
    `SELECT p.id AS payment_id, p.reservation_id, r.turf_id, r.start_at, r.end_at,
            t.name AS turf_name, t.timezone, u.email AS player_email,
            p.amount_minor, p.currency
       FROM payments p
       JOIN reservations r ON r.id = p.reservation_id
       JOIN turfs t ON t.id = r.turf_id
       JOIN users u ON u.id = r.player_id
      WHERE p.id = $1`,
    [paymentId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Payment context not found for ${paymentId}`);
  return row;
}

export interface ApplyGatewayRefundStateInput {
  refundId: string;
  providerRefundId: string;
  /** Normalized gateway state. `pending` means accepted but not final yet. */
  status: 'processed' | 'failed' | 'pending';
  processedAt: Date | null;
  errorDescription: string | null;
  source: 'webhook' | 'executor' | 'reconciliation';
  extraDetails?: Record<string, unknown>;
  /** Set when reconciliation caused the update so issues link to the run. */
  runId?: string | null;
}

export interface ApplyGatewayRefundStateResult {
  refund: RefundDto;
  changed: boolean;
  mismatch: boolean;
  issueId: string | null;
}

/** Normalizes Razorpay/fake refund status strings to the three states we act on. */
export function normalizeGatewayRefundStatus(status: string): 'processed' | 'failed' | 'pending' {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'processed' || normalized === 'succeeded') return 'processed';
  if (normalized === 'failed' || normalized === 'cancelled') return 'failed';
  return 'pending';
}

interface FailedRefundOutcome {
  refund: RefundRow;
  changed: boolean;
  issueId: string;
}

async function failRefundRowInTx(
  client: PoolClient,
  params: {
    payment: PaymentRow;
    refund: RefundRow;
    providerRefundId: string | null;
    errorDescription: string | null;
    source: 'webhook' | 'executor' | 'reconciliation';
    extraDetails?: Record<string, unknown>;
    runId?: string | null;
  },
): Promise<FailedRefundOutcome> {
  const { payment, refund, providerRefundId, source, extraDetails } = params;
  const lastError = (params.errorDescription?.trim() || 'Refund failed at gateway.').slice(0, 1000);
  const changed =
    refund.status !== 'FAILED' ||
    refund.provider_refund_id !== providerRefundId ||
    refund.last_error !== lastError;
  const updated = await client.query<RefundRow>(
    `UPDATE refunds
        SET status = 'FAILED',
            provider_refund_id = COALESCE($2, provider_refund_id),
            last_error = $3,
            processed_at = NULL
      WHERE id = $1
      RETURNING ${REFUND_SELECT_COLUMNS}`,
    [refund.id, providerRefundId, lastError],
  );
  const row = updated.rows[0];
  if (!row) throw new Error('Refund update to FAILED returned no row');

  const opened = await openReconciliationIssue(client, {
    runId: params.runId ?? null,
    type: 'REFUND_FAILED',
    providerRef: providerRefundId ?? `local:${row.id}`,
    paymentId: payment.id,
    refundId: row.id,
    details: {
      providerRefundId,
      localRefundId: row.id,
      paymentId: payment.id,
      amountMinor: row.amount_minor,
      error: lastError,
      gatewayCode: null,
      httpStatus: null,
      source,
      ...(extraDetails ?? {}),
    },
  });

  if (changed) {
    const context = await loadPaymentEmailContext(client, payment.id);
    await enqueueOutbox(client, {
      topic: 'refund_failed',
      recipientEmail: context.player_email,
      dedupeKey: `refund_failed:${row.id}`,
      payload: {
        refundId: row.id,
        paymentId: payment.id,
        bookingId: context.reservation_id,
        turfId: context.turf_id,
        turfName: context.turf_name,
        timezone: context.timezone,
        startAt: toIso(context.start_at),
        endAt: toIso(context.end_at),
        amountMinor: row.amount_minor,
        currency: row.currency,
        reason: row.reason,
        status: row.status,
        error: lastError,
      },
    });
    await writeAudit(client, {
      actorUserId: null,
      actorRole: null,
      action: 'refund.failed',
      entityType: 'refund',
      entityId: row.id,
      metadata: {
        paymentId: payment.id,
        bookingId: context.reservation_id,
        amountMinor: row.amount_minor,
        providerRefundId,
        error: lastError,
        source,
      },
    });
  }

  return { refund: row, changed, issueId: opened.id };
}

/**
 * Marks a refund FAILED after a definite gateway rejection (no provider refund
 * id may exist). Locks payment then refund, matching every other refund state
 * transition. Never downgrades a SUCCEEDED refund.
 */
export async function markRefundFailedInTx(
  client: PoolClient,
  input: {
    refundId: string;
    providerRefundId: string | null;
    errorDescription: string | null;
    source: 'webhook' | 'executor' | 'reconciliation';
    extraDetails?: Record<string, unknown>;
    runId?: string | null;
  },
): Promise<ApplyGatewayRefundStateResult | null> {
  const initial = await client.query<{ payment_id: string }>('SELECT payment_id FROM refunds WHERE id = $1', [
    input.refundId,
  ]);
  const paymentId = initial.rows[0]?.payment_id;
  if (!paymentId) return null;

  // Lock order: payment, then refund.
  const paymentResult = await client.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
  const payment = paymentResult.rows[0];
  const refundResult = await client.query<RefundRow>(
    `SELECT ${REFUND_SELECT_COLUMNS} FROM refunds WHERE id = $1 FOR UPDATE`,
    [input.refundId],
  );
  const refund = refundResult.rows[0];
  if (!payment || !refund || refund.payment_id !== payment.id) {
    throw new Error(`Refund ${input.refundId} or its payment disappeared during update`);
  }
  if (refund.status === 'SUCCEEDED') {
    const opened = await openReconciliationIssue(client, {
      runId: input.runId ?? null,
      type: 'REFUND_STATUS_MISMATCH',
      providerRef: input.providerRefundId ?? `local:${refund.id}`,
      paymentId: payment.id,
      refundId: refund.id,
      details: {
        reason: 'gateway_reports_failed_after_local_succeeded',
        providerRefundId: input.providerRefundId,
        localRefundId: refund.id,
        errorDescription: input.errorDescription,
        source: input.source,
        ...(input.extraDetails ?? {}),
      },
    });
    return { refund: refundDtoPublic(refund), changed: false, mismatch: true, issueId: opened.id };
  }

  const outcome = await failRefundRowInTx(client, {
    payment,
    refund,
    providerRefundId: input.providerRefundId,
    errorDescription: input.errorDescription,
    source: input.source,
    extraDetails: input.extraDetails,
    runId: input.runId,
  });
  return { refund: refundDtoPublic(outcome.refund), changed: outcome.changed, mismatch: false, issueId: outcome.issueId };
}

/**
 * Applies a gateway refund state to the local ledger under payment -> refund
 * row locks. Never downgrades SUCCEEDED, never lets non-failed refunds exceed
 * the captured amount, and opens deduplicated reconciliation issues instead of
 * silently accepting conflicting facts.
 */
export async function applyGatewayRefundStateInTx(
  client: PoolClient,
  input: ApplyGatewayRefundStateInput,
): Promise<ApplyGatewayRefundStateResult | null> {
  const initial = await client.query<{ payment_id: string }>('SELECT payment_id FROM refunds WHERE id = $1', [
    input.refundId,
  ]);
  const paymentId = initial.rows[0]?.payment_id;
  if (!paymentId) return null;

  // Lock order: payment, then refund.
  const paymentResult = await client.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
  const payment = paymentResult.rows[0];
  const refundResult = await client.query<RefundRow>(
    `SELECT ${REFUND_SELECT_COLUMNS} FROM refunds WHERE id = $1 FOR UPDATE`,
    [input.refundId],
  );
  const refund = refundResult.rows[0];
  if (!payment || !refund || refund.payment_id !== payment.id) {
    throw new Error(`Refund ${input.refundId} or its payment disappeared during update`);
  }

  const issue = async (
    type: 'REFUND_STATUS_MISMATCH' | 'REFUND_FAILED',
    providerRef: string,
    details: Record<string, unknown>,
  ): Promise<string> => {
    const opened = await openReconciliationIssue(client, {
      runId: input.runId ?? null,
      type,
      providerRef,
      paymentId: payment.id,
      refundId: refund.id,
      details: { ...details, source: input.source, ...(input.extraDetails ?? {}) },
    });
    return opened.id;
  };

  const conflict = await client.query<{ id: string }>(
    'SELECT id FROM refunds WHERE provider_refund_id = $1 AND id <> $2',
    [input.providerRefundId, refund.id],
  );
  const otherRefundId = conflict.rows[0]?.id;
  if (otherRefundId) {
    const issueId = await issue('REFUND_STATUS_MISMATCH', input.providerRefundId, {
      reason: 'provider_refund_id_already_linked_to_another_refund',
      providerRefundId: input.providerRefundId,
      localRefundId: refund.id,
      otherRefundId,
    });
    return { refund: refundDtoPublic(refund), changed: false, mismatch: true, issueId };
  }
  if (refund.provider_refund_id && refund.provider_refund_id !== input.providerRefundId) {
    const issueId = await issue('REFUND_STATUS_MISMATCH', input.providerRefundId, {
      reason: 'different_provider_refund_id_for_local_refund',
      providerRefundId: input.providerRefundId,
      localProviderRefundId: refund.provider_refund_id,
      localRefundId: refund.id,
    });
    return { refund: refundDtoPublic(refund), changed: false, mismatch: true, issueId };
  }

  if (input.status === 'processed') {
    if (refund.status === 'SUCCEEDED') {
      return { refund: refundDtoPublic(refund), changed: false, mismatch: false, issueId: null };
    }
    if (refund.status === 'FAILED') {
      const totalResult = await client.query<{ total: string }>(
        `SELECT COALESCE(sum(amount_minor), 0)::text AS total
           FROM refunds
          WHERE payment_id = $1 AND id <> $2 AND status IN ('PENDING', 'PROCESSING', 'SUCCEEDED')`,
        [payment.id, refund.id],
      );
      const committedMinor = Number(totalResult.rows[0]?.total ?? 0);
      if (committedMinor + refund.amount_minor > payment.amount_minor) {
        const issueId = await issue('REFUND_STATUS_MISMATCH', input.providerRefundId, {
          reason: 'processed_refund_would_exceed_paid_amount',
          providerRefundId: input.providerRefundId,
          localRefundId: refund.id,
          committedMinor,
          paymentAmountMinor: payment.amount_minor,
        });
        return { refund: refundDtoPublic(refund), changed: false, mismatch: true, issueId };
      }
    }
    const updated = await client.query<RefundRow>(
      `UPDATE refunds
          SET status = 'SUCCEEDED',
              provider_refund_id = $2,
              processed_at = COALESCE($3::timestamptz, now()),
              last_error = NULL
        WHERE id = $1
        RETURNING ${REFUND_SELECT_COLUMNS}`,
      [refund.id, input.providerRefundId, input.processedAt],
    );
    const row = updated.rows[0];
    if (!row) throw new Error('Refund update returned no row');

    const context = await loadPaymentEmailContext(client, payment.id);
    await enqueueOutbox(client, {
      topic: 'refund_succeeded',
      recipientEmail: context.player_email,
      dedupeKey: `refund_succeeded:${row.id}`,
      payload: {
        refundId: row.id,
        paymentId: payment.id,
        bookingId: context.reservation_id,
        turfId: context.turf_id,
        turfName: context.turf_name,
        timezone: context.timezone,
        startAt: toIso(context.start_at),
        endAt: toIso(context.end_at),
        amountMinor: row.amount_minor,
        currency: row.currency,
        reason: row.reason,
        status: row.status,
        processedAt: toIso(row.processed_at!),
      },
    });
    await writeAudit(client, {
      actorUserId: null,
      actorRole: null,
      action: 'refund.succeeded',
      entityType: 'refund',
      entityId: row.id,
      metadata: {
        paymentId: payment.id,
        bookingId: context.reservation_id,
        amountMinor: row.amount_minor,
        providerRefundId: input.providerRefundId,
        source: input.source,
      },
    });
    return { refund: refundDtoPublic(row), changed: true, mismatch: false, issueId: null };
  }

  if (input.status === 'failed') {
    if (refund.status === 'SUCCEEDED') {
      const issueId = await issue('REFUND_STATUS_MISMATCH', input.providerRefundId, {
        reason: 'gateway_reports_failed_after_local_succeeded',
        providerRefundId: input.providerRefundId,
        localRefundId: refund.id,
        errorDescription: input.errorDescription,
      });
      return { refund: refundDtoPublic(refund), changed: false, mismatch: true, issueId };
    }
    const outcome = await failRefundRowInTx(client, {
      payment,
      refund,
      providerRefundId: input.providerRefundId,
      errorDescription: input.errorDescription,
      source: input.source,
      extraDetails: input.extraDetails,
      runId: input.runId,
    });
    return {
      refund: refundDtoPublic(outcome.refund),
      changed: outcome.changed,
      mismatch: false,
      issueId: outcome.issueId,
    };
  }

  // Gateway says pending/accepted, not final.
  if (refund.status === 'SUCCEEDED') {
    // Never downgrade a refund that was already confirmed by a verified source.
    return { refund: refundDtoPublic(refund), changed: false, mismatch: false, issueId: null };
  }
  if (refund.status === 'FAILED') {
    const issueId = await issue('REFUND_STATUS_MISMATCH', input.providerRefundId, {
      reason: 'gateway_reports_pending_for_failed_local_refund',
      providerRefundId: input.providerRefundId,
      localRefundId: refund.id,
    });
    return { refund: refundDtoPublic(refund), changed: false, mismatch: true, issueId };
  }

  const changed =
    refund.status !== 'PROCESSING' ||
    refund.provider_refund_id !== input.providerRefundId ||
    refund.last_error !== null;
  const updated = await client.query<RefundRow>(
    `UPDATE refunds
        SET status = 'PROCESSING',
            provider_refund_id = $2,
            last_error = NULL
      WHERE id = $1
      RETURNING ${REFUND_SELECT_COLUMNS}`,
    [refund.id, input.providerRefundId],
  );
  const row = updated.rows[0];
  if (!row) throw new Error('Refund update returned no row');
  return { refund: refundDtoPublic(row), changed, mismatch: false, issueId: null };
}
