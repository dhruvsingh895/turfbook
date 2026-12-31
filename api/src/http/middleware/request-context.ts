import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { logger } from '../../logger';
import { recordHttpRequest, routeLabel } from '../../observability/metrics';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,100}$/;

/**
 * Assigns a request id (echoing a valid client-supplied X-Request-Id), sets
 * X-Request-Id and X-Server-Time on every response, records HTTP metrics, and
 * logs one structured line per finished request with requestId, userId (when
 * authenticated), route template, path, status, and duration.
 */
export function requestContext() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const supplied = req.get('x-request-id');
    req.requestId = supplied && REQUEST_ID_PATTERN.test(supplied) ? supplied : `req_${randomUUID()}`;
    res.setHeader('X-Request-Id', req.requestId);
    res.setHeader('X-Server-Time', new Date().toISOString());

    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      const route = routeLabel(req);
      recordHttpRequest(req.method, route, res.statusCode, durationMs);
      logger.info('http.request', {
        requestId: req.requestId,
        userId: typeof res.locals.userId === 'string' ? res.locals.userId : undefined,
        method: req.method,
        route,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
      });
    });

    next();
  };
}
