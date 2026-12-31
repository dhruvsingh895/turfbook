import { randomUUID } from 'node:crypto';
import { ADMIN_EMAIL, ADMIN_PASSWORD, API_ORIGIN, WEB_ORIGIN } from './env';

export interface ApiResponse<T = any> {
  status: number;
  ok: boolean;
  body: {
    data?: T;
    error?: { code?: string; message?: string; details?: unknown };
    pagination?: { page: number; limit: number; total: number; totalPages: number };
  } | null;
  text: string;
}

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  idempotencyKey?: string;
}

/**
 * Minimal cookie-jar API client for fixtures. It talks to the E2E API over
 * loopback and sends the browser Origin so production Origin checks still run.
 */
export class ApiClient {
  private cookies = new Map<string, string>();

  async request<T = any>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { Origin: WEB_ORIGIN, ...options.headers };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
    const cookieHeader = [...this.cookies.entries()]
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
    if (cookieHeader) headers.Cookie = cookieHeader;

    const response = await fetch(`${API_ORIGIN}/api/v1${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    const setCookies =
      typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      if (!pair) continue;
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      const expired = /max-age=0/i.test(raw) || value === '';
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }

    const text = await response.text();
    let body: ApiResponse<T>['body'] = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as ApiResponse<T>['body'];
      } catch {
        body = null;
      }
    }
    return { status: response.status, ok: response.ok, body, text };
  }

  async expectOk<T = any>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const result = await this.request<T>(method, path, options);
    if (!result.ok) {
      throw new Error(
        `${method} /api/v1${path} failed with HTTP ${result.status}: ${result.text.slice(0, 500)}`,
      );
    }
    return result.body?.data as T;
  }

  async register(fullName: string, email: string, password: string): Promise<{ id: string; email: string; role: string }> {
    return this.expectOk('POST', '/auth/register', {
      body: { fullName, email, password },
    });
  }

  async login(email: string, password: string): Promise<{ id: string; email: string; role: string }> {
    return this.expectOk('POST', '/auth/login', { body: { email, password } });
  }

  async submitOwnerApplication(businessName: string, contactPhone: string, note?: string) {
    return this.expectOk('POST', '/owner-applications', {
      body: { businessName, contactPhone, ...(note ? { note } : {}) },
    });
  }
}

let accountCounter = 0;

export const E2E_PASSWORD = 'E2ePassword!2026';

export interface TestAccount {
  client: ApiClient;
  email: string;
  password: string;
  fullName: string;
  userId: string;
}

export async function registerAccount(prefix: string, roleLabel = 'Player'): Promise<TestAccount> {
  accountCounter += 1;
  const suffix = `${Date.now().toString(36).slice(-5)}${accountCounter}`;
  const email = `${prefix}.${suffix}@example.test`;
  const fullName = `${roleLabel} ${suffix}`;
  const client = new ApiClient();
  const user = await client.register(fullName, email, E2E_PASSWORD);
  return { client, email, password: E2E_PASSWORD, fullName, userId: user.id };
}

export async function resetState(): Promise<void> {
  const response = await fetch(`${API_ORIGIN}/api/v1/__e2e__/reset`, { method: 'POST' });
  if (!response.ok) {
    throw new Error(`E2E reset failed with HTTP ${response.status}: ${await response.text()}`);
  }
}

export async function e2eControl<T = any>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API_ORIGIN}/api/v1/__e2e__${path}`, {
    method: 'POST',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`E2E control ${path} failed with HTTP ${response.status}: ${text.slice(0, 500)}`);
  }
  return JSON.parse(text) as T;
}

export interface CapturedPayment {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
  amountMinor: number;
}

export function captureOrder(orderId: string): Promise<CapturedPayment> {
  return e2eControl<CapturedPayment>('/payments/capture', { orderId });
}

export function processRefunds(): Promise<{ data: Record<string, number> }> {
  return e2eControl('/refunds/process');
}

export function processReconciliation(): Promise<{
  data: Array<{ id: string; status: string; issuesFound: number }>;
}> {
  return e2eControl('/reconciliation/process');
}

export async function loginAdminClient(): Promise<ApiClient> {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD are required for admin fixtures.');
  }
  const client = new ApiClient();
  await client.login(ADMIN_EMAIL, ADMIN_PASSWORD);
  return client;
}

