import { logger } from '../logger';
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

const DEFAULT_BASE_URL = 'https://api.razorpay.com/v1';
const DEFAULT_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown, label: string): JsonObject {
  if (!isObject(value)) throw new GatewayError(`Unexpected Razorpay response for ${label}.`, { definite: false });
  return value;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new GatewayError(`Unexpected Razorpay response for ${label}.`, { definite: false });
  }
  return value;
}

function asOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new GatewayError(`Unexpected Razorpay response for ${label}.`, { definite: false });
  }
  return value;
}

function asNotes(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  const notes: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') notes[key] = item;
  }
  return notes;
}

/** Razorpay timestamps are Unix seconds; some fields arrive as numeric strings or null. */
function epochToDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const numeric = typeof value === 'string' ? Number(value) : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric) || numeric <= 0) return null;
  return new Date(numeric * 1000);
}

function mapOrder(raw: unknown): GatewayOrder {
  const data = asObject(raw, 'order');
  return {
    id: asString(data.id, 'order.id'),
    amountMinor: asInteger(data.amount, 'order.amount'),
    currency: asString(data.currency, 'order.currency'),
    receipt: asString(data.receipt, 'order.receipt'),
    status: asString(data.status, 'order.status'),
    notes: asNotes(data.notes),
    createdAt: epochToDate(data.created_at) ?? new Date(),
  };
}

function mapPayment(raw: unknown): GatewayPayment {
  const data = asObject(raw, 'payment');
  const createdAt = epochToDate(data.created_at) ?? new Date();
  const orderId = asOptionalString(data.order_id);
  const capturedAt = epochToDate(data.captured_at);
  return {
    id: asString(data.id, 'payment.id'),
    orderId,
    amountMinor: asInteger(data.amount, 'payment.amount'),
    currency: asString(data.currency, 'payment.currency'),
    status: asString(data.status, 'payment.status'),
    createdAt,
    capturedAt: capturedAt ?? (data.status === 'captured' ? createdAt : null),
  };
}

function mapRefund(raw: unknown): GatewayRefund {
  const data = asObject(raw, 'refund');
  return {
    id: asString(data.id, 'refund.id'),
    paymentId: asString(data.payment_id, 'refund.payment_id'),
    amountMinor: asInteger(data.amount, 'refund.amount'),
    currency: asString(data.currency, 'refund.currency'),
    status: asString(data.status, 'refund.status'),
    createdAt: epochToDate(data.created_at) ?? new Date(),
    processedAt: epochToDate(data.processed_at),
    errorDescription: asOptionalString(data.error_description) ?? asOptionalString(data.error),
    notes: asNotes(data.notes),
  };
}

function collectionItems(body: unknown, label: string): unknown[] {
  const data = asObject(body, label);
  if (!Array.isArray(data.items)) {
    throw new GatewayError(`Unexpected Razorpay response for ${label}.`, { definite: false });
  }
  return data.items;
}

export interface RazorpayGatewayOptions {
  keyId: string;
  keySecret: string;
  /** Override only for a proxy or contract tests; defaults to Razorpay's API. */
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Direct REST adapter for Razorpay. Deliberately uses Node's fetch instead of
 * the SDK so the network boundary and every retry/idempotency header stay
 * visible in this codebase.
 */
export class RazorpayPaymentGateway implements PaymentGateway {
  readonly provider = 'razorpay';
  readonly publicKeyId: string;

