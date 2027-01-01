import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { requestMeta } from '../http/request-meta';
import { createAuthenticator } from '../http/middleware/authenticate';
import { rateLimit } from '../http/middleware/rate-limit';
import {
  reconciliationIssuesQuerySchema,
  resolveReconciliationIssueBodySchema,
  type ReconciliationIssuesQuery,
  type ResolveReconciliationIssueInput,
} from '../http/payment-schemas';
import {
  approveApplicationBodySchema,
  auditLogsQuerySchema,
  idParamSchema,
  listOwnerApplicationsQuerySchema,
  rejectApplicationBodySchema,
  type AuditLogsQuery,
  type ListOwnerApplicationsQuery,
} from '../http/schemas';
import { validate } from '../http/validate';
import type { PaymentGateway } from '../services/payment-gateway';
import { listAuditLogs } from '../services/audit-log.service';
import { decideApplication, listApplicationsForAdmin } from '../services/owner-applications.service';
import {
  createReconciliationRun,
  getReconciliationRun,
  listReconciliationIssues,
  resolveReconciliationIssue,
  retryFailedRefund,
} from '../services/reconciliation.service';

export function adminRouter(pool: Pool, redis: Redis, gateway: PaymentGateway): Router {
  const router = Router();
  const auth = createAuthenticator(pool);

  router.use(
    auth.requireAuth,
    auth.requireRole('ADMIN'),
    rateLimit(redis, {
      name: 'admin',
      limit: 120,
      windowSeconds: 60,
      key: (req) => req.user?.id ?? null,
      failClosed: true,
    }),
  );

  router.get(
    '/owner-applications',
    validate({ query: listOwnerApplicationsQuerySchema }),
    async (req, res) => {
      const query = res.locals.query as ListOwnerApplicationsQuery;
      const result = await listApplicationsForAdmin(pool, query);
      res.status(200).json({ data: result.items, pagination: result.pagination });
    },
  );

  router.post(
    '/owner-applications/:id/approve',
    validate({ params: idParamSchema, body: approveApplicationBodySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const body = res.locals.body as { note?: string };
      const meta = requestMeta(req);
      const result = await decideApplication(pool, {
        applicationId: id,
        decision: 'APPROVED',
        note: body.note,
        actor: req.user!,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      res.status(200).json({ data: result });
    },
  );

  router.post(
    '/owner-applications/:id/reject',
    validate({ params: idParamSchema, body: rejectApplicationBodySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const body = res.locals.body as { reason: string };
      const meta = requestMeta(req);
      const result = await decideApplication(pool, {
        applicationId: id,
        decision: 'REJECTED',
        reason: body.reason,
        actor: req.user!,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      res.status(200).json({ data: result });
    },
  );

  router.get('/audit-logs', validate({ query: auditLogsQuerySchema }), async (req, res) => {
    const query = res.locals.query as AuditLogsQuery;
    const result = await listAuditLogs(pool, query);
    res.status(200).json({ data: result.items, pagination: result.pagination });
  });

  // --- P1 operations: reconciliation and failed refunds ---

  router.get(
    '/reconciliation/issues',
    validate({ query: reconciliationIssuesQuerySchema }),
    async (req, res) => {
      const query = res.locals.query as ReconciliationIssuesQuery;
      const result = await listReconciliationIssues(pool, query);
      res.status(200).json({ data: result.items, pagination: result.pagination });
    },
  );

  router.post('/reconciliation/runs', async (_req, res) => {
    const run = await createReconciliationRun(pool, { provider: gateway.provider });
    res.status(202).json({ data: { runId: run.id, status: run.status } });
  });

  router.get('/reconciliation/runs/:id', validate({ params: idParamSchema }), async (req, res) => {
    const { id } = res.locals.params as { id: string };
    const run = await getReconciliationRun(pool, id);
    res.status(200).json({ data: run });
  });

  router.post('/refunds/:id/retry', validate({ params: idParamSchema }), async (req, res) => {
    const { id } = res.locals.params as { id: string };
    const refund = await retryFailedRefund(pool, { refundId: id, actor: req.user!, meta: requestMeta(req) });
    res.status(202).json({ data: refund });
  });

  router.patch(
    '/reconciliation/issues/:id',
    validate({ params: idParamSchema, body: resolveReconciliationIssueBodySchema }),
    async (req, res) => {
      const { id } = res.locals.params as { id: string };
      const input = res.locals.body as ResolveReconciliationIssueInput;
      const issue = await resolveReconciliationIssue(pool, {
        issueId: id,
        actor: req.user!,
        input,
        meta: requestMeta(req),
      });
      res.status(200).json({ data: issue });
    },
  );

  return router;
}
