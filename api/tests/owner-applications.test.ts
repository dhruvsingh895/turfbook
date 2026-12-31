import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { scrubMetadata } from '../src/services/audit';
import {
  createAdminAgent,
  createTestContext,
  insertUser,
  loginAgent,
  registerPlayer,
  resetState,
  TEST_ORIGIN,
  VALID_APPLICATION,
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

const apply = (agent: ReturnType<typeof request.agent>, body: Record<string, unknown> = VALID_APPLICATION) =>
  agent.post('/api/v1/owner-applications').set('Origin', TEST_ORIGIN).send(body);

describe('owner applications and admin approval', () => {
  it('lets a player apply, lists own applications, rejects a second pending application and audits the submission', async () => {
    const player = await registerPlayer(ctx);

    const first = await apply(player.agent);
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({
      userId: player.user.id,
      businessName: 'Asha Sports',
      contactPhone: '+91 90000 00001',
      note: 'Two turfs in Kothrud',
      status: 'PENDING',
      rejectionReason: null,
      reviewedByUserId: null,
      reviewedAt: null,
    });

    const second = await apply(player.agent);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('APPLICATION_PENDING');

    const mine = await player.agent.get('/api/v1/owner-applications/me');
    expect(mine.status).toBe(200);
    expect(mine.body.data).toHaveLength(1);
    expect(mine.body.data[0].id).toBe(first.body.data.id);

    const audit = await ctx.pool.query<{
      actor_user_id: string;
      actor_role: string;
      action: string;
      entity_type: string;
      entity_id: string;
      metadata: Record<string, unknown>;
      ip_address: string | null;
    }>('SELECT * FROM audit_logs ORDER BY id');
    expect(audit.rowCount).toBe(1);
    expect(audit.rows[0]).toMatchObject({
      actor_user_id: player.user.id,
      actor_role: 'PLAYER',
      action: 'owner_application.submitted',
      entity_type: 'owner_application',
      entity_id: first.body.data.id,
      metadata: { businessName: 'Asha Sports' },
    });
    expect(audit.rows[0]!.ip_address).toBeTruthy();

    const count = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM owner_applications');
    expect(count.rows[0]!.count).toBe('1');
  });

  it('requires login, a matching Origin, and the PLAYER role to apply', async () => {
    const guest = await request(ctx.app)
      .post('/api/v1/owner-applications')
      .set('Origin', TEST_ORIGIN)
      .send(VALID_APPLICATION);
    expect(guest.status).toBe(401);
    expect(guest.body.error.code).toBe('UNAUTHENTICATED');

    const owner = await insertUser(ctx, { role: 'OWNER' });
    const ownerLogin = await loginAgent(ctx, owner.email, owner.password);
    const ownerAttempt = await apply(ownerLogin.agent);
    expect(ownerAttempt.status).toBe(409);
    expect(ownerAttempt.body.error.code).toBe('ROLE_NOT_ELIGIBLE');

    const admin = await insertUser(ctx, { role: 'ADMIN' });
    const adminLogin = await loginAgent(ctx, admin.email, admin.password);
    const adminAttempt = await apply(adminLogin.agent);
    expect(adminAttempt.status).toBe(409);
    expect(adminAttempt.body.error.code).toBe('ROLE_NOT_ELIGIBLE');

    const player = await registerPlayer(ctx);
    const badOrigin = await player.agent
      .post('/api/v1/owner-applications')
      .set('Origin', 'http://evil.example')
      .send(VALID_APPLICATION);
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.body.error.code).toBe('FORBIDDEN');

    const count = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM owner_applications');
    expect(count.rows[0]!.count).toBe('0');
  });

  it('lets only admins list applications, with applicant details, status filter and pagination', async () => {
    const playerA = await registerPlayer(ctx, { fullName: 'Asha Rao' });
    const playerB = await registerPlayer(ctx, { fullName: 'Bilal Khan' });
    const appA = (await apply(playerA.agent)).body.data;
    const appB = (await apply(playerB.agent, { ...VALID_APPLICATION, businessName: 'Bilal Grounds' })).body.data;
    const { agent: adminAgent } = await createAdminAgent(ctx);

    const forbidden = await playerA.agent.get('/api/v1/admin/owner-applications');
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');

    const anonymous = await request(ctx.app).get('/api/v1/admin/owner-applications');
    expect(anonymous.status).toBe(401);

    const page1 = await adminAgent.get('/api/v1/admin/owner-applications?status=PENDING&limit=1');
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(1);
    expect(page1.body.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
    expect(page1.body.data[0]).toMatchObject({ status: 'PENDING', reviewedBy: null, reviewedByUserId: null });
    expect(page1.body.data[0].applicant.email).toMatch(/@example\.com$/);
    expect(['Asha Rao', 'Bilal Khan']).toContain(page1.body.data[0].applicant.fullName);

    const page2 = await adminAgent.get('/api/v1/admin/owner-applications?status=PENDING&limit=1&page=2');
    expect(page2.status).toBe(200);
    expect(page2.body.data).toHaveLength(1);
    expect([page1.body.data[0].id, page2.body.data[0].id].sort()).toEqual([appA.id, appB.id].sort());

    const approved = await adminAgent.get('/api/v1/admin/owner-applications?status=APPROVED');
    expect(approved.status).toBe(200);
    expect(approved.body.pagination.total).toBe(0);
    expect(approved.body.data).toEqual([]);

    const invalidStatus = await adminAgent.get('/api/v1/admin/owner-applications?status=MAYBE');
    expect(invalidStatus.status).toBe(400);
    expect(invalidStatus.body.error.code).toBe('VALIDATION_ERROR');
    expect(invalidStatus.body.error.details.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'status' })]),
    );

    const invalidLimit = await adminAgent.get('/api/v1/admin/owner-applications?limit=500');
    expect(invalidLimit.status).toBe(400);
    expect(invalidLimit.body.error.details.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'limit' })]),
    );
  });

  it('approves an application: promotes the player immediately, writes audit rows and one outbox email, and processes it once', async () => {
    const player = await registerPlayer(ctx, { fullName: 'Asha Rao', email: 'asha@example.com' });
    const app = (await apply(player.agent)).body.data;
    const { agent: adminAgent, user: admin } = await createAdminAgent(ctx);

    const approve = await adminAgent
      .post(`/api/v1/admin/owner-applications/${app.id}/approve`)
      .set('Origin', TEST_ORIGIN)
      .send({ note: 'Documents verified' });
    expect(approve.status).toBe(200);
    expect(approve.body.data.application).toMatchObject({
      id: app.id,
      status: 'APPROVED',
      rejectionReason: null,
      reviewedByUserId: admin.id,
      reviewedBy: { id: admin.id, email: admin.email, fullName: 'Admin User' },
    });
    expect(approve.body.data.application.reviewedAt).toBeTruthy();
    expect(approve.body.data.user).toEqual({ id: player.user.id, email: 'asha@example.com', role: 'OWNER' });

    const dbUser = await ctx.pool.query<{ role: string }>('SELECT role FROM users WHERE id = $1', [player.user.id]);
    expect(dbUser.rows[0]!.role).toBe('OWNER');

    // The session issued before approval already sees the new role: nothing is cached in the cookie.
    const me = await player.agent.get('/api/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.data.user.role).toBe('OWNER');
    expect(me.body.data.ownerApplication).toMatchObject({ id: app.id, status: 'APPROVED', rejectionReason: null });

    const outbox = await ctx.pool.query<{
      topic: string;
      recipient_email: string;
      status: string;
      payload: Record<string, unknown>;
      dedupe_key: string;
    }>('SELECT * FROM outbox_messages');
    expect(outbox.rowCount).toBe(1);
    expect(outbox.rows[0]).toMatchObject({
      topic: 'owner_application_approved',
      recipient_email: 'asha@example.com',
      status: 'PENDING',
      dedupe_key: `owner_application_approved:${app.id}`,
      payload: { recipientName: 'Asha Rao', businessName: 'Asha Sports' },
    });

    const audit = await ctx.pool.query<{
      actor_user_id: string;
      actor_role: string;
      action: string;
      entity_type: string;
      entity_id: string;
      metadata: Record<string, unknown>;
    }>('SELECT * FROM audit_logs ORDER BY id');
    expect(audit.rows.map((row) => row.action)).toEqual([
      'owner_application.submitted',
      'owner_application.approved',
      'user.role_changed',
    ]);
    expect(audit.rows[1]).toMatchObject({
      actor_user_id: admin.id,
      actor_role: 'ADMIN',
      entity_type: 'owner_application',
      entity_id: app.id,
      metadata: { applicantUserId: player.user.id, businessName: 'Asha Sports', note: 'Documents verified' },
    });
    expect(audit.rows[2]).toMatchObject({
      actor_user_id: admin.id,
      actor_role: 'ADMIN',
      entity_type: 'user',
      entity_id: player.user.id,
      metadata: { from: 'PLAYER', to: 'OWNER', applicationId: app.id },
    });

    const secondApprove = await adminAgent
      .post(`/api/v1/admin/owner-applications/${app.id}/approve`)
      .set('Origin', TEST_ORIGIN)
      .send({});
    expect(secondApprove.status).toBe(409);
    expect(secondApprove.body.error.code).toBe('ALREADY_PROCESSED');

    const rejectAfterApprove = await adminAgent
      .post(`/api/v1/admin/owner-applications/${app.id}/reject`)
      .set('Origin', TEST_ORIGIN)
      .send({ reason: 'Too late' });
    expect(rejectAfterApprove.status).toBe(409);
    expect(rejectAfterApprove.body.error.code).toBe('ALREADY_PROCESSED');

    const auditAfter = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM audit_logs');
    expect(auditAfter.rows[0]!.count).toBe('3');
    const outboxAfter = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM outbox_messages');
    expect(outboxAfter.rows[0]!.count).toBe('1');
  });

  it('rejects with a required reason, keeps the player role, and lets the player re-apply and be approved later', async () => {
    const player = await registerPlayer(ctx, { email: 'asha@example.com' });
    const firstApp = (await apply(player.agent)).body.data;
    const { agent: adminAgent, user: admin } = await createAdminAgent(ctx);

    const missingReason = await adminAgent
      .post(`/api/v1/admin/owner-applications/${firstApp.id}/reject`)
      .set('Origin', TEST_ORIGIN)
      .send({});
    expect(missingReason.status).toBe(400);
    expect(missingReason.body.error.code).toBe('VALIDATION_ERROR');
    expect(missingReason.body.error.details.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'reason' })]),
    );

    const blankReason = await adminAgent
      .post(`/api/v1/admin/owner-applications/${firstApp.id}/reject`)
      .set('Origin', TEST_ORIGIN)
      .send({ reason: '   ' });
    expect(blankReason.status).toBe(400);

    const reject = await adminAgent
      .post(`/api/v1/admin/owner-applications/${firstApp.id}/reject`)
      .set('Origin', TEST_ORIGIN)
      .send({ reason: 'Please add a valid business address' });
    expect(reject.status).toBe(200);
    expect(reject.body.data.application).toMatchObject({
      id: firstApp.id,
      status: 'REJECTED',
      rejectionReason: 'Please add a valid business address',
      reviewedBy: { id: admin.id, email: admin.email },
    });
    expect(reject.body.data.user.role).toBe('PLAYER');

    const dbUser = await ctx.pool.query<{ role: string }>('SELECT role FROM users WHERE id = $1', [player.user.id]);
    expect(dbUser.rows[0]!.role).toBe('PLAYER');

    const outbox = await ctx.pool.query<{ topic: string; payload: Record<string, unknown> }>(
      'SELECT topic, payload FROM outbox_messages',
    );
    expect(outbox.rowCount).toBe(1);
    expect(outbox.rows[0]!.topic).toBe('owner_application_rejected');
    expect(outbox.rows[0]!.payload).toMatchObject({
      recipientName: 'Test Player',
      businessName: 'Asha Sports',
      reason: 'Please add a valid business address',
    });

    const audit = await ctx.pool.query<{ action: string; metadata: Record<string, unknown> }>(
      'SELECT action, metadata FROM audit_logs ORDER BY id',
    );
    expect(audit.rows.map((row) => row.action)).toEqual(['owner_application.submitted', 'owner_application.rejected']);
    expect(audit.rows[1]!.metadata).toMatchObject({
      applicantUserId: player.user.id,
      reason: 'Please add a valid business address',
    });

    const mine = await player.agent.get('/api/v1/owner-applications/me');
    expect(mine.body.data.map((item: { status: string }) => item.status)).toEqual(['REJECTED']);

    const reapply = await apply(player.agent, { ...VALID_APPLICATION, businessName: 'Asha Sports Pvt Ltd' });
    expect(reapply.status).toBe(201);
    expect(reapply.body.data.status).toBe('PENDING');

    const pending = await adminAgent.get('/api/v1/admin/owner-applications?status=PENDING');
    expect(pending.body.pagination.total).toBe(1);

    const approve = await adminAgent
      .post(`/api/v1/admin/owner-applications/${reapply.body.data.id}/approve`)
      .set('Origin', TEST_ORIGIN)
      .send({});
    expect(approve.status).toBe(200);
    expect(approve.body.data.user.role).toBe('OWNER');

    const mineAfter = await player.agent.get('/api/v1/owner-applications/me');
    expect(mineAfter.body.data.map((item: { status: string }) => item.status)).toEqual(['APPROVED', 'REJECTED']);
  });

  it('returns 409 ALREADY_OWNER without side effects when the applicant already has an elevated role, and 404 for unknown applications', async () => {
    const player = await registerPlayer(ctx);
    const app = (await apply(player.agent)).body.data;
    await ctx.pool.query(`UPDATE users SET role = 'OWNER' WHERE id = $1`, [player.user.id]);
    const { agent: adminAgent } = await createAdminAgent(ctx);

    const conflict = await adminAgent
      .post(`/api/v1/admin/owner-applications/${app.id}/approve`)
      .set('Origin', TEST_ORIGIN)
      .send({});
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('ALREADY_OWNER');

    const row = await ctx.pool.query<{ status: string }>('SELECT status FROM owner_applications WHERE id = $1', [app.id]);
    expect(row.rows[0]!.status).toBe('PENDING');
    const outbox = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM outbox_messages');
    expect(outbox.rows[0]!.count).toBe('0');

    const notFound = await adminAgent
      .post('/api/v1/admin/owner-applications/00000000-0000-4000-8000-000000000000/approve')
      .set('Origin', TEST_ORIGIN)
      .send({});
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe('NOT_FOUND');

    const badId = await adminAgent
      .post('/api/v1/admin/owner-applications/not-a-uuid/approve')
      .set('Origin', TEST_ORIGIN)
      .send({});
    expect(badId.status).toBe(400);
    expect(badId.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('serializes concurrent approvals of one application: one 200, one 409, one outbox email', async () => {
    const player = await registerPlayer(ctx);
    const app = (await apply(player.agent)).body.data;
    const admin = await insertUser(ctx, { role: 'ADMIN' });
    const loginA = await loginAgent(ctx, admin.email, admin.password);
    const loginB = await loginAgent(ctx, admin.email, admin.password);

    const [a, b] = await Promise.all([
      loginA.agent.post(`/api/v1/admin/owner-applications/${app.id}/approve`).set('Origin', TEST_ORIGIN).send({}),
      loginB.agent.post(`/api/v1/admin/owner-applications/${app.id}/approve`).set('Origin', TEST_ORIGIN).send({}),
    ]);

    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.error.code).toBe('ALREADY_PROCESSED');

    const outbox = await ctx.pool.query('SELECT id FROM outbox_messages');
    expect(outbox.rowCount).toBe(1);
    const audits = await ctx.pool.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE action IN ('owner_application.approved', 'user.role_changed')`,
    );
    expect(audits.rowCount).toBe(2);
  });

  it('serializes concurrent submissions by one player: one 201, one 409 APPLICATION_PENDING', async () => {
    const player = await registerPlayer(ctx);
    const send = () => apply(player.agent);
    const [a, b] = await Promise.all([send(), send()]);

    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.body.error.code).toBe('APPLICATION_PENDING');

    const count = await ctx.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM owner_applications');
    expect(count.rows[0]!.count).toBe('1');
  });

  it('filters and paginates the append-only audit log for admins only', async () => {
    const player = await registerPlayer(ctx, { email: 'asha@example.com' });
    const app1 = (await apply(player.agent)).body.data;
    const { agent: adminAgent, user: admin } = await createAdminAgent(ctx);
    await adminAgent
      .post(`/api/v1/admin/owner-applications/${app1.id}/reject`)
      .set('Origin', TEST_ORIGIN)
      .send({ reason: 'Incomplete documents' });
    const app2 = (await apply(player.agent, { ...VALID_APPLICATION, businessName: 'Asha Sports 2' })).body.data;
    await adminAgent
      .post(`/api/v1/admin/owner-applications/${app2.id}/approve`)
      .set('Origin', TEST_ORIGIN)
      .send({});

    const forbidden = await player.agent.get('/api/v1/admin/audit-logs');
    expect(forbidden.status).toBe(403);

    const all = await adminAgent.get('/api/v1/admin/audit-logs');
    expect(all.status).toBe(200);
    expect(all.body.pagination).toEqual({ page: 1, limit: 20, total: 5, totalPages: 1 });
    expect(all.body.data.map((item: { action: string }) => item.action)).toEqual([
      'user.role_changed',
      'owner_application.approved',
      'owner_application.submitted',
      'owner_application.rejected',
      'owner_application.submitted',
    ]);
    const ids = all.body.data.map((item: { id: number }) => item.id) as number[];
    expect([...ids].sort((a, b) => b - a)).toEqual(ids);
    expect(all.body.data[0]).toMatchObject({
      actor: { id: admin.id, email: admin.email, fullName: 'Admin User' },
      actorRole: 'ADMIN',
      entityType: 'user',
      entityId: player.user.id,
      metadata: { from: 'PLAYER', to: 'OWNER', applicationId: app2.id },
    });

    const page2 = await adminAgent.get('/api/v1/admin/audit-logs?limit=2&page=2');
    expect(page2.status).toBe(200);
    expect(page2.body.pagination).toEqual({ page: 2, limit: 2, total: 5, totalPages: 3 });
    expect(page2.body.data.map((item: { id: number }) => item.id)).toEqual(ids.slice(2, 4));

    const byAction = await adminAgent.get('/api/v1/admin/audit-logs?action=owner_application.approved');
    expect(byAction.body.data).toHaveLength(1);
    expect(byAction.body.data[0]).toMatchObject({
      action: 'owner_application.approved',
      actorRole: 'ADMIN',
      actor: { id: admin.id },
      metadata: { applicantUserId: player.user.id, businessName: 'Asha Sports 2' },
    });

    const byEntity = await adminAgent.get(
      `/api/v1/admin/audit-logs?entityType=owner_application&entityId=${app1.id}`,
    );
    expect(byEntity.body.data.map((item: { action: string }) => item.action)).toEqual([
      'owner_application.rejected',
      'owner_application.submitted',
    ]);

    const byActor = await adminAgent.get(`/api/v1/admin/audit-logs?actorUserId=${player.user.id}`);
    expect(byActor.body.pagination.total).toBe(2);

    const future = await adminAgent.get('/api/v1/admin/audit-logs?from=2999-01-01T00:00:00Z');
    expect(future.body.pagination.total).toBe(0);

    const range = await adminAgent.get(
      '/api/v1/admin/audit-logs?from=2000-01-01T00:00:00.000Z&to=2999-01-01T00:00:00.000Z',
    );
    expect(range.body.pagination.total).toBe(5);

    const badRange = await adminAgent.get(
      '/api/v1/admin/audit-logs?from=2030-01-02T00:00:00Z&to=2030-01-01T00:00:00Z',
    );
    expect(badRange.status).toBe(400);
    expect(badRange.body.error.code).toBe('VALIDATION_ERROR');
    expect(badRange.body.error.details.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'to' })]),
    );
  });

  it('scrubs credential-like keys from audit metadata', () => {
    expect(
      scrubMetadata({
        password: 'p',
        nested: { tokenHash: 't', keep: 1, apiKey: 'k' },
        list: [{ secret: 's', ok: true }],
        note: 'fine',
      }),
    ).toEqual({
      password: '[redacted]',
      nested: { tokenHash: '[redacted]', keep: 1, apiKey: '[redacted]' },
      list: [{ secret: '[redacted]', ok: true }],
      note: 'fine',
    });
  });
});
