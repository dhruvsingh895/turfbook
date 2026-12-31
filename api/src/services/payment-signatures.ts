import { createHmac, timingSafeEqual } from 'node:crypto';

const HEX_PATTERN = /^[0-9a-f]{64}$/i;

export function hmacSha256Hex(secret: string, data: string | Buffer): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

/** Constant-time comparison of a computed lowercase hex digest with a client-supplied hex signature. */
export function hexDigestEquals(expectedHex: string, provided: string | undefined | null): boolean {
  if (typeof provided !== 'string') return false;
  const candidate = provided.trim();
  if (!HEX_PATTERN.test(candidate)) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = Buffer.from(candidate, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Razorpay Checkout handler signature: hex HMAC-SHA256 of
 * "<razorpay_order_id>|<razorpay_payment_id>" using the key secret.
 */
export function verifyCheckoutSignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  keySecret: string | undefined;
}): boolean {
  if (!params.keySecret) return false;
  const expected = hmacSha256Hex(params.keySecret, `${params.orderId}|${params.paymentId}`);
  return hexDigestEquals(expected, params.signature);
}

/**
 * Razorpay webhook signature: hex HMAC-SHA256 of the exact raw request bytes
 * using the webhook secret.
 */
export function verifyWebhookSignature(params: {
  rawBody: Buffer;
  signature: string | undefined;
  webhookSecret: string | undefined;
}): boolean {
  if (!params.webhookSecret) return false;
  const expected = hmacSha256Hex(params.webhookSecret, params.rawBody);
  return hexDigestEquals(expected, params.signature);
}
