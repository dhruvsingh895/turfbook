import type { Pool } from 'pg';
import {
  GatewayError,
  type CreateOrderInput,
  type CreateRefundInput,
  type GatewayDateRange,
  type GatewayOrder,
  type GatewayPayment,
  type GatewayRefund,
  type PaymentGateway,
} from './payment-gateway';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface DemoPaymentRow {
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
  created_at: Date;
  updated_at: Date;
}

interface DemoRefundRow {
  id: string;
  payment_id: string;
  amount_minor: number;
  currency: 'INR';
  reason: string;
  note: string | null;
  status: 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED';
  idempotency_key: string;
  provider_refund_id: string | null;
  requested_by_user_id: string | null;
  processed_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
  reservation_id: string;
  provider_payment_id: string | null;
  payment_provider: string;
}

export function demoOrderId(localPaymentId: string): string {
  return `order_demo_${localPaymentId}`;
}

export function demoPaymentId(localPaymentId: string): string {
  return `pay_demo_${localPaymentId}`;
}

export function demoRefundId(localRefundId: string): string {
  return `rfnd_demo_${localRefundId}`;
}

function notFound(message: string): GatewayError {
  return new GatewayError(message, { httpStatus: 404, gatewayCode: 'NOT_FOUND' });
}

function clonePayment(payment: GatewayPayment): GatewayPayment {
  return {
    ...payment,
    createdAt: new Date(payment.createdAt),
    capturedAt: payment.capturedAt ? new Date(payment.capturedAt) : null,
  };
}

function mapCapturedPayment(row: DemoPaymentRow): GatewayPayment {
  const capturedAt = row.paid_at ?? row.updated_at ?? row.created_at;
  return {
    id: row.provider_payment_id ?? demoPaymentId(row.id),
    orderId: row.provider_order_id,
    amountMinor: row.amount_minor,
    currency: row.currency,
    status: 'captured',
    createdAt: new Date(capturedAt),
    capturedAt: new Date(capturedAt),
  };
}

function mapRefund(row: DemoRefundRow): GatewayRefund {
  let status: string;
  let processedAt: Date | null;
  let errorDescription: string | null;
  if (row.status === 'SUCCEEDED') {
    status = 'processed';
    processedAt = row.processed_at ? new Date(row.processed_at) : new Date(row.updated_at);
    errorDescription = null;
  } else if (row.status === 'FAILED') {
    status = 'failed';
    processedAt = null;
    errorDescription = row.last_error ?? 'Demo refund failed.';
  } else {
    status = 'pending';
    processedAt = null;
    errorDescription = null;
  }
  return {
    id: row.provider_refund_id ?? demoRefundId(row.id),
    paymentId: row.provider_payment_id ?? '',
    amountMinor: row.amount_minor,
    currency: row.currency,
    status,
    createdAt: new Date(row.created_at),
    processedAt,
    errorDescription,
    notes: {
      refundId: row.id,
      paymentId: row.payment_id,
      bookingId: row.reservation_id,
      reason: row.reason,
    },
  };
}

const REFUND_SELECT = `
  SELECT r.id, r.payment_id, r.amount_minor, r.currency, r.reason, r.note, r.status,
         r.idempotency_key, r.provider_refund_id, r.requested_by_user_id, r.processed_at,
         r.last_error, r.created_at, r.updated_at,
         p.reservation_id, p.provider_payment_id, p.provider AS payment_provider
    FROM refunds r
    JOIN payments p ON p.id = r.payment_id
`;

/**
 * Database-backed simulated gateway for public demo deployments without
 * Razorpay credentials. It never contacts an external provider and no money
 * moves: orders and payments are deterministic ids derived from the local
 * payment row, and the demo confirm endpoint supplies the synthetic capture.
 * Gateway reads mirror the local ledger so reconciliation and the refund worker
 * work unchanged.
 */
export class DemoPaymentGateway implements PaymentGateway {
  readonly provider = 'demo';
  readonly publicKeyId = '';

  constructor(private readonly pool: Pool) {}

  async createOrder(input: CreateOrderInput): Promise<GatewayOrder> {
    return {
      id: demoOrderId(input.receipt),
      amountMinor: input.amountMinor,
      currency: input.currency,
      receipt: input.receipt,
      status: 'created',
      notes: { ...input.notes },
      createdAt: new Date(),
    };
  }

  async findOrderByReceipt(receipt: string): Promise<GatewayOrder | null> {
    if (!UUID_PATTERN.test(receipt)) return null;
    const result = await this.pool.query<DemoPaymentRow>(
      `SELECT * FROM payments
        WHERE id = $1 AND provider = $2 AND provider_order_id IS NOT NULL`,
      [receipt, this.provider],
    );
    const row = result.rows[0];
    if (!row || !row.provider_order_id) return null;
    return {
      id: row.provider_order_id,
      amountMinor: row.amount_minor,
      currency: row.currency,
      receipt: row.id,
      status: row.status === 'PAID' || row.status === 'UNALLOCATED' ? 'paid' : 'created',
      notes: { paymentId: row.id, reservationId: row.reservation_id },
      createdAt: new Date(row.created_at),
    };
  }