  private readonly keyId: string;
  private readonly keySecret: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RazorpayGatewayOptions) {
    if (!options.keyId || !options.keySecret) {
      throw new Error('RazorpayPaymentGateway requires keyId and keySecret.');
    }
    this.keyId = options.keyId;
    this.keySecret = options.keySecret;
    this.publicKeyId = options.keyId;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private authHeader(): string {
    return `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`, 'utf8').toString('base64')}`;
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    options: { query?: Record<string, string | number>; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        url.searchParams.set(key, String(value));
      }
    }

    const headers: Record<string, string> = {
      Authorization: this.authHeader(),
      Accept: 'application/json',
      ...options.headers,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      const isTimeout = name === 'TimeoutError' || name === 'AbortError';
      const message = isTimeout ? 'Razorpay request timed out.' : 'Razorpay could not be reached.';
      logger.warn('razorpay.request_failed', {
        method,
        path,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new GatewayError(message, { definite: false, cause: error });
    }

    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw new GatewayError('Failed to read the Razorpay response.', { definite: false, cause: error });
    }
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const errorObject = isObject(parsed) && isObject(parsed.error) ? parsed.error : null;
      const description =
        (errorObject && asOptionalString(errorObject.description)) ??
        (errorObject && asOptionalString(errorObject.reason)) ??
        `Razorpay returned HTTP ${response.status}.`;
      const code = errorObject ? asOptionalString(errorObject.code) : null;
      logger.warn('razorpay.request_rejected', {
        method,
        path,
        status: response.status,
        gatewayCode: code,
      });
      throw new GatewayError(description.slice(0, 300), {
        httpStatus: response.status,
        gatewayCode: code,
      });
    }

    if (parsed === null) {
      throw new GatewayError('Razorpay returned a non-JSON response.', { definite: false });
    }
    return parsed;
  }

  private async paginate(
    path: string,
    query: Record<string, string | number>,
    label: string,
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const skip = page * PAGE_SIZE;
      const body = await this.request('GET', path, { query: { ...query, count: PAGE_SIZE, skip } });
      const batch = collectionItems(body, label);
      items.push(...batch);
      if (batch.length < PAGE_SIZE) break;
    }
    return items;
  }

  async createOrder(input: CreateOrderInput): Promise<GatewayOrder> {
    try {
      // Razorpay's Orders API has no documented idempotency header. `receipt`
      // is unique per merchant account, so a duplicate returns 400; recover the
      // already-created order by receipt instead of failing the request.
      const body = await this.request('POST', '/orders', {
        body: {
          amount: input.amountMinor,
          currency: input.currency,
          receipt: input.receipt,
          notes: input.notes,
        },
      });
      return mapOrder(body);
    } catch (error) {
      if (error instanceof GatewayError && (error.httpStatus === 400 || error.httpStatus === 409)) {
        const existing = await this.findOrderByReceipt(input.receipt);
        if (existing) return existing;
      }
      throw error;
    }
  }

  async findOrderByReceipt(receipt: string): Promise<GatewayOrder | null> {
    const body = await this.request('GET', '/orders', { query: { receipt } });
    const items = collectionItems(body, 'orders');
    if (items.length === 0) return null;
    return mapOrder(items[0]);
  }

  async fetchPayment(paymentId: string): Promise<GatewayPayment> {
    const body = await this.request('GET', `/payments/${encodeURIComponent(paymentId)}`);
    return mapPayment(body);
  }

  async listOrderPayments(orderId: string): Promise<GatewayPayment[]> {
    const body = await this.request('GET', `/orders/${encodeURIComponent(orderId)}/payments`);
    return collectionItems(body, 'order payments').map(mapPayment);
  }

  async createRefund(input: CreateRefundInput): Promise<GatewayRefund> {
    const body = await this.request('POST', `/payments/${encodeURIComponent(input.paymentId)}/refunds`, {
      headers: { 'X-Refund-Idempotency': input.idempotencyKey },
      body: {
        amount: input.amountMinor,
        currency: input.currency,
        notes: input.notes,
      },
    });
    return mapRefund(body);
  }

  async fetchRefund(refundId: string): Promise<GatewayRefund> {
    const body = await this.request('GET', `/refunds/${encodeURIComponent(refundId)}`);
    return mapRefund(body);
  }

  async listPaymentRefunds(paymentId: string): Promise<GatewayRefund[]> {
    const body = await this.request('GET', `/payments/${encodeURIComponent(paymentId)}/refunds`);
    return collectionItems(body, 'payment refunds').map(mapRefund);
  }

  async listPayments(range: GatewayDateRange): Promise<GatewayPayment[]> {
    const from = Math.floor(range.from.getTime() / 1000);
    const to = Math.ceil(range.to.getTime() / 1000);
    const items = await this.paginate('/payments', { from, to }, 'payments');
    return items.map(mapPayment);
  }

  async listRefunds(range: GatewayDateRange): Promise<GatewayRefund[]> {
    const from = Math.floor(range.from.getTime() / 1000);
    const to = Math.ceil(range.to.getTime() / 1000);
    const items = await this.paginate('/refunds', { from, to }, 'refunds');
    return items.map(mapRefund);
  }
}