export async function approvePendingApplication(
  adminClient: ApiClient,
  businessName: string,
): Promise<{ id: string }> {
  const applications = await adminClient.expectOk<any[]>(
    'GET',
    '/admin/owner-applications?status=PENDING&limit=100',
  );
  const match = applications.find((item) => item.businessName === businessName);
  if (!match) throw new Error(`Pending owner application not found for "${businessName}".`);
  return adminClient.expectOk('POST', `/admin/owner-applications/${match.id}/approve`, { body: {} });
}

export interface TurfFixtureOptions {
  name: string;
  city?: string;
  sports?: string[];
  description?: string;
}

export async function createPublishedTurf(
  ownerClient: ApiClient,
  options: TurfFixtureOptions,
): Promise<{ id: string; name: string; timezone: string }> {
  const openingHours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
    weekday,
    opensAt: '06:00',
    closesAt: '23:00',
  }));
  const created = await ownerClient.expectOk('POST', '/owner/turfs', {
    body: {
      name: options.name,
      description: options.description ?? 'Floodlit turf used by the committed browser E2E suite.',
      address: '12 FC Road, Shivajinagar',
      city: options.city ?? 'Pune',
      sports: options.sports ?? ['football'],
      timezone: 'Asia/Kolkata',
      slotMinutes: 60,
      basePriceMinor: 100000,
      cancellationCutoffHours: 24,
      openingHours,
      peakPrices: [],
    },
  });
  const active = await ownerClient.expectOk('PATCH', `/owner/turfs/${created.id}`, {
    body: { status: 'ACTIVE' },
  });
  return { id: active.id, name: active.name, timezone: active.timezone };
}

export interface SeededPublishedTurf {
  admin: ApiClient;
  owner: TestAccount;
  businessName: string;
  turf: { id: string; name: string; timezone: string };
}

/** Seeds an approved owner and one published turf through the real API. */
export async function seedPublishedTurf(name: string): Promise<SeededPublishedTurf> {
  const admin = await loginAdminClient();
  const owner = await registerAccount('owner', 'Owner');
  const businessName = `E2E Sports ${Date.now().toString(36)}`;
  await owner.client.submitOwnerApplication(businessName, '+91 9000000001', 'E2E fixture venue.');
  await approvePendingApplication(admin, businessName);
  const turf = await createPublishedTurf(owner.client, { name });
  return { admin, owner, businessName, turf };
}

export async function createHold(
  playerClient: ApiClient,
  turfId: string,
  startAt: string,
): Promise<any> {
  const result = await playerClient.expectOk('POST', '/bookings', {
    idempotencyKey: randomUUID(),
    body: { turfId, startAt },
  });
  return result.booking;
}

export async function createPaidBookingViaApi(
  ownerClient: ApiClient,
  playerClient: ApiClient,
  turfId: string,
  startAt: string,
): Promise<{ bookingId: string; paymentId: string }> {
  const hold = await createHold(playerClient, turfId, startAt);
  const order = await playerClient.expectOk('POST', `/bookings/${hold.id}/payment-order`);
  const captured = await captureOrder(order.razorpayOrderId);
  await playerClient.expectOk('POST', '/payments/razorpay/verify', {
    body: {
      razorpayOrderId: captured.razorpayOrderId,
      razorpayPaymentId: captured.razorpayPaymentId,
      razorpaySignature: captured.razorpaySignature,
    },
  });
  return { bookingId: hold.id, paymentId: captured.razorpayPaymentId };
}

// --- Date helpers (turf fixture timezone is always Asia/Kolkata) ---

export function todayInZone(timeZone = 'Asia/Kolkata'): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((part) => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function addDays(dateText: string, days: number): string {
  const date = new Date(`${dateText}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Future local date (default +3 days) safe for holds, blocks and waitlist tests. */
export function futureLocalDate(days = 3): string {
  return addDays(todayInZone('Asia/Kolkata'), days);
}

/** Converts an Asia/Kolkata local date + HH:mm into a UTC ISO timestamp. */
export function kolkataStartAt(dateText: string, hhmm = '06:00'): string {
  return new Date(`${dateText}T${hhmm}:00+05:30`).toISOString();
}