  async fetchPayment(paymentId: string): Promise<GatewayPayment> {
    const result = await this.pool.query<DemoPaymentRow>(
      `SELECT * FROM payments
        WHERE provider_payment_id = $1 AND provider = $2 AND status IN ('PAID', 'UNALLOCATED')`,
      [paymentId, this.provider],
    );
    const row = result.rows[0];
    if (!row) throw notFound('Payment not found in the demo gateway.');
    return mapCapturedPayment(row);
  }

  async listOrderPayments(orderId: string): Promise<GatewayPayment[]> {
    const result = await this.pool.query<DemoPaymentRow>(
      `SELECT * FROM payments WHERE provider_order_id = $1 AND provider = $2`,
      [orderId, this.provider],
    );
    const row = result.rows[0];
    if (!row) throw notFound('Order not found in the demo gateway.');
    if (row.provider_payment_id && (row.status === 'PAID' || row.status === 'UNALLOCATED')) {
      return [mapCapturedPayment(row)];
    }
    return [];
  }

  async createRefund(input: CreateRefundInput): Promise<GatewayRefund> {
    const result = await this.pool.query<DemoRefundRow>(
      `${REFUND_SELECT}
        WHERE r.idempotency_key = $1`,
      [input.idempotencyKey],
    );
    const row = result.rows[0];
    if (!row) throw notFound('Refund not found in the demo gateway.');
    if (
      row.payment_provider !== this.provider ||
      row.provider_payment_id !== input.paymentId ||
      row.amount_minor !== input.amountMinor ||
      row.currency !== input.currency
    ) {
      throw new GatewayError('Refund does not match a captured demo payment.', {
        httpStatus: 400,
        gatewayCode: 'BAD_REQUEST_ERROR',
      });
    }
    const refund = mapRefund(row);
    if (row.status === 'PENDING' || row.status === 'PROCESSING') {
      // The demo gateway settles immediately when the background worker submits
      // the refund. The local ledger is updated by the executor after this call.
      return {
        ...refund,
        status: 'processed',
        processedAt: row.processed_at ? new Date(row.processed_at) : new Date(),
        errorDescription: null,
        notes: { ...input.notes },
      };
    }
    return { ...refund, notes: { ...input.notes } };
  }

  async fetchRefund(refundId: string): Promise<GatewayRefund> {
    const result = await this.pool.query<DemoRefundRow>(
      `${REFUND_SELECT}
        WHERE r.provider_refund_id = $1 AND p.provider = $2`,
      [refundId, this.provider],
    );
    const row = result.rows[0];
    if (!row) throw notFound('Refund not found in the demo gateway.');
    return mapRefund(row);
  }

  async listPaymentRefunds(paymentId: string): Promise<GatewayRefund[]> {
    const payment = await this.pool.query<{ id: string }>(
      `SELECT id FROM payments WHERE provider_payment_id = $1 AND provider = $2`,
      [paymentId, this.provider],
    );
    if (!payment.rows[0]) throw notFound('Payment not found in the demo gateway.');
    const result = await this.pool.query<DemoRefundRow>(
      `${REFUND_SELECT}
        WHERE p.provider_payment_id = $1 AND p.provider = $2
          AND r.provider_refund_id IS NOT NULL
        ORDER BY r.created_at, r.id`,
      [paymentId, this.provider],
    );
    return result.rows.map(mapRefund);
  }

  async listPayments(range: GatewayDateRange): Promise<GatewayPayment[]> {
    const result = await this.pool.query<DemoPaymentRow>(
      `SELECT * FROM payments
        WHERE provider = $3
          AND provider_payment_id IS NOT NULL
          AND status IN ('PAID', 'UNALLOCATED')
          AND paid_at >= $1 AND paid_at <= $2
        ORDER BY paid_at, id`,
      [range.from, range.to, this.provider],
    );
    return result.rows.map((row) => clonePayment(mapCapturedPayment(row)));
  }

  async listRefunds(range: GatewayDateRange): Promise<GatewayRefund[]> {
    const result = await this.pool.query<DemoRefundRow>(
      `${REFUND_SELECT}
        WHERE p.provider = $3
          AND r.provider_refund_id IS NOT NULL
          AND r.created_at >= $1 AND r.created_at <= $2
        ORDER BY r.created_at, r.id`,
      [range.from, range.to, this.provider],
    );
    return result.rows.map(mapRefund);
  }
}
