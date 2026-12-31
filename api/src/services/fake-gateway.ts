import { randomBytes } from 'node:crypto';
import { config } from '../config';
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

export type FakeGatewayMethod =
  | 'createOrder'
  | 'findOrderByReceipt'
  | 'fetchPayment'
  | 'listOrderPayments'
  | 'createRefund'
  | 'fetchRefund'
  | 'listPaymentRefunds'
  | 'listPayments'
  | 'listRefunds';

export interface FakePaymentInput {
  id?: string;
  orderId: string;
  amountMinor: number;
  currency?: string;
  status?: string;
  createdAt?: Date;
  capturedAt?: Date | null;
}

export interface FakePaymentGatewayOptions {
  /** Prefix for generated order ids. Defaults to `order_fake_`; the browser E2E harness uses `order_e2e_`. */
  orderIdPrefix?: string;
}

function cloneOrder(order: GatewayOrder): GatewayOrder {
  return { ...order, notes: { ...order.notes }, createdAt: new Date(order.createdAt) };
}

function clonePayment(payment: GatewayPayment): GatewayPayment {
  return {
    ...payment,
    createdAt: new Date(payment.createdAt),
    capturedAt: payment.capturedAt ? new Date(payment.capturedAt) : null,
  };
}

function cloneRefund(refund: GatewayRefund): GatewayRefund {
  return {
    ...refund,
    notes: { ...refund.notes },
    createdAt: new Date(refund.createdAt),
    processedAt: refund.processedAt ? new Date(refund.processedAt) : null,
  };
}

function inRange(date: Date, range: GatewayDateRange): boolean {
  const time = date.getTime();
  return time >= range.from.getTime() && time <= range.to.getTime();
}

/**
 * In-memory Razorpay stand-in with the same contract as the REST adapter.
 * Tests use the mutation helpers to simulate a customer paying, a refund
 * settling, or the gateway timing out. Never construct this in production.
 */
export class FakePaymentGateway implements PaymentGateway {
  readonly provider = 'razorpay';
  readonly publicKeyId: string;

  private orders = new Map<string, GatewayOrder>();
  private payments = new Map<string, GatewayPayment>();
  private refunds = new Map<string, GatewayRefund>();
  private orderByReceipt = new Map<string, string>();
  private refundByIdempotencyKey = new Map<string, string>();
  private failureQueues = new Map<FakeGatewayMethod, GatewayError[]>();
  private callCounts = new Map<FakeGatewayMethod, number>();
  private orderCounter = 0;
  private paymentCounter = 0;
  private refundCounter = 0;
  // Random per-instance tag keeps generated ids unique across process restarts
  // so a persistent local dev database never collides with a previous run.
  private readonly instanceTag = randomBytes(4).toString('hex');
  private readonly orderIdPrefix: string;

  constructor(
    publicKeyId: string = config.razorpayKeyId ?? 'rzp_test_fake_key',
    options: FakePaymentGatewayOptions = {},
  ) {
    if (config.isProduction) {
      throw new Error('FakePaymentGateway must not be used in production.');
    }
    const prefix = options.orderIdPrefix ?? 'order_fake_';
    if (!/^[A-Za-z0-9_-]+$/.test(prefix)) {
      throw new Error('FakePaymentGateway orderIdPrefix must contain only letters, digits, underscores or dashes.');
    }
    this.publicKeyId = publicKeyId;
    this.orderIdPrefix = prefix;
  }

  reset(): void {
    this.orders.clear();
    this.payments.clear();
    this.refunds.clear();
    this.orderByReceipt.clear();
    this.refundByIdempotencyKey.clear();
    this.failureQueues.clear();
    this.callCounts.clear();
    this.orderCounter = 0;
    this.paymentCounter = 0;
    this.refundCounter = 0;
  }

  /** Queues an error to be thrown by the next call to `method`. */
  queueFailure(method: FakeGatewayMethod, error: GatewayError | Error | string): void {
    const queue = this.failureQueues.get(method) ?? [];
    if (error instanceof GatewayError) {
      queue.push(error);
    } else {
      const message = typeof error === 'string' ? error : error.message;
      queue.push(new GatewayError(message, { definite: false }));
    }
    this.failureQueues.set(method, queue);
  }

  calls(method: FakeGatewayMethod): number {
    return this.callCounts.get(method) ?? 0;
  }

  getOrder(orderId: string): GatewayOrder | undefined {
    const order = this.orders.get(orderId);
    return order ? cloneOrder(order) : undefined;
  }

  getPayment(paymentId: string): GatewayPayment | undefined {
    const payment = this.payments.get(paymentId);
    return payment ? clonePayment(payment) : undefined;
  }

  getRefund(refundId: string): GatewayRefund | undefined {
    const refund = this.refunds.get(refundId);
    return refund ? cloneRefund(refund) : undefined;
  }

  /**
   * Records a payment against an existing order (normally a captured Checkout
   * payment). Returned with a generated `pay_fake_…` id unless overridden.
   */
  recordPayment(input: FakePaymentInput): GatewayPayment {
    const order = this.orders.get(input.orderId);
    if (!order) {
      throw new Error(`Fake gateway has no order ${input.orderId}`);
    }
    const paymentId =
      input.id ?? `pay_fake_${this.instanceTag}_${String(++this.paymentCounter).padStart(6, '0')}`;
    const createdAt = input.createdAt ?? new Date();
    const status = input.status ?? 'captured';
    const payment: GatewayPayment = {
      id: paymentId,
      orderId: input.orderId,
      amountMinor: input.amountMinor,
      currency: input.currency ?? order.currency,
      status,
      createdAt,
      capturedAt: input.capturedAt !== undefined ? input.capturedAt : status === 'captured' ? createdAt : null,
    };
    this.payments.set(payment.id, payment);
    if (input.id) {
      const numeric = /^pay_fake_(?:[0-9a-f]+_)?(\d+)$/.exec(input.id);
      if (numeric?.[1]) this.paymentCounter = Math.max(this.paymentCounter, Number(numeric[1]));
    }
    return clonePayment(payment);
  }

