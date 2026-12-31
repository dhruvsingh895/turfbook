import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Redis } from 'ioredis';
import { config } from '../config';
import { isPgError } from '../db/errors';
import { withTransaction } from '../db/pool';
import type { OwnerApplicationDto, UserDto } from '../domain/types';
import { AppError } from '../http/errors';
import { hashSessionToken } from '../http/middleware/authenticate';
import type { LoginInput, RegisterInput } from '../http/schemas';
import { toOwnerApplicationDto, type OwnerApplicationRow } from './owner-application-dto';
import { getDummyHash, hashPassword, verifyPassword } from './password';
import { toUserDto, type UserRow } from './users';

export interface SessionInfo {
  token: string;
  expiresAt: Date;
}

export interface ServiceRequestMeta {
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AuthFlowMeta extends ServiceRequestMeta {
  /** Session cookie sent with this request, if any; revoked on successful login/register. */
  existingToken?: string;
}

export const MAX_FAILED_LOGINS = 5;
export const FAILED_LOGIN_WINDOW_SECONDS = 15 * 60;
const SERVICE_UNAVAILABLE_MESSAGE = 'Service is temporarily unavailable. Please try again shortly.';

// Atomic increment; the TTL is only set when the key is created so the window
// stays 15 minutes from the first failure.
const INCREMENT_WITH_TTL_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`;

function loginFailureKey(email: string): string {
  return `rl:login_fail:${email}`;
}

async function insertSession(client: PoolClient, userId: string, meta: ServiceRequestMeta): Promise<SessionInfo> {
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashSessionToken(token);
  const result = await client.query<{ expires_at: Date }>(
    `INSERT INTO sessions (user_id, token_hash, expires_at, ip_address, user_agent)
     VALUES ($1, $2, now() + make_interval(hours => $3), $4::inet, $5)
     RETURNING expires_at`,
    [userId, tokenHash, config.sessionTtlHours, meta.ipAddress, meta.userAgent],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Session insert returned no row');
  return { token, expiresAt: row.expires_at };
}

async function revokeToken(client: PoolClient, token: string): Promise<void> {
  await client.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [
    hashSessionToken(token),
  ]);
}

export async function register(
  pool: Pool,
  input: RegisterInput,
  meta: AuthFlowMeta,
): Promise<{ user: UserDto; session: SessionInfo }> {
  const passwordHash = await hashPassword(input.password);
  try {
    return await withTransaction(pool, async (client) => {
      // Role is never taken from the request: public signup always creates a PLAYER.
      const result = await client.query<UserRow>(
        `INSERT INTO users (email, password_hash, full_name)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [input.email, passwordHash, input.fullName],
      );
      const row = result.rows[0];
      if (!row) throw new Error('User insert returned no row');
      if (meta.existingToken) await revokeToken(client, meta.existingToken);
      const session = await insertSession(client, row.id, meta);
      return { user: toUserDto(row), session };
    });
  } catch (error) {
    if (isPgError(error, '23505', 'users_email_key')) {
      throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists.');
    }
    throw error;
  }
}

async function secondsUntilExpiry(redis: Redis, key: string): Promise<number> {
  try {
    const ttl = await redis.ttl(key);
    return Math.max(1, ttl);
  } catch {
    return FAILED_LOGIN_WINDOW_SECONDS;
  }
}

export async function login(
  pool: Pool,
  redis: Redis,
  input: LoginInput,
  meta: AuthFlowMeta,
): Promise<{ user: UserDto; session: SessionInfo }> {
  const failKey = loginFailureKey(input.email);

  let failureCount: number;
  try {
    failureCount = Number((await redis.get(failKey)) ?? 0);
  } catch {
    throw new AppError(503, 'SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE);
  }

  if (failureCount >= MAX_FAILED_LOGINS) {
    const retryAfter = await secondsUntilExpiry(redis, failKey);
    throw new AppError(429, 'RATE_LIMITED', 'Too many failed login attempts. Please try again later.', {
      headers: { 'Retry-After': String(retryAfter) },
    });
  }

  const result = await pool.query<UserRow>('SELECT * FROM users WHERE email = $1', [input.email]);
  const row = result.rows[0];
  const hash = row?.password_hash ?? (await getDummyHash());
  const passwordMatches = await verifyPassword(hash, input.password);

  if (!row || !passwordMatches || !row.is_active) {
    try {
      await redis.eval(INCREMENT_WITH_TTL_SCRIPT, 1, failKey, String(FAILED_LOGIN_WINDOW_SECONDS));
    } catch {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE);
    }
    // Same code and message for unknown email, wrong password and inactive account.
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }

  try {
    await redis.del(failKey);
  } catch {
    throw new AppError(503, 'SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE);
  }

  return withTransaction(pool, async (client) => {
    // Re-check while holding the user row so a concurrent deactivation wins cleanly.
    const locked = await client.query<UserRow>('SELECT * FROM users WHERE id = $1 FOR UPDATE', [row.id]);
    const fresh = locked.rows[0];
    if (!fresh || !fresh.is_active) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    }
    if (meta.existingToken) await revokeToken(client, meta.existingToken);
    const session = await insertSession(client, fresh.id, meta);
    return { user: toUserDto(fresh), session };
  });
}

export async function logout(pool: Pool, token: string | undefined): Promise<void> {
  if (!token) return;
  await pool.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [
    hashSessionToken(token),
  ]);
}

export async function getMe(
  pool: Pool,
  userId: string,
): Promise<{ user: UserDto; ownerApplication: OwnerApplicationDto | null }> {
  const userResult = await pool.query<UserRow>('SELECT * FROM users WHERE id = $1', [userId]);
  const userRow = userResult.rows[0];
  if (!userRow || !userRow.is_active) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  }
  const appResult = await pool.query<OwnerApplicationRow>(
    `SELECT * FROM owner_applications
      WHERE user_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [userId],
  );
  const appRow = appResult.rows[0];
  return {
    user: toUserDto(userRow),
    ownerApplication: appRow ? toOwnerApplicationDto(appRow) : null,
  };
}
