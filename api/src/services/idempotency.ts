import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AppError } from '../http/errors';

export interface IdempotencyStartResult {
  kind: 'proceed' | 'replay';
  response?: { status: number; body: unknown };
}

interface IdempotencyRow {
  status: 'IN_PROGRESS' | 'COMPLETED';
  request_hash: string;
  response_status: number | null;
  response_body: unknown;
  expired: boolean;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
}

/** SHA-256 of the canonical JSON (sorted keys, no undefined) of the validated request body. */
export function hashRequestBody(body: unknown): string {
  return createHash('sha256').update(stableStringify(body), 'utf8').digest('hex');
}

/**
 * Starts an idempotent operation inside the caller's transaction. The idempotency
 * row is inserted in the same transaction as the business change, so a failed or
 * rolled-back request leaves no trace and may be retried with the same key.
 *
 * A concurrent duplicate blocks on the primary-key insert until the first
 * transaction commits or rolls back:
 * - committed: the duplicate sees the COMPLETED row and replays the stored response;
 * - rolled back: the duplicate's insert succeeds and it executes normally.
 */
export async function beginIdempotent(
  client: PoolClient,
  params: { userId: string; scope: string; key: string; requestHash: string },
): Promise<IdempotencyStartResult> {
  const { userId, scope, key, requestHash } = params;

  const inserted = await client.query(
    `INSERT INTO idempotency_keys (user_id, scope, key, request_hash)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, scope, key) DO NOTHING
     RETURNING key`,
    [userId, scope, key, requestHash],
  );
  if ((inserted.rowCount ?? 0) > 0) {
    return { kind: 'proceed' };
  }

  const existingResult = await client.query<IdempotencyRow>(
    `SELECT status, request_hash, response_status, response_body, (expires_at <= now()) AS expired
       FROM idempotency_keys
      WHERE user_id = $1 AND scope = $2 AND key = $3
      FOR UPDATE`,
    [userId, scope, key],
  );
  const existing = existingResult.rows[0];
  if (!existing) {
    // The row vanished between the insert and the select (for example a cleanup job).
    await client.query(
      `INSERT INTO idempotency_keys (user_id, scope, key, request_hash) VALUES ($1, $2, $3, $4)`,
      [userId, scope, key, requestHash],
    );
    return { kind: 'proceed' };
  }

  if (existing.expired) {
    // Keys live for 24 hours; after that the same key is treated as a fresh request.
    await client.query(
      `UPDATE idempotency_keys
          SET request_hash = $4, status = 'IN_PROGRESS', response_status = NULL, response_body = NULL,
              created_at = now(), completed_at = NULL, expires_at = now() + interval '24 hours'
        WHERE user_id = $1 AND scope = $2 AND key = $3`,
      [userId, scope, key, requestHash],
    );
    return { kind: 'proceed' };
  }

  if (existing.request_hash !== requestHash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request.', {
      details: { reason: 'body_mismatch' },
    });
  }
  if (existing.status === 'IN_PROGRESS' || existing.response_status === null || existing.response_body === null) {
    throw new AppError(409, 'REQUEST_IN_PROGRESS', 'A request with this Idempotency-Key is still in progress. Please retry shortly.');
  }
  return {
    kind: 'replay',
    response: { status: existing.response_status, body: existing.response_body },
  };
}

/** Stores the completed response on the idempotency row (same transaction as the business change). */
export async function completeIdempotent(
  client: PoolClient,
  params: { userId: string; scope: string; key: string; status: number; body: unknown },
): Promise<void> {
  const { userId, scope, key, status, body } = params;
  await client.query(
    `UPDATE idempotency_keys
        SET status = 'COMPLETED', response_status = $4, response_body = $5::jsonb, completed_at = now()
      WHERE user_id = $1 AND scope = $2 AND key = $3`,
    [userId, scope, key, status, JSON.stringify(body)],
  );
}
