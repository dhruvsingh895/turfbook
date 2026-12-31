import { Router } from 'express';
import type { Pool } from 'pg';
import { requestMeta } from '../http/request-meta';
import { createAuthenticator } from '../http/middleware/authenticate';
import { ownerApplicationBodySchema, type OwnerApplicationInput } from '../http/schemas';
import { validate } from '../http/validate';
import {
  listOwnApplications,
  submitOwnerApplication,
} from '../services/owner-applications.service';

export function ownerApplicationsRouter(pool: Pool): Router {
  const router = Router();
  const auth = createAuthenticator(pool);

  router.use(auth.requireAuth);

  router.post('/', validate({ body: ownerApplicationBodySchema }), async (req, res) => {
    const body = res.locals.body as OwnerApplicationInput;
    const meta = requestMeta(req);
    const application = await submitOwnerApplication(pool, {
      userId: req.user!.id,
      input: body,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    res.status(201).json({ data: application });
  });

  router.get('/me', async (req, res) => {
    const applications = await listOwnApplications(pool, req.user!.id);
    res.status(200).json({ data: applications });
  });

  return router;
}
