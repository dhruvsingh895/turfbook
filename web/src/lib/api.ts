import type { PaginationDto } from '../types';

const API_BASE = '/api/v1';

let serverOffsetMs = 0;

function recordServerTime(response: Response): void {
  const header = response.headers.get('x-server-time');
  if (!header) return;
  const parsed = Date.parse(header);
  if (!Number.isNaN(parsed)) {
    serverOffsetMs = parsed - Date.now();
  }
}

/**
 * Best estimate of the API server's clock. Every response carries
 * X-Server-Time, so countdowns stay right even if the browser clock is skewed.
 */
export function serverNow(): number {
  return Date.now() + serverOffsetMs;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly requestId: string | null;
  readonly retryAfterSeconds: number | null;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    details?: unknown;
    requestId?: string | null;
    retryAfterSeconds?: number | null;
  }) {
    super(params.message);
    this.name = 'ApiError';
    this.status = params.status;
    this.code = params.code;
    this.details = params.details;
    this.requestId = params.requestId ?? null;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
  }
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ApiResult<T> {
  data: T;
  pagination?: PaginationDto;
  status: number;
}

interface ErrorEnvelope {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
    requestId?: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function api<T>(path: string, options: ApiOptions = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: 'include',
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: 'Could not reach the API server. Check that it is running, then try again.',
    });
  }

  recordServerTime(response);

  let payload: unknown = null;
  if (response.status !== 204) {
    const text = await response.text();
    if (text.length > 0) {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        payload = null;
      }
    }
  }

  if (!response.ok) {
    const envelope = isRecord(payload) ? (payload as ErrorEnvelope) : {};
    const error = isRecord(envelope.error) ? envelope.error : undefined;
    const retryAfter = response.headers.get('retry-after');
    throw new ApiError({
      status: response.status,
      code: typeof error?.code === 'string' ? error.code : 'REQUEST_FAILED',
      message:
        typeof error?.message === 'string' && error.message.length > 0
          ? error.message
          : `Request failed with status ${response.status}.`,
      details: error?.details,
      requestId: typeof error?.requestId === 'string' ? error.requestId : null,
      retryAfterSeconds: retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : null,
    });
  }

  if (response.status === 204) {
    return { data: undefined as T, status: 204 };
  }

  if (isRecord(payload) && 'data' in payload) {
    const pagination = isRecord(payload.pagination)
      ? (payload.pagination as unknown as PaginationDto)
      : undefined;
    return {
      data: payload.data as T,
      pagination,
      status: response.status,
    };
  }

  return { data: payload as T, status: response.status };
}

export function buildQuery(
  params: Record<string, string | number | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text.length === 0) continue;
    search.set(key, text);
  }
  const query = search.toString();
  return query.length > 0 ? `?${query}` : '';
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const random = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `idem-${random}-${random}`;
}

export function errorMessage(error: unknown, fallback = 'Something went wrong.'): string {
  if (error instanceof ApiError) {
    const fieldMessages = extractFieldMessages(error.details);
    if (fieldMessages.length > 0) {
      return `${error.message} ${fieldMessages.join(' ')}`;
    }
    if (error.code === 'RATE_LIMITED' && error.retryAfterSeconds) {
      return `${error.message} Try again in ${error.retryAfterSeconds}s.`;
    }
    return error.message;
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function extractFieldMessages(details: unknown): string[] {
  if (!isRecord(details)) return [];
  const fields = details.fields;
  if (!Array.isArray(fields)) return [];
  const messages: string[] = [];
  for (const field of fields) {
    if (!isRecord(field)) continue;
    const path = typeof field.path === 'string' ? field.path : '';
    const message = typeof field.message === 'string' ? field.message : '';
    if (!message) continue;
    messages.push(path && path !== 'body' ? `${path}: ${message}` : message);
  }
  return messages;
}
