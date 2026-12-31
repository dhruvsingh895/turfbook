import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { verifyPassword } from '../src/services/password';
import {
  cookieValue,
  createTestContext,
  DEFAULT_PASSWORD,
  loginAgent,
  registerPlayer,
  resetState,
  TEST_ORIGIN,
  type TestContext,
} from './helpers';

let ctx: TestContext;

beforeAll(() => {
  ctx = createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await resetState(ctx);
});

describe('auth: register, login, sessions', () => {
  it('registers a PLAYER, hashes the password, stores only a hashed session token and sets an HttpOnly cookie', async () => {
    const agent = request.agent(ctx.app);
    const res = await agent.post('/api/v1/auth/register').set('Origin', TEST_ORIGIN).send({
      fullName: 'Asha Rao',
      email: 'Asha@Example.com',
      password: DEFAULT_PASSWORD,
    });

    expect(res.status).toBe(201);
    const user = res.body.data.user;
    expect(user).toMatchObject({
      email: 'asha@example.com',
      fullName: 'Asha Rao',
      role: 'PLAYER',
      isActive: true,
      phone: null,
    });
    expect(user).not.toHaveProperty('password');
    expect(user).not.toHaveProperty('passwordHash');
    expect(user).not.toHaveProperty('password_hash');

    const setCookie = res.headers['set-cookie'];
    const rawCookie = Array.isArray(setCookie) ? setCookie.join('\n') : String(setCookie ?? '');
    expect(rawCookie).toContain('turf_session=');
    expect(rawCookie).toContain('HttpOnly');
    expect(rawCookie).toContain('SameSite=Lax');
    expect(rawCookie).toContain('Path=/');
    expect(rawCookie).not.toContain('Secure');

    const token = cookieValue(setCookie);
    expect(token).toBeTruthy();
    expect(token!.length).toBeGreaterThanOrEqual(40);

    const dbUser = await ctx.pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [user.id],
    );
    const passwordHash = dbUser.rows[0]!.password_hash;
    expect(passwordHash).toMatch(/^\$argon2id\$/);
    expect(passwordHash).not.toContain(DEFAULT_PASSWORD);
    expect(await verifyPassword(passwordHash, DEFAULT_PASSWORD)).toBe(true);

    const session = await ctx.pool.query<{ token_hash: Buffer; revoked_at: Date | null }>(
      'SELECT token_hash, revoked_at FROM sessions WHERE user_id = $1',
      [user.id],
    );
    expect(session.rowCount).toBe(1);
    const expectedHash = createHash('sha256').update(token!, 'utf8').digest();
    expect(session.rows[0]!.token_hash.equals(expectedHash)).toBe(true);
    expect(session.rows[0]!.token_hash.toString('base64url')).not.toBe(token);
    expect(session.rows[0]!.revoked_at).toBeNull();

    const me = await agent.get('/api/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.data.user.email).toBe('asha@example.com');
    expect(me.body.data.ownerApplication).toBeNull();
  });

  it('rejects duplicate emails case-insensitively with 409 EMAIL_TAKEN', async () => {
    await registerPlayer(ctx, { email: 'asha@example.com' });
    const res = await request(ctx.app).post('/api/v1/auth/register').set('Origin', TEST_ORIGIN).send({
      fullName: 'Another Asha',
      email: 'ASHA@Example.com',
      password: DEFAULT_PASSWORD,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
    expect(typeof res.body.error.requestId).toBe('string');

    const count = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM users');
    expect(count.rows[0]!.count).toBe('1');
  });

  it('rejects invalid registration input and unknown fields such as role', async () => {
    const agent = request.agent(ctx.app);
    const base = { fullName: 'Asha Rao', email: 'asha@example.com', password: DEFAULT_PASSWORD };
    const post = (body: Record<string, unknown>) =>
      agent.post('/api/v1/auth/register').set('Origin', TEST_ORIGIN).send(body);

    const short = await post({ ...base, password: 'short' });
    expect(short.status).toBe(400);
    expect(short.body.error.code).toBe('VALIDATION_ERROR');
    expect(short.body.error.details.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'password' })]),
    );

    const injection = await post({ ...base, role: 'ADMIN' });
    expect(injection.status).toBe(400);
    expect(injection.body.error.details.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'role', message: 'Unknown field.' })]),
    );

    const badEmail = await post({ ...base, email: 'not-an-email' });
    expect(badEmail.status).toBe(400);
    expect(badEmail.body.error.details.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'email' })]),
    );

    const count = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM users');
    expect(count.rows[0]!.count).toBe('0');
  });

  it('requires a matching Origin (or same-origin Referer) on register', async () => {
    const payload = { fullName: 'Asha Rao', email: 'asha@example.com', password: DEFAULT_PASSWORD };

    const noOrigin = await request(ctx.app).post('/api/v1/auth/register').send(payload);
    expect(noOrigin.status).toBe(403);
    expect(noOrigin.body.error.code).toBe('FORBIDDEN');

    const evil = await request(ctx.app)
      .post('/api/v1/auth/register')
      .set('Origin', 'http://evil.example')
      .send(payload);
    expect(evil.status).toBe(403);
    expect(evil.body.error.code).toBe('FORBIDDEN');

    const userCount = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM users');
    expect(userCount.rows[0]!.count).toBe('0');

    const viaReferer = await request(ctx.app)
      .post('/api/v1/auth/register')
      .set('Referer', `${TEST_ORIGIN}/signup`)
      .send(payload);
    expect(viaReferer.status).toBe(201);
  });

  it('logs in with correct credentials and returns the same generic error for wrong password and unknown email', async () => {
    const player = await registerPlayer(ctx, { email: 'asha@example.com' });

    const wrongPassword = await request(ctx.app)
      .post('/api/v1/auth/login')
      .set('Origin', TEST_ORIGIN)
      .send({ email: 'asha@example.com', password: 'wrong password 123' });
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body.error.code).toBe('INVALID_CREDENTIALS');

    const unknownEmail = await request(ctx.app)
      .post('/api/v1/auth/login')
      .set('Origin', TEST_ORIGIN)
      .send({ email: 'nobody@example.com', password: 'wrong password 123' });
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(unknownEmail.body.error.message).toBe(wrongPassword.body.error.message);

    const { res } = await loginAgent(ctx, 'ASHA@Example.com', DEFAULT_PASSWORD);
    expect(res.body.data.user.id).toBe(player.user.id);
    expect(res.body.data.user.email).toBe('asha@example.com');
    expect(cookieValue(res.headers['set-cookie'])).toBeTruthy();
  });

  it('rotates the session on login and invalidates the previous token', async () => {
    const player = await registerPlayer(ctx);
    const firstToken = cookieValue(player.res.headers['set-cookie'])!;

    const login = await player.agent
      .post('/api/v1/auth/login')
      .set('Origin', TEST_ORIGIN)
      .send({ email: player.email, password: DEFAULT_PASSWORD });
    expect(login.status).toBe(200);
    const secondToken = cookieValue(login.headers['set-cookie'])!;
    expect(secondToken).toBeTruthy();
    expect(secondToken).not.toBe(firstToken);

    const withOld = await request(ctx.app).get('/api/v1/auth/me').set('Cookie', `turf_session=${firstToken}`);
    expect(withOld.status).toBe(401);
    expect(withOld.body.error.code).toBe('UNAUTHENTICATED');

    const withNew = await request(ctx.app).get('/api/v1/auth/me').set('Cookie', `turf_session=${secondToken}`);
    expect(withNew.status).toBe(200);

    const active = await ctx.pool.query('SELECT id FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [
      player.user.id,
    ]);
    expect(active.rowCount).toBe(1);
    const total = await ctx.pool.query('SELECT id FROM sessions WHERE user_id = $1', [player.user.id]);
    expect(total.rowCount).toBe(2);
  });

  it('blocks an account after five failed logins even when the next password is correct', async () => {
    const player = await registerPlayer(ctx, { email: 'lockout@example.com' });
    const attempt = (password: string) =>
      request(ctx.app).post('/api/v1/auth/login').set('Origin', TEST_ORIGIN).send({ email: 'lockout@example.com', password });

    for (let i = 0; i < 5; i += 1) {
      const res = await attempt(`wrong password ${i}`);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    }

    const blocked = await attempt(DEFAULT_PASSWORD);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    const failKey = 'rl:login_fail:lockout@example.com';
    expect(await ctx.redis.exists(failKey)).toBe(1);
    expect(await ctx.redis.ttl(failKey)).toBeGreaterThan(0);
    expect(await ctx.redis.ttl(failKey)).toBeLessThanOrEqual(15 * 60);

    const sessions = await ctx.pool.query('SELECT id FROM sessions WHERE user_id = $1', [player.user.id]);
    expect(sessions.rowCount).toBe(1);
  });

  it('logs out idempotently, revokes the session and clears the cookie', async () => {
    const player = await registerPlayer(ctx);
    const token = cookieValue(player.res.headers['set-cookie'])!;

    const logout = await player.agent.post('/api/v1/auth/logout').set('Origin', TEST_ORIGIN);
    expect(logout.status).toBe(204);
    const clearedHeader = (logout.headers['set-cookie'] as unknown as string[]).find((entry) =>
      entry.startsWith('turf_session='),
    );
    expect(clearedHeader).toBeDefined();
    expect(cookieValue(logout.headers['set-cookie'])).toBe('');

    const afterLogout = await request(ctx.app).get('/api/v1/auth/me').set('Cookie', `turf_session=${token}`);
    expect(afterLogout.status).toBe(401);

    const repeatWithOldCookie = await request(ctx.app)
      .post('/api/v1/auth/logout')
      .set('Origin', TEST_ORIGIN)
      .set('Cookie', `turf_session=${token}`);
    expect(repeatWithOldCookie.status).toBe(204);

    const anonymous = await request(ctx.app).post('/api/v1/auth/logout').set('Origin', TEST_ORIGIN);
    expect(anonymous.status).toBe(204);

    const row = await ctx.pool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM sessions WHERE user_id = $1',
      [player.user.id],
    );
    expect(row.rows[0]!.revoked_at).not.toBeNull();
  });

  it('rejects sessions of deactivated users immediately and refuses their login', async () => {
    const player = await registerPlayer(ctx, { email: 'inactive@example.com' });
    await ctx.pool.query('UPDATE users SET is_active = false WHERE id = $1', [player.user.id]);

    const me = await player.agent.get('/api/v1/auth/me');
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe('UNAUTHENTICATED');

    const login = await request(ctx.app)
      .post('/api/v1/auth/login')
      .set('Origin', TEST_ORIGIN)
      .send({ email: 'inactive@example.com', password: DEFAULT_PASSWORD });
    expect(login.status).toBe(401);
    expect(login.body.error.code).toBe('INVALID_CREDENTIALS');

    const sessions = await ctx.pool.query('SELECT id FROM sessions WHERE user_id = $1', [player.user.id]);
    expect(sessions.rowCount).toBe(1);
  });

  it('rejects missing, forged and expired session tokens', async () => {
    const none = await request(ctx.app).get('/api/v1/auth/me');
    expect(none.status).toBe(401);
    expect(none.body.error.code).toBe('UNAUTHENTICATED');

    const forged = await request(ctx.app).get('/api/v1/auth/me').set('Cookie', 'turf_session=forged-token-value');
    expect(forged.status).toBe(401);

    const player = await registerPlayer(ctx);
    await ctx.pool.query(`UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [
      player.user.id,
    ]);
    const expired = await player.agent.get('/api/v1/auth/me');
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('UNAUTHENTICATED');
  });
});
