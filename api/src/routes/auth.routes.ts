import { Router, type CookieOptions, type Response } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { config } from '../config';
import { requestMeta } from '../http/request-meta';
import { createAuthenticator, readSessionCookie, SESSION_COOKIE } from '../http/middleware/authenticate';
import { clientIpKey, rateLimit } from '../http/middleware/rate-limit';
import { loginBodySchema, registerBodySchema, type LoginInput, type RegisterInput } from '../http/schemas';
import { validate } from '../http/validate';
import * as authService from '../services/auth.service';
import type { SessionInfo } from '../services/auth.service';

function sessionCookieOptions(expiresAt: Date): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProduction,
    path: '/',
    expires: expiresAt,
  };
}

function setSessionCookie(res: Response, session: SessionInfo): void {
  res.cookie(SESSION_COOKIE, session.token, sessionCookieOptions(session.expiresAt));
}

function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProduction,
    path: '/',
  });
}

export function authRouter(pool: Pool, redis: Redis): Router {
  const router = Router();
  const auth = createAuthenticator(pool);

  // Register and login share one per-IP budget: 10 requests per minute.
  const authIpLimit = rateLimit(redis, {
    name: 'auth_ip',
    limit: 10,
    windowSeconds: 60,
    key: clientIpKey,
    failClosed: true,
  });

  router.post('/register', authIpLimit, validate({ body: registerBodySchema }), async (req, res) => {
    const body = res.locals.body as RegisterInput;
    const { user, session } = await authService.register(pool, body, {
      ...requestMeta(req),
      existingToken: readSessionCookie(req),
    });
    setSessionCookie(res, session);
    res.status(201).json({ data: { user } });
  });

  router.post('/login', authIpLimit, validate({ body: loginBodySchema }), async (req, res) => {
    const body = res.locals.body as LoginInput;
    const { user, session } = await authService.login(pool, redis, body, {
      ...requestMeta(req),
      existingToken: readSessionCookie(req),
    });
    setSessionCookie(res, session);
    res.status(200).json({ data: { user } });
  });

  // Logout is intentionally idempotent: missing/expired cookies still get 204 and a cleared cookie.
  router.post('/logout', async (req, res) => {
    await authService.logout(pool, readSessionCookie(req));
    clearSessionCookie(res);
    res.status(204).end();
  });

  router.get('/me', auth.requireAuth, async (req, res) => {
    const data = await authService.getMe(pool, req.user!.id);
    res.status(200).json({ data });
  });

  return router;
}
