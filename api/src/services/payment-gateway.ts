export interface GatewayOrder {
  id: string;
  amountMinor: number;
  currency: string;
  receipt: string;
  status: string;
  notes: Record<string, string>;
  createdAt: Date;
}

export interface GatewayPayment {
  id: string;
  orderId: string | null;
  amountMinor: number;
  currency: string;
  status: string;
  createdAt: Date;
  capturedAt: Date | null;
}

export interface GatewayRefund {
  id: string;
  paymentId: string;
  amountMinor: number;
  currency: string;
  status: string;
  createdAt: Date;
  processedAt: Date | null;
  errorDescription: string | null;
  notes: Record<string, string>;
}

export interface CreateOrderInput {
  amountMinor: number;
  currency: 'INR';
  receipt: string;
  notes: Record<string, string>;
}

export interface CreateRefundInput {
  paymentId: string;
  amountMinor: number;
  currency: 'INR';
  /** Sent as X-Refund-Idempotency; only letters, digits, hyphens and underscores. */
  idempotencyKey: string;
  notes: Record<string, string>;
}

export interface GatewayDateRange {
  from: Date;
  to: Date;
}

/**
 * The payment gateway boundary. The Razorpay adapter speaks HTTP to Razorpay's
 * REST API; the fake adapter implements the same contract in memory for tests
 * and local smoke runs. All amounts are integer paise.
 */
export interface PaymentGateway {
  /** Value stored in payments.provider / reconciliation runs (e.g. "razorpay"). */
  readonly provider: string;
  /** Public key id safe to return to the browser for Checkout. */
  readonly publicKeyId: string;

  createOrder(input: CreateOrderInput): Promise<GatewayOrder>;
  findOrderByReceipt(receipt: string): Promise<GatewayOrder | null>;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
  listOrderPayments(orderId: string): Promise<GatewayPayment[]>;

  createRefund(input: CreateRefundInput): Promise<GatewayRefund>;
  fetchRefund(refundId: string): Promise<GatewayRefund>;
  listPaymentRefunds(paymentId: string): Promise<GatewayRefund[]>;

  listPayments(range: GatewayDateRange): Promise<GatewayPayment[]>;
  listRefunds(range: GatewayDateRange): Promise<GatewayRefund[]>;
}

export interface GatewayErrorOptions {
  httpStatus?: number | null;
  gatewayCode?: string | null;
  /**
   * True when the gateway definitively rejected the request (4xx other than
   * timeout/rate-limit). False for timeouts, network errors and 5xx responses,
   * where the outcome is unknown and must be retried with the same key.
   */
  definite?: boolean;
  cause?: unknown;
}

export class GatewayError extends Error {
  readonly httpStatus: number | null;
  readonly gatewayCode: string | null;
  readonly definite: boolean;

  constructor(message: string, options: GatewayErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'GatewayError';
    this.httpStatus = options.httpStatus ?? null;
    this.gatewayCode = options.gatewayCode ?? null;
    if (options.definite !== undefined) {
      this.definite = options.definite;
    } else {
      const status = this.httpStatus;
      this.definite =
        status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
    }
  }

  get notFound(): boolean {
    return this.httpStatus === 404;
  }
}

export function isGatewayError(error: unknown): error is GatewayError {
  return error instanceof GatewayError;
}

/**
 * Accepts only characters Razorpay allows in X-Refund-Idempotency and enforces
 * its 10-character minimum. Services generate keys; this is a last-line guard.
 */
export function isValidRefundIdempotencyKey(value: string): boolean {
  return /^[A-Za-z0-9_-]{10,}$/.test(value);
}
