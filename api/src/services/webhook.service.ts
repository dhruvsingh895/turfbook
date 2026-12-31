import type { Pool, PoolClient } from 'pg';
import { config } from '../config';
import { withTransaction } from '../db/pool';
import { AppError } from '../http/errors';
import { logger } from '../logger';
import type { GatewayPayment, PaymentGateway } from './payment-gateway';
import { verifyWebhookSignature } from './payment-signatures';
import { applyCaptureInTx } from './payments.service';
import { openReconciliationIssue } from './reconciliation-issues';
import {
  applyGatewayRefundStateInTx,
  refundDtoPublic,
  REFUND_SELECT_COLUMNS,
  type RefundRow,
} from './refunds.service';

export const RAZORPAY_WEBHOOK_PROVIDER = 'razorpay';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STALE_PROCESSING_MINUTES = 5;

export interface RazorpayWebhookResult {
  received: true;
}

interface WebhookEventRow {
  id: string;
  event_type: string;
  status: 'RECEIVED' | 'PROCESSING' | 'PROCESSED' | 'IGNORED' | 'FAILED';
  payload: unknown;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function asDateFromEpoch(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const numeric = typeof value === 'string' ? Number(value) : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric) || numeric <= 0) return null;
  return new Date(numeric * 1000);
}

function asStringNotes(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (!record) return {};
  const notes: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string') notes[key] = item;
  }
  return notes;
}

function payloadEntity(payload: unknown, section: string): JsonRecord | null {
  const root = asRecord(payload);
  const payloadSection = root ? asRecord(root.payload) : null;
  const wrapper = payloadSection ? asRecord(payloadSection[section]) : null;
  return wrapper ? asRecord(wrapper.entity) : null;
}

function parseGatewayPaymentEntity(raw: JsonRecord | null, fallbackOrderId: string | null): GatewayPayment | null {
  if (!raw) return null;
  const id = asString(raw.id);
  const amountMinor = asInteger(raw.amount);
  const currency = asString(raw.currency);
  const status = asString(raw.status);
  const orderId = asString(raw.order_id) ?? fallbackOrderId;
  if (!id || amountMinor === null || !currency || !status) return null;
  const createdAt = asDateFromEpoch(raw.created_at) ?? new Date();
  const capturedAt = asDateFromEpoch(raw.captured_at) ?? (status === 'captured' ? createdAt : null);
  return { id, orderId, amountMinor, currency, status, createdAt, capturedAt };
}

interface ParsedRefundEntity {
  id: string;
  paymentId: string;
  amountMinor: number;
  currency: string;
  status: string;
  processedAt: Date | null;
  errorDescription: string | null;
  notes: Record<string, string>;
}

function parseRefundEntity(raw: JsonRecord | null): ParsedRefundEntity | null {
  if (!raw) return null;
  const id = asString(raw.id);
  const paymentId = asString(raw.payment_id);
  const amountMinor = asInteger(raw.amount);
  const currency = asString(raw.currency);
  const status = asString(raw.status) ?? 'unknown';
  if (!id || !paymentId || amountMinor === null || !currency) return null;
  return {
    id,
    paymentId,
    amountMinor,
    currency,
    status,
    processedAt: asDateFromEpoch(raw.processed_at),
    errorDescription: asString(raw.error_description) ?? asString(raw.error),
    notes: asStringNotes(raw.notes),
  };
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 1000);
  return String(error).slice(0, 1000);
}

/**
 * Verifies the Razorpay webhook signature over the exact raw bytes, stores the
 * event once per (provider, provider_event_id), and processes it transactionally.
 * Invalid signatures throw 401 before any database write.
 */
