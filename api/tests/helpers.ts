import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import request from 'supertest';
import { createApp } from '../src/app';
import { createPool } from '../src/db/pool';
import { createRedis } from '../src/redis';
import { DemoPaymentGateway } from '../src/services/demo-gateway';
import { FakePaymentGateway } from '../src/services/fake-gateway';
import { hashPassword } from '../src/services/password';
import { hmacSha256Hex } from '../src/services/payment-signatures';
import { addDays, hhmmToMinutes, localMinuteToInstant, todayInZone } from '../src/services/time';

export const TEST_ORIGIN = 'http://localhost:5173';
export const DEFAULT_PASSWORD = 'correct horse battery staple';
export const TEST_RAZORPAY_KEY_ID = 'rzp_test_fake_key';
export const TEST_RAZORPAY_KEY_SECRET = 'test_key_secret';
export const TEST_RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret';

export interface BaseTestContext {
  app: Express;
  pool: Pool;
  redis: Redis;
  close: () => Promise<void>;
}

export interface TestContext extends BaseTestContext {
  gateway: FakePaymentGateway;
}

export interface DemoTestContext extends BaseTestContext {
  gateway: DemoPaymentGateway;
}

async function closeContext(pool: Pool, redis: Redis): Promise<void> {
  await pool.end();
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

export function createTestContext(): TestContext {
  const pool = createPool();
  const redis = createRedis();
  const gateway = new FakePaymentGateway(TEST_RAZORPAY_KEY_ID);
  const app = createApp({ pool, redis, gateway });
  return {
    app,
    pool,
    redis,
    gateway,
    close: () => closeContext(pool, redis),
  };
}

/** Creates an app wired to the DB-backed simulated demo gateway. */
export function createDemoTestContext(): DemoTestContext {
  const pool = createPool();
  const redis = createRedis();
  const gateway = new DemoPaymentGateway(pool);
  const app = createApp({ pool, redis, gateway });
  return {
    app,
    pool,
    redis,
    gateway,
    close: () => closeContext(pool, redis),
  };
}

async function truncateState(ctx: BaseTestContext): Promise<void> {
  await ctx.pool.query(
    `TRUNCATE TABLE audit_logs, outbox_messages, webhook_events, reconciliation_issues, reconciliation_runs,
       idempotency_keys, refunds, payments, waitlist_entries, reservations,
       turf_peak_prices, turf_opening_hours, turfs, owner_applications, sessions, users RESTART IDENTITY CASCADE`,
  );
  await ctx.redis.flushdb();
}

/** Clears all transactional data and Redis keys between tests. */
export async function resetState(ctx: TestContext): Promise<void> {
  await truncateState(ctx);
  ctx.gateway.reset();
}

/** Clears all transactional data and Redis keys for a demo-gateway test context. */
export async function resetDemoState(ctx: DemoTestContext): Promise<void> {
  await truncateState(ctx);
}

export interface RegisteredPlayer {
  agent: ReturnType<typeof request.agent>;
  email: string;
  password: string;
  fullName: string;
  user: { id: string; email: string; fullName: string; role: string };
  res: request.Response;
}

export async function registerPlayer(
  ctx: BaseTestContext,
  overrides: { email?: string; password?: string; fullName?: string } = {},
): Promise<RegisteredPlayer> {
  const email = overrides.email ?? `player-${randomUUID()}@example.com`;
  const password = overrides.password ?? DEFAULT_PASSWORD;
  const fullName = overrides.fullName ?? 'Test Player';
  const agent = request.agent(ctx.app);
  const res = await agent.post('/api/v1/auth/register').set('Origin', TEST_ORIGIN).send({ fullName, email, password });
  if (res.status !== 201) {
    throw new Error(`registerPlayer failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return { agent, email, password, fullName, user: res.body.data.user, res };
}

export async function loginAgent(
  ctx: BaseTestContext,
  email: string,
  password: string = DEFAULT_PASSWORD,
): Promise<{ agent: ReturnType<typeof request.agent>; res: request.Response }> {
  const agent = request.agent(ctx.app);
  const res = await agent.post('/api/v1/auth/login').set('Origin', TEST_ORIGIN).send({ email, password });
  if (res.status !== 200) {
    throw new Error(`loginAgent failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return { agent, res };
}

export async function insertUser(
  ctx: BaseTestContext,
  options: {
    email?: string;
    password?: string;
    role?: 'PLAYER' | 'OWNER' | 'ADMIN';
    fullName?: string;
    isActive?: boolean;
  } = {},
): Promise<{ id: string; email: string; password: string }> {
  const email = (options.email ?? `user-${randomUUID()}@example.com`).toLowerCase();
  const password = options.password ?? DEFAULT_PASSWORD;
  const passwordHash = await hashPassword(password);
  const result = await ctx.pool.query<{ id: string; email: string }>(
    `INSERT INTO users (email, password_hash, full_name, role, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, email`,
    [email, passwordHash, options.fullName ?? 'Test User', options.role ?? 'PLAYER', options.isActive ?? true],
  );
  const row = result.rows[0];
  if (!row) throw new Error('insertUser returned no row');
  return { id: row.id, email: row.email, password };
}

export async function createAdminAgent(
  ctx: BaseTestContext,
): Promise<{ agent: ReturnType<typeof request.agent>; user: { id: string; email: string; password: string } }> {
  const user = await insertUser(ctx, { role: 'ADMIN', fullName: 'Admin User' });
  const { agent } = await loginAgent(ctx, user.email, user.password);
  return { agent, user };
}

/** Returns the named cookie's raw value from a response's Set-Cookie headers (or undefined). */
export function cookieValue(setCookie: string | string[] | undefined, name = 'turf_session'): string | undefined {
  if (!setCookie) return undefined;
  const headers = Array.isArray(setCookie) ? setCookie : [setCookie];
  const header = headers.find((entry) => entry.startsWith(`${name}=`));
  if (!header) return undefined;
  return header.split(';')[0]!.slice(name.length + 1);
}

export function cookieHeader(setCookie: string | string[] | undefined, name = 'turf_session'): string | undefined {
  const value = cookieValue(setCookie, name);
  return value === undefined ? undefined : `${name}=${value}`;
}

export const VALID_APPLICATION = {
  businessName: 'Asha Sports',
  contactPhone: '+91 90000 00001',
  note: 'Two turfs in Kothrud',
};

// --- Stage 3 fixtures ---

export const IST = 'Asia/Kolkata';

export async function createOwnerAgent(
  ctx: BaseTestContext,
  fullName = 'Turf Owner',
): Promise<{ agent: ReturnType<typeof request.agent>; user: { id: string; email: string; password: string } }> {
  const user = await insertUser(ctx, { role: 'OWNER', fullName });
  const { agent } = await loginAgent(ctx, user.email, user.password);
  return { agent, user };
}

/**
 * Valid POST /owner/turfs body: open every weekday 06:00-12:00 and 18:00-23:00
 * (60-minute slots), with an evening peak price of 150000 paise from 18:00-22:00.
 */
export function validTurfInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const openingHours: Array<Record<string, unknown>> = [];
  const peakPrices: Array<Record<string, unknown>> = [];
  for (let weekday = 0; weekday <= 6; weekday += 1) {
    openingHours.push({ weekday, opensAt: '06:00', closesAt: '12:00' });
    openingHours.push({ weekday, opensAt: '18:00', closesAt: '23:00' });
    peakPrices.push({ weekday, startsAt: '18:00', endsAt: '22:00', priceMinor: 150000 });
  }
  return {
    name: 'Green Field Turf',
    description: 'Floodlit 5-a-side turf near the metro.',
    address: '12 FC Road, Shivajinagar',
    city: 'Pune',
    sports: ['football', 'cricket'],
    timezone: IST,
    slotMinutes: 60,
    basePriceMinor: 100000,
    cancellationCutoffHours: 24,
    openingHours,
    peakPrices,
    ...overrides,
  };
}

/** Local calendar date `daysAhead` days from now in the given zone (default 7 days ahead in IST). */
export function futureDate(daysAhead = 7, zone = IST): string {
  return addDays(todayInZone(zone), daysAhead);
}

/** UTC instant of a local `HH:mm` on a local date in the zone. */
export function slotStartAt(localDate: string, time: string, zone = IST): string {
  return localMinuteToInstant(localDate, hhmmToMinutes(time), zone).toISOString();
}

/** Creates a turf as an owner and publishes it. Returns the published turf DTO. */
export async function createPublishedTurf(
  ctx: BaseTestContext,
  ownerAgent: ReturnType<typeof request.agent>,
  overrides: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const created = await ownerAgent
    .post('/api/v1/owner/turfs')
    .set('Origin', TEST_ORIGIN)
    .send(validTurfInput(overrides));
  if (created.status !== 201) {
    throw new Error(`createPublishedTurf create failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const published = await ownerAgent
    .patch(`/api/v1/owner/turfs/${created.body.data.id}`)
    .set('Origin', TEST_ORIGIN)
    .send({ status: 'ACTIVE' });
  if (published.status !== 200) {
    throw new Error(`createPublishedTurf publish failed: ${published.status} ${JSON.stringify(published.body)}`);
  }
  return published.body.data;
}

// --- Stage 4 payment / webhook / waitlist fixtures ---

type Agent = ReturnType<typeof request.agent>;

export function newIdempotencyKey(): string {
  return randomUUID();
}

/** POST /bookings and return the raw supertest response. */
export function postHold(
  agent: Agent,
  turfId: string,
  startAt: string,
  key: string = newIdempotencyKey(),
) {
  return agent
    .post('/api/v1/bookings')
    .set('Origin', TEST_ORIGIN)
    .set('Idempotency-Key', key)
    .send({ turfId, startAt });
}

export interface HoldFixture {
  bookingId: string;
  paymentId: string;
  amountMinor: number;
  booking: Record<string, any>;
  payment: Record<string, any>;
}

/** Creates a HELD booking for the player and returns ids/amounts. */
export async function createHoldFixture(
  ctx: BaseTestContext,
  playerAgent: Agent,
  turfId: string,
  startAt: string,
  key: string = newIdempotencyKey(),
): Promise<HoldFixture> {
  const res = await postHold(playerAgent, turfId, startAt, key);
  if (res.status !== 201) {
    throw new Error(`createHoldFixture failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  const { booking, payment } = res.body.data;
  return {
    bookingId: booking.id,
    paymentId: payment.id,
    amountMinor: booking.amountMinor,
    booking,
    payment,
  };
}

/** POST /bookings/:id/payment-order; throws unless the API returns 200. */
export async function createPaymentOrderFor(agent: Agent, bookingId: string): Promise<Record<string, any>> {
  const res = await agent.post(`/api/v1/bookings/${bookingId}/payment-order`).set('Origin', TEST_ORIGIN);
  if (res.status !== 200) {
    throw new Error(`createPaymentOrderFor failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.data;
}

export function checkoutSignature(orderId: string, paymentId: string): string {
  return hmacSha256Hex(TEST_RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`);
}

/** Simulates a captured Checkout payment at the gateway and verifies it via the API. */
export async function captureAndVerifyPayment(
  ctx: TestContext,
  playerAgent: Agent,
  orderId: string,
  overrides: { paymentId?: string; amountMinor?: number; currency?: string } = {},
): Promise<{ gatewayPayment: ReturnType<FakePaymentGateway['captureOrder']>; signature: string; res: request.Response }> {
  const gatewayPayment = ctx.gateway.captureOrder(orderId, overrides);
  const signature = checkoutSignature(orderId, gatewayPayment.id);
  const res = await playerAgent
    .post('/api/v1/payments/razorpay/verify')
    .set('Origin', TEST_ORIGIN)
    .send({ razorpayOrderId: orderId, razorpayPaymentId: gatewayPayment.id, razorpaySignature: signature });
  return { gatewayPayment, signature, res };
}

export interface ConfirmedBookingFixture extends HoldFixture {
  orderId: string;
  gatewayPaymentId: string;
  gatewayPayment: ReturnType<FakePaymentGateway['captureOrder']>;
}

/** Hold -> payment order -> captured Checkout payment -> verify CONFIRMED. */
export async function createConfirmedBooking(
  ctx: TestContext,
  playerAgent: Agent,
  turfId: string,
  startAt: string,
): Promise<ConfirmedBookingFixture> {
  const hold = await createHoldFixture(ctx, playerAgent, turfId, startAt);
  const order = await createPaymentOrderFor(playerAgent, hold.bookingId);
  const { gatewayPayment, res } = await captureAndVerifyPayment(ctx, playerAgent, order.razorpayOrderId);
  if (res.status !== 200 || res.body.data.bookingStatus !== 'CONFIRMED' || res.body.data.paymentStatus !== 'PAID') {
    throw new Error(`createConfirmedBooking verify failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return {
    ...hold,
    orderId: order.razorpayOrderId,
    gatewayPaymentId: gatewayPayment.id,
    gatewayPayment,
  };
}

/** Moves a hold's deadline into the past using database time. */
export async function expireHoldInDb(ctx: BaseTestContext, bookingId: string): Promise<void> {
  await ctx.pool.query(
    `UPDATE reservations SET hold_expires_at = now() - interval '1 second' WHERE id = $1 AND status = 'HELD'`,
    [bookingId],
  );
}

export interface WebhookSendOptions {
  /** undefined = sign with the test webhook secret; null = omit the header. */
  signature?: string | null;
  eventIdHeader?: string;
}

/** POSTs a raw JSON body to the Razorpay webhook route with an HMAC signature. */
export function sendWebhook(
  ctx: BaseTestContext,
  payload: unknown,
  options: WebhookSendOptions = {},
): request.Test {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const req = request(ctx.app)
    .post('/api/v1/webhooks/razorpay')
    .set('Content-Type', 'application/json');
  const signature =
    options.signature === undefined ? hmacSha256Hex(TEST_RAZORPAY_WEBHOOK_SECRET, raw) : options.signature;
  if (signature !== null) req.set('X-Razorpay-Signature', signature);
  if (options.eventIdHeader !== undefined) req.set('X-Razorpay-Event-Id', options.eventIdHeader);
  return req.send(raw);
}

export interface PaymentWebhookParams {
  eventId: string;
  orderId: string;
  paymentId: string;
  amountMinor: number;
  currency?: string;
  /** true -> order.paid, false -> payment.captured. */
  orderPaid?: boolean;
  status?: string;
  createdAt?: Date;
  capturedAt?: Date | null;
}

/** Builds a realistic payment.captured / order.paid webhook payload. */
export function paymentWebhookEvent(params: PaymentWebhookParams): Record<string, unknown> {
  const created = params.createdAt ?? new Date();
  const captured = params.capturedAt === undefined ? created : params.capturedAt;
  const orderId = params.orderId;
  const currency = params.currency ?? 'INR';
  const paymentEntity = {
    id: params.paymentId,
    order_id: orderId,
    amount: params.amountMinor,
    currency,
    status: params.status ?? 'captured',
    created_at: Math.floor(created.getTime() / 1000),
    captured_at: captured ? Math.floor(captured.getTime() / 1000) : null,
  };
  if (params.orderPaid) {
    return {
      id: params.eventId,
      event: 'order.paid',
      payload: {
        order: { entity: { id: orderId, amount: params.amountMinor, currency, status: 'paid' } },
        payment: { entity: paymentEntity },
      },
    };
  }
  return {
    id: params.eventId,
    event: 'payment.captured',
    payload: { payment: { entity: paymentEntity } },
  };
}

export interface RefundWebhookParams {
  eventId: string;
  event: 'refund.processed' | 'refund.failed';
  refundId: string;
  paymentId: string;
  amountMinor: number;
  currency?: string;
  status?: string;
  notes?: Record<string, string>;
  errorDescription?: string;
  processedAt?: Date;
}

/** Builds a realistic refund.processed / refund.failed webhook payload. */
export function refundWebhookEvent(params: RefundWebhookParams): Record<string, unknown> {
  const now = new Date();
  const processedAt = params.processedAt ?? now;
  return {
    id: params.eventId,
    event: params.event,
    payload: {
      refund: {
        entity: {
          id: params.refundId,
          payment_id: params.paymentId,
          amount: params.amountMinor,
          currency: params.currency ?? 'INR',
          status: params.status ?? (params.event === 'refund.processed' ? 'processed' : 'failed'),
          created_at: Math.floor(now.getTime() / 1000),
          processed_at:
            params.event === 'refund.processed' ? Math.floor(processedAt.getTime() / 1000) : null,
          error_description: params.errorDescription ?? null,
          notes: params.notes ?? {},
        },
      },
    },
  };
}