  /** Simulates a successful Checkout payment for `orderId`. */
  captureOrder(
    orderId: string,
    overrides: Partial<Omit<FakePaymentInput, 'orderId'>> = {},
  ): GatewayPayment {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`Fake gateway has no order ${orderId}`);
    return this.recordPayment({
      orderId,
      amountMinor: order.amountMinor,
      ...overrides,
    });
  }

  /** Moves a fake refund to `processed` (what Razorpay reports after settlement). */
  processRefund(refundId: string, processedAt: Date = new Date()): GatewayRefund {
    const refund = this.refunds.get(refundId);
    if (!refund) throw new Error(`Fake gateway has no refund ${refundId}`);
    refund.status = 'processed';
    refund.processedAt = processedAt;
    refund.errorDescription = null;
    return cloneRefund(refund);
  }

  /** Moves a fake refund to `failed`. */
  failRefund(refundId: string, errorDescription = 'Refund failed at gateway.'): GatewayRefund {
    const refund = this.refunds.get(refundId);
    if (!refund) throw new Error(`Fake gateway has no refund ${refundId}`);
    refund.status = 'failed';
    refund.processedAt = null;
    refund.errorDescription = errorDescription;
    return cloneRefund(refund);
  }

  private enter(method: FakeGatewayMethod): void {
    this.callCounts.set(method, (this.callCounts.get(method) ?? 0) + 1);
    const queue = this.failureQueues.get(method);
    const next = queue?.shift();
    if (next) throw next;
  }

  async createOrder(input: CreateOrderInput): Promise<GatewayOrder> {
    this.enter('createOrder');
    const existingId = this.orderByReceipt.get(input.receipt);
    if (existingId) {
      const existing = this.orders.get(existingId);
      if (existing) return cloneOrder(existing);
    }
    const orderId = `${this.orderIdPrefix}${this.instanceTag}_${String(++this.orderCounter).padStart(6, '0')}`;
    const order: GatewayOrder = {
      id: orderId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      receipt: input.receipt,
      status: 'created',
      notes: { ...input.notes },
      createdAt: new Date(),
    };
    this.orders.set(orderId, order);
    this.orderByReceipt.set(input.receipt, orderId);
    return cloneOrder(order);
  }

  async findOrderByReceipt(receipt: string): Promise<GatewayOrder | null> {
    this.enter('findOrderByReceipt');
    const orderId = this.orderByReceipt.get(receipt);
    if (!orderId) return null;
    const order = this.orders.get(orderId);
    return order ? cloneOrder(order) : null;
  }

  async fetchPayment(paymentId: string): Promise<GatewayPayment> {
    this.enter('fetchPayment');
    const payment = this.payments.get(paymentId);
    if (!payment) {
      throw new GatewayError('Payment not found at gateway.', { httpStatus: 404, gatewayCode: 'NOT_FOUND' });
    }
    return clonePayment(payment);
  }

  async listOrderPayments(orderId: string): Promise<GatewayPayment[]> {
    this.enter('listOrderPayments');
    if (!this.orders.has(orderId)) {
      throw new GatewayError('Order not found at gateway.', { httpStatus: 404, gatewayCode: 'NOT_FOUND' });
    }
    return [...this.payments.values()]
      .filter((payment) => payment.orderId === orderId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(clonePayment);
  }

  async createRefund(input: CreateRefundInput): Promise<GatewayRefund> {
    this.enter('createRefund');
    const existingId = this.refundByIdempotencyKey.get(input.idempotencyKey);
    if (existingId) {
      const existing = this.refunds.get(existingId);
      if (existing) return cloneRefund(existing);
    }
    if (!this.payments.has(input.paymentId)) {
      throw new GatewayError('Payment not found at gateway.', { httpStatus: 404, gatewayCode: 'NOT_FOUND' });
    }
    const refundId = `rfnd_fake_${this.instanceTag}_${String(++this.refundCounter).padStart(6, '0')}`;
    const refund: GatewayRefund = {
      id: refundId,
      paymentId: input.paymentId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      status: 'pending',
      createdAt: new Date(),
      processedAt: null,
      errorDescription: null,
      notes: { ...input.notes },
    };
    this.refunds.set(refundId, refund);
    this.refundByIdempotencyKey.set(input.idempotencyKey, refundId);
    return cloneRefund(refund);
  }

  async fetchRefund(refundId: string): Promise<GatewayRefund> {
    this.enter('fetchRefund');
    const refund = this.refunds.get(refundId);
    if (!refund) {
      throw new GatewayError('Refund not found at gateway.', { httpStatus: 404, gatewayCode: 'NOT_FOUND' });
    }
    return cloneRefund(refund);
  }

  async listPaymentRefunds(paymentId: string): Promise<GatewayRefund[]> {
    this.enter('listPaymentRefunds');
    return [...this.refunds.values()]
      .filter((refund) => refund.paymentId === paymentId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(cloneRefund);
  }

  async listPayments(range: GatewayDateRange): Promise<GatewayPayment[]> {
    this.enter('listPayments');
    return [...this.payments.values()]
      .filter((payment) => inRange(payment.createdAt, range))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(clonePayment);
  }

  async listRefunds(range: GatewayDateRange): Promise<GatewayRefund[]> {
    this.enter('listRefunds');
    return [...this.refunds.values()]
      .filter((refund) => inRange(refund.createdAt, range))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(cloneRefund);
  }
}
