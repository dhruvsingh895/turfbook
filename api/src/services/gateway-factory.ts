import type { Pool } from 'pg';
import { config } from '../config';
import { DemoPaymentGateway } from './demo-gateway';
import { FakePaymentGateway } from './fake-gateway';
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
import { RazorpayPaymentGateway } from './razorpay-gateway';

/**
 * Stand-in used in local development when PAYMENT_GATEWAY=razorpay but keys are
 * not configured yet. Every gateway operation fails with a retryable 502 at the
 * route layer, while health, auth, turfs, and booking holds still work.
 */
class UnconfiguredPaymentGateway implements PaymentGateway {
  readonly provider = 'razorpay';
  readonly publicKeyId: string;

  constructor(publicKeyId: string | undefined) {
    this.publicKeyId = publicKeyId ?? '';
  }

  private unavailable(): never {
    throw new GatewayError('Razorpay test keys are not configured on the server.', { definite: false });
  }

  async createOrder(_input: CreateOrderInput): Promise<GatewayOrder> {
    this.unavailable();
  }

  async findOrderByReceipt(_receipt: string): Promise<GatewayOrder | null> {
    this.unavailable();
  }

  async fetchPayment(_paymentId: string): Promise<GatewayPayment> {
    this.unavailable();
  }

  async listOrderPayments(_orderId: string): Promise<GatewayPayment[]> {
    this.unavailable();
  }

  async createRefund(_input: CreateRefundInput): Promise<GatewayRefund> {
    this.unavailable();
  }

  async fetchRefund(_refundId: string): Promise<GatewayRefund> {
    this.unavailable();
  }

  async listPaymentRefunds(_paymentId: string): Promise<GatewayRefund[]> {
    this.unavailable();
  }

  async listPayments(_range: GatewayDateRange): Promise<GatewayPayment[]> {
    this.unavailable();
  }

  async listRefunds(_range: GatewayDateRange): Promise<GatewayRefund[]> {
    this.unavailable();
  }
}

export function createPaymentGateway(pool: Pool): PaymentGateway {
  if (config.paymentGateway === 'demo') {
    return new DemoPaymentGateway(pool);
  }
  if (config.paymentGateway === 'fake') {
    return new FakePaymentGateway(config.razorpayKeyId);
  }
  if (!config.razorpayKeyId || !config.razorpayKeySecret) {
    return new UnconfiguredPaymentGateway(config.razorpayKeyId);
  }
  return new RazorpayPaymentGateway({
    keyId: config.razorpayKeyId,
    keySecret: config.razorpayKeySecret,
  });
}

export function isFakeGateway(gateway: PaymentGateway): gateway is FakePaymentGateway {
  return gateway instanceof FakePaymentGateway;
}

export function isDemoGateway(gateway: PaymentGateway): gateway is DemoPaymentGateway {
  return gateway instanceof DemoPaymentGateway;
}