export async function handleRazorpayWebhook(
  pool: Pool,
  gateway: PaymentGateway,
  params: { rawBody: Buffer; signature: string | undefined; headerEventId?: string | undefined },
): Promise<RazorpayWebhookResult> {
  if (
    !verifyWebhookSignature({
      rawBody: params.rawBody,
      signature: params.signature,
      webhookSecret: config.razorpayWebhookSecret,
    })
  ) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature verification failed.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(params.rawBody.toString('utf8')) as unknown;
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', 'Malformed webhook payload.', {
      details: { fields: [{ path: 'body', message: 'Expected a JSON object.' }] },
    });
  }
  const root = asRecord(parsed);
  if (!root) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Malformed webhook payload.', {
      details: { fields: [{ path: 'body', message: 'Expected a JSON object.' }] },
    });
  }

  const eventId = asString(root.id) ?? asString(params.headerEventId);
  const eventType = asString(root.event);
  if (!eventId || !eventType) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Malformed webhook payload.', {
      details: {
        fields: [
          ...(eventId ? [] : [{ path: 'id', message: 'Webhook event id is required.' }]),
          ...(eventType ? [] : [{ path: 'event', message: 'Webhook event type is required.' }]),
        ],
      },
    });
  }

  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO webhook_events (provider, provider_event_id, event_type, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (provider, provider_event_id) DO NOTHING
     RETURNING id`,
    [RAZORPAY_WEBHOOK_PROVIDER, eventId, eventType, JSON.stringify(root)],
  );
  let eventRowId = inserted.rows[0]?.id;

  if (!eventRowId) {
    const existing = await pool.query<WebhookEventRow>(
      `SELECT id, event_type, status, payload
         FROM webhook_events
        WHERE provider = $1 AND provider_event_id = $2`,
      [RAZORPAY_WEBHOOK_PROVIDER, eventId],
    );
    const row = existing.rows[0];
    if (!row || row.status === 'PROCESSED' || row.status === 'IGNORED') {
      // Duplicate delivery of a finished event: acknowledge without side effects.
      return { received: true };
    }
    // A row left PROCESSING by a crashed worker is reclaimable after the stale
    // window; one actively being processed stays untouched.
    const claimed = await pool.query<{ id: string }>(
      `UPDATE webhook_events
          SET status = 'PROCESSING', attempts = attempts + 1, last_error = NULL
        WHERE id = $1
          AND (status IN ('RECEIVED', 'FAILED')
               OR (status = 'PROCESSING' AND received_at < now() - make_interval(mins => $2)))
        RETURNING id`,
      [row.id, STALE_PROCESSING_MINUTES],
    );
    eventRowId = claimed.rows[0]?.id;
    if (!eventRowId) return { received: true };
  } else {
    const claimed = await pool.query<{ id: string }>(
      `UPDATE webhook_events
          SET status = 'PROCESSING', attempts = attempts + 1, last_error = NULL
        WHERE id = $1 AND status = 'RECEIVED'
        RETURNING id`,
      [eventRowId],
    );
    if (!claimed.rows[0]) return { received: true };
  }

  try {
    await processClaimedWebhookEvent(pool, gateway, {
      id: eventRowId,
      eventType,
      payload: root,
    });
  } catch (error) {
    const message = describeError(error);
    try {
      await pool.query(
        `UPDATE webhook_events SET status = 'FAILED', last_error = $2 WHERE id = $1`,
        [eventRowId, message],
      );
    } catch (markError) {
      logger.error('webhook.mark_failed_error', {
        eventRowId,
        eventType,
        error: markError instanceof Error ? markError.message : String(markError),
      });
    }
    logger.error('webhook.processing_failed', { eventRowId, eventType, error: message });
    throw new AppError(500, 'INTERNAL_ERROR', 'Webhook processing failed.');
  }

  return { received: true };
}

/**
 * Retries stored events left in RECEIVED/FAILED by the periodic reconciliation
 * worker. The HTTP route already retries FAILED rows when Razorpay redelivers.
 */
export async function retryUnprocessedWebhookEvents(
  pool: Pool,
  gateway: PaymentGateway,
  limit = 20,
): Promise<{ attempted: number; processed: number; failed: number }> {
  const candidates = await pool.query<WebhookEventRow & { provider_event_id: string }>(
    `SELECT id, event_type, status, payload, provider_event_id
       FROM webhook_events
      WHERE provider = $1 AND status IN ('RECEIVED', 'FAILED')
      ORDER BY received_at, id
      LIMIT $2`,
    [RAZORPAY_WEBHOOK_PROVIDER, limit],
  );
  let attempted = 0;
  let processed = 0;
  let failed = 0;
  for (const row of candidates.rows) {
    const claimed = await pool.query<{ id: string }>(
      `UPDATE webhook_events
          SET status = 'PROCESSING', attempts = attempts + 1, last_error = NULL
        WHERE id = $1 AND status IN ('RECEIVED', 'FAILED')
        RETURNING id`,
      [row.id],
    );
    if (!claimed.rows[0]) continue;
    attempted += 1;
    try {
      await processClaimedWebhookEvent(pool, gateway, {
        id: row.id,
        eventType: row.event_type,
        payload: asRecord(row.payload) ?? {},
      });
      processed += 1;
    } catch (error) {
      failed += 1;
      const message = describeError(error);
      await pool.query(`UPDATE webhook_events SET status = 'FAILED', last_error = $2 WHERE id = $1`, [
        row.id,
        message,
      ]);
      logger.warn('webhook.retry_failed', { eventRowId: row.id, eventType: row.event_type, error: message });
    }
  }
  return { attempted, processed, failed };
}

async function processClaimedWebhookEvent(
  pool: Pool,
  gateway: PaymentGateway,
  event: { id: string; eventType: string; payload: JsonRecord },
): Promise<void> {
  const { id: eventRowId, eventType, payload } = event;

  if (eventType === 'payment.captured' || eventType === 'order.paid') {
    const orderEntity = payloadEntity(payload, 'order');
    const orderIdFromPayload = orderEntity ? asString(orderEntity.id) : null;
    const paymentEntity = payloadEntity(payload, 'payment');
    let gatewayPayment = parseGatewayPaymentEntity(paymentEntity, orderIdFromPayload);

    if (!gatewayPayment && eventType === 'order.paid' && orderIdFromPayload) {
      // order.paid normally embeds the payment entity; if it is missing, ask
      // the gateway for the order's payments before opening the transaction.
      try {
        const orderPayments = await gateway.listOrderPayments(orderIdFromPayload);
        const captured = orderPayments.find((candidate) => candidate.status === 'captured') ?? orderPayments[0];
        if (captured) gatewayPayment = captured;
      } catch (error) {
        // Let a transient gateway failure bubble up so Razorpay retries.
        throw error;
      }
    }

    await withTransaction(pool, async (client) => {
      if (!gatewayPayment) {
        await openReconciliationIssue(client, {
          type: 'PAYMENT_STATUS_MISMATCH',
          providerRef: orderIdFromPayload ?? `event:${eventRowId}`,
          details: {
            reason: 'malformed_payment_webhook_entity',
            eventType,
            eventRowId,
            hasOrderEntity: orderEntity !== null,
            hasPaymentEntity: paymentEntity !== null,
          },
        });
        await markEvent(client, eventRowId, 'PROCESSED');
        return;
      }
      const orderId = gatewayPayment.orderId ?? orderIdFromPayload ?? '';
      await applyCaptureInTx(client, {
        orderId,
        providerPaymentId: gatewayPayment.id,
        gatewayPayment,
        source: 'webhook',
      });
      await markEvent(client, eventRowId, 'PROCESSED');
    });
    return;
  }

  if (eventType === 'payment.failed') {
    const paymentEntity = payloadEntity(payload, 'payment');
    await withTransaction(pool, async (client) => {
      if (paymentEntity) {
        const orderId = asString(paymentEntity.order_id);
        const failureCode = asString(paymentEntity.error_code)?.slice(0, 100) ?? null;
        const failureReason =
          (asString(paymentEntity.error_description) ?? asString(paymentEntity.error_reason))?.slice(0, 500) ?? null;
        if (orderId && (failureCode || failureReason)) {
          await client.query(
            `UPDATE payments
                SET last_failure_code = COALESCE($2, last_failure_code),
                    last_failure_reason = COALESCE($3, last_failure_reason)
              WHERE provider_order_id = $1 AND status IN ('CREATED', 'PENDING')`,
            [orderId, failureCode, failureReason],
          );
        }
      }
      await markEvent(client, eventRowId, 'PROCESSED');
    });
    return;
  }

  if (eventType === 'refund.processed' || eventType === 'refund.failed') {
    const entity = parseRefundEntity(payloadEntity(payload, 'refund'));
    const targetStatus: 'processed' | 'failed' = eventType === 'refund.processed' ? 'processed' : 'failed';
    await withTransaction(pool, async (client) => {
      if (!entity) {
        await openReconciliationIssue(client, {
          type: 'REFUND_STATUS_MISMATCH',
          providerRef: `event:${eventRowId}`,
          details: { reason: 'malformed_refund_webhook_entity', eventType, eventRowId },
        });
        await markEvent(client, eventRowId, 'PROCESSED');
        return;
      }
      await handleRefundEventInTx(client, {
        entity,
        targetStatus,
        eventType,
        eventRowId,
      });
      await markEvent(client, eventRowId, 'PROCESSED');
    });
    return;
  }

  // Unknown/unhandled event types are stored once and ignored.
  await withTransaction(pool, async (client) => {
    await markEvent(client, eventRowId, 'IGNORED');
  });
}

async function markEvent(db: Pool | PoolClient, eventRowId: string, status: 'PROCESSED' | 'IGNORED'): Promise<void> {
  await db.query(
    `UPDATE webhook_events
        SET status = $2, processed_at = now(), last_error = NULL
      WHERE id = $1`,
    [eventRowId, status],
  );
}

interface RefundMatchRow {
  id: string;
  status: RefundRow['status'];
  provider_refund_id: string | null;
  amount_minor: number;
  currency: 'INR';
  provider_payment_id: string | null;
}

async function loadRefundMatch(client: PoolClient, refundId: string): Promise<RefundMatchRow | null> {
  const result = await client.query<RefundMatchRow>(
    `SELECT r.id, r.status, r.provider_refund_id, r.amount_minor, r.currency, p.provider_payment_id
       FROM refunds r
       JOIN payments p ON p.id = r.payment_id
      WHERE r.id = $1`,
    [refundId],
  );
  return result.rows[0] ?? null;
}

async function recordRefundEventMismatch(
  client: PoolClient,
  params: {
    entity: ParsedRefundEntity;
    refundId: string | null;
    reason: string;
    eventType: string;
    eventRowId: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await openReconciliationIssue(client, {
    type: 'REFUND_STATUS_MISMATCH',
    providerRef: params.entity.id,
    refundId: params.refundId,
    details: {
      reason: params.reason,
      eventType: params.eventType,
      eventRowId: params.eventRowId,
      providerRefundId: params.entity.id,
      gatewayPaymentId: params.entity.paymentId,
      gatewayAmountMinor: params.entity.amountMinor,
      gatewayCurrency: params.entity.currency,
      gatewayStatus: params.entity.status,
      ...(params.details ?? {}),
    },
  });
}

async function applyRefundEventToLocal(
  client: PoolClient,
  params: {
    match: RefundMatchRow;
    entity: ParsedRefundEntity;
    targetStatus: 'processed' | 'failed';
    eventType: string;
    eventRowId: string;
  },
): Promise<void> {
  const { match, entity, targetStatus, eventType, eventRowId } = params;
  if (
    match.provider_payment_id !== entity.paymentId ||
    match.amount_minor !== entity.amountMinor ||
    match.currency !== entity.currency
  ) {
    await recordRefundEventMismatch(client, {
      entity,
      refundId: match.id,
      reason: 'refund_webhook_does_not_match_local_refund',
      eventType,
      eventRowId,
      details: {
        localRefundId: match.id,
        localPaymentId: match.provider_payment_id,
        localAmountMinor: match.amount_minor,
        localCurrency: match.currency,
      },
    });
    return;
  }
  await applyGatewayRefundStateInTx(client, {
    refundId: match.id,
    providerRefundId: entity.id,
    status: targetStatus,
    processedAt: targetStatus === 'processed' ? entity.processedAt : null,
    errorDescription: targetStatus === 'failed' ? entity.errorDescription ?? entity.status : null,
    source: 'webhook',
    extraDetails: { eventType, eventRowId, gatewayStatus: entity.status },
  });
}

async function handleRefundEventInTx(
  client: PoolClient,
  params: {
    entity: ParsedRefundEntity;
    targetStatus: 'processed' | 'failed';
    eventType: string;
    eventRowId: string;
  },
): Promise<void> {
  const { entity, targetStatus, eventType, eventRowId } = params;

  const byProviderId = await client.query<{ id: string }>(
    'SELECT id FROM refunds WHERE provider_refund_id = $1',
    [entity.id],
  );
  const providerMatch = byProviderId.rows[0];
  if (providerMatch) {
    const match = await loadRefundMatch(client, providerMatch.id);
    if (!match) throw new Error(`Refund ${providerMatch.id} disappeared during webhook processing`);
    await applyRefundEventToLocal(client, { match, entity, targetStatus, eventType, eventRowId });
    return;
  }

  // Match by the refundId note we send when creating gateway refunds (covers a
  // webhook that arrives before the create-refund API response is saved).
  const noteRefundId = entity.notes.refundId;
  if (noteRefundId && UUID_PATTERN.test(noteRefundId)) {
    const noteMatch = await loadRefundMatch(client, noteRefundId);
    if (
      noteMatch &&
      (noteMatch.provider_refund_id === null || noteMatch.provider_refund_id === entity.id)
    ) {
      await applyRefundEventToLocal(client, { match: noteMatch, entity, targetStatus, eventType, eventRowId });
      return;
    }
  }

  // Last resort: match a single open (PENDING/PROCESSING) local refund on the
  // same gateway payment for the exact amount.
  const paymentResult = await client.query<{ id: string }>(
    'SELECT id FROM payments WHERE provider_payment_id = $1',
    [entity.paymentId],
  );
  const localPaymentId = paymentResult.rows[0]?.id;
  if (localPaymentId) {
    const candidates = await client.query<{ id: string }>(
      `SELECT id
         FROM refunds
        WHERE payment_id = $1
          AND status IN ('PENDING', 'PROCESSING')
          AND amount_minor = $2
          AND currency = $3
          AND (provider_refund_id IS NULL OR provider_refund_id = $4)
        ORDER BY created_at, id
        LIMIT 2`,
      [localPaymentId, entity.amountMinor, entity.currency, entity.id],
    );
    if (candidates.rows.length === 1 && candidates.rows[0]) {
      const match = await loadRefundMatch(client, candidates.rows[0].id);
      if (match) {
        await applyRefundEventToLocal(client, { match, entity, targetStatus, eventType, eventRowId });
        return;
      }
    } else if (candidates.rows.length > 1) {
      await recordRefundEventMismatch(client, {
        entity,
        refundId: null,
        reason: 'ambiguous_local_refund_candidates',
        eventType,
        eventRowId,
        details: { candidateRefundIds: candidates.rows.map((row) => row.id) },
      });
      return;
    }
  }

  // No local refund could be matched: never flip state; leave an issue and the
  // stored event payload for reconciliation/operations.
  await openReconciliationIssue(client, {
    type: 'MISSING_LOCAL_REFUND',
    providerRef: entity.id,
    details: {
      reason: 'refund_webhook_for_unknown_refund',
      eventType,
      eventRowId,
      gatewayPaymentId: entity.paymentId,
      amountMinor: entity.amountMinor,
      currency: entity.currency,
      status: targetStatus,
      notes: entity.notes,
    },
  });
}

// Re-export for tests or callers that want to format a matched refund result.
export function webhookRefundPublic(row: RefundRow) {
  return refundDtoPublic(row);
}
