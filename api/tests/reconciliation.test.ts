import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runRefundExecutor } from '../src/services/refund-executor.service';
import { GatewayError } from '../src/services/payment-gateway';
import {
  createAdminAgent,
  createConfirmedBooking,
  createHoldFixture,
  createOwnerAgent,
  createPaymentOrderFor,
  createPublishedTurf,
  createTestContext,
  expireHoldInDb,
  futureDate,
  newIdempotencyKey,
  paymentWebhookEvent,
  registerPlayer,
  resetState,
  sendWebhook,
  slotStartAt,
  TEST_ORIGIN,
  type TestContext,
} from './helpers';
import {
  createReconciliationRun,
  createScheduledReconciliationRun,
  processPendingReconciliationRuns,
  processReconciliationRun,
} from '../src/services/reconciliation.service';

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

type Agent = Awaited<ReturnType<typeof createOwnerAgent>>['agent'];

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const result = await ctx.pool.query<{ count: string }>(sql, params);
  return Number(result.rows[0]?.count ?? 0);
}

async function setupTurf(overrides: Record<string, unknown> = {}) {
  const owner = await createOwnerAgent(ctx);
  const turf = await createPublishedTurf(ctx, owner.agent, overrides);
  return { owner, turf };
}

function joinWaitlist(agent: Agent, turfId: string, startAt: string, key = newIdempotencyKey()) {
  return agent
    .post('/api/v1/waitlist')
    .set('Origin', TEST_ORIGIN)
    .set('Idempotency-Key', key)
    .send({ turfId, startAt });
}

async function cancelForRefund(agent: Agent, bookingId: string): Promise<string> {
  const res = await agent
    .post(`/api/v1/bookings/${bookingId}/cancel`)
    .set('Origin', TEST_ORIGIN)
    .set('Idempotency-Key', newIdempotencyKey());
  if (res.status !== 200 || !res.body.data.refund?.id) {
    throw new Error(`cancelForRefund failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.data.refund.id as string;
}

describe('reconciliation run lifecycle', () => {
  it('creates, locks, processes, and reports runs through the admin API', async () => {
    const admin = await createAdminAgent(ctx);
    const player = await registerPlayer(ctx);

    const forbidden = await player.agent.post('/api/v1/admin/reconciliation/runs').set('Origin', TEST_ORIGIN);
    expect(forbidden.status).toBe(403);

    const created = await admin.agent.post('/api/v1/admin/reconciliation/runs').set('Origin', TEST_ORIGIN);
    expect(created.status).toBe(202);
    expect(created.body.data).toEqual({ runId: expect.any(String), status: 'RUNNING' });
    const runId = created.body.data.runId as string;

    const running = await admin.agent.get(`/api/v1/admin/reconciliation/runs/${runId}`).set('Origin', TEST_ORIGIN);
    expect(running.status).toBe(200);
    expect(running.body.data).toMatchObject({
      id: runId,
      provider: 'razorpay',
      status: 'RUNNING',
      paymentsChecked: 0,
      refundsChecked: 0,
      issuesFound: 0,
      finishedAt: null,
      errorMessage: null,
    });
    expect(running.body.data.windowStart).toBeTruthy();
    expect(running.body.data.windowEnd).toBeTruthy();

    // While one run is RUNNING the scheduler refuses to create another.
    const scheduledWhileRunning = await createScheduledReconciliationRun(ctx.pool, 'razorpay');
    expect(scheduledWhileRunning).toBeNull();

    // A session advisory lock held by someone else prevents processing.
    const lockClient = await ctx.pool.connect();
    try {
      await lockClient.query(`SELECT pg_advisory_lock(hashtext('turfbook_reconciliation_run'), hashtext($1::text))`, [
        runId,
      ]);
      const blocked = await processReconciliationRun(ctx.pool, ctx.gateway, runId);
      expect(blocked).toBeNull();
      const stillRunning = await ctx.pool.query('SELECT status FROM reconciliation_runs WHERE id = $1', [runId]);
      expect(stillRunning.rows[0].status).toBe('RUNNING');
      await lockClient.query(
        `SELECT pg_advisory_unlock(hashtext('turfbook_reconciliation_run'), hashtext($1::text))`,
        [runId],
      );
    } finally {
      lockClient.release();
    }

    const completed = await processReconciliationRun(ctx.pool, ctx.gateway, runId);
    expect(completed).toMatchObject({
      id: runId,
      status: 'COMPLETED',
      paymentsChecked: 0,
      refundsChecked: 0,
      issuesFound: 0,
      errorMessage: null,
    });
    expect(completed?.finishedAt).not.toBeNull();

    // Processing a finished run is an idempotent read and never re-executes it.
    const callsBefore = ctx.gateway.calls('listPayments');
    const again = await processReconciliationRun(ctx.pool, ctx.gateway, runId);
    expect(again).toEqual(completed);
    expect(ctx.gateway.calls('listPayments')).toBe(callsBefore);

    const afterComplete = await createScheduledReconciliationRun(ctx.pool, 'razorpay');
    expect(afterComplete).toMatchObject({ provider: 'razorpay', status: 'RUNNING' });
    const duplicateSchedule = await createScheduledReconciliationRun(ctx.pool, 'razorpay');
    expect(duplicateSchedule).toBeNull();

    const processed = await processPendingReconciliationRuns(ctx.pool, ctx.gateway);
    expect(processed.map((run) => run.status)).toEqual(['COMPLETED']);
    expect(processed[0]?.id).toBe(afterComplete?.id);

    const unknown = await admin.agent
      .get('/api/v1/admin/reconciliation/runs/00000000-0000-4000-8000-000000000000')
      .set('Origin', TEST_ORIGIN);
    expect(unknown.status).toBe(404);
    const badId = await admin.agent.get('/api/v1/admin/reconciliation/runs/nope').set('Origin', TEST_ORIGIN);
    expect(badId.status).toBe(400);
  });

  it('marks a run FAILED with its error message when the gateway throws, and keeps processing other runs', async () => {
    const run1 = await createReconciliationRun(ctx.pool, { provider: 'razorpay' });
    const run2 = await createReconciliationRun(ctx.pool, { provider: 'razorpay' });

    ctx.gateway.queueFailure('listPayments', new GatewayError('Gateway unavailable', { httpStatus: 503 }));
    const results = await processPendingReconciliationRuns(ctx.pool, ctx.gateway);
    const failed = results.find((run) => run.id === run1.id);
    const ok = results.find((run) => run.id === run2.id);
    expect(failed).toMatchObject({ status: 'FAILED', errorMessage: 'Gateway unavailable' });
    expect(failed?.finishedAt).not.toBeNull();
    expect(ok?.status).toBe('COMPLETED');

    const row = await ctx.pool.query('SELECT status, error_message, finished_at FROM reconciliation_runs WHERE id = $1', [
      run1.id,
    ]);
    expect(row.rows[0].status).toBe('FAILED');
    expect(row.rows[0].error_message).toBe('Gateway unavailable');
    expect(row.rows[0].finished_at).not.toBeNull();

    // FAILED runs are not picked up again by the runner.
    const next = await processPendingReconciliationRuns(ctx.pool, ctx.gateway);
    expect(next).toEqual([]);
  });
});

describe('reconciliation recovery', () => {
  it('recovers missed captures, late captures, stale unpaid orders, and unprocessed webhooks in one run', async () => {
    const { turf } = await setupTurf();
    const player = await registerPlayer(ctx);
    const waiter = await registerPlayer(ctx);

    // A: captured at the gateway, but confirm/verify never reached us.
    const slotA = slotStartAt(futureDate(7), '10:00');
    const holdA = await createHoldFixture(ctx, player.agent, turf.id, slotA);
    const orderA = await createPaymentOrderFor(player.agent, holdA.bookingId);
    const paymentA = ctx.gateway.captureOrder(orderA.razorpayOrderId);

    // B: hold expired, gateway capture arrives late; a waiter is queued.
    const slotB = slotStartAt(futureDate(7), '11:00');
    const holdB = await createHoldFixture(ctx, player.agent, turf.id, slotB);
    const orderB = await createPaymentOrderFor(player.agent, holdB.bookingId);
    const joined = await joinWaitlist(waiter.agent, turf.id, slotB);
    expect(joined.status).toBe(201);
    await expireHoldInDb(ctx, holdB.bookingId);
    const paymentB = ctx.gateway.captureOrder(orderB.razorpayOrderId);

    // G: verified webhook row was stored FAILED by a simulated worker crash.
    const slotG = slotStartAt(futureDate(8), '18:00');
    const holdG = await createHoldFixture(ctx, player.agent, turf.id, slotG);
    const orderG = await createPaymentOrderFor(player.agent, holdG.bookingId);
    const paymentG = ctx.gateway.captureOrder(orderG.razorpayOrderId);
    const webhookG = paymentWebhookEvent({
      eventId: 'evt_failed_worker_event',
      orderId: orderG.razorpayOrderId,
      paymentId: paymentG.id,
      amountMinor: holdG.amountMinor,
    });
    await ctx.pool.query(
      `INSERT INTO webhook_events (provider, provider_event_id, event_type, payload, status, attempts, last_error)
       VALUES ('razorpay', 'evt_failed_worker_event', 'payment.captured', $1::jsonb, 'FAILED', 1, 'simulated crash')`,
      [JSON.stringify(webhookG)],
    );

    // E: a PENDING payment whose reservation is already CANCELLED.
    const slotE = slotStartAt(futureDate(8), '10:00');
    const holdE = await createHoldFixture(ctx, player.agent, turf.id, slotE);
    const orderE = await createPaymentOrderFor(player.agent, holdE.bookingId);
    await ctx.pool.query(
      `UPDATE reservations
          SET status = 'CANCELLED', hold_expires_at = NULL, cancelled_at = now(),
              cancelled_by_user_id = $2, cancellation_reason = 'PLAYER_CANCELLED'
        WHERE id = $1`,
      [holdE.bookingId, player.user.id],
    );

    // F: a CREATED payment on a hold whose slot start has already passed while
    // the hold deadline itself is still in the future (so the sweeper skips it).
    const slotF = slotStartAt(futureDate(8), '11:00');
    const holdF = await createHoldFixture(ctx, player.agent, turf.id, slotF);
    await ctx.pool.query(
      `UPDATE reservations SET start_at = now() - interval '2 hours', end_at = now() - interval '1 hour' WHERE id = $1`,
      [holdF.bookingId],
    );

    const run = await createReconciliationRun(ctx.pool, { provider: 'razorpay' });
    const result = await processReconciliationRun(ctx.pool, ctx.gateway, run.id);
    expect(result).toMatchObject({
      id: run.id,
      status: 'COMPLETED',
      paymentsChecked: 6,
      refundsChecked: 0,
      issuesFound: 2,
      errorMessage: null,
    });

    // A confirmed by reconciliation.
    const reservationA = await ctx.pool.query(
      'SELECT status, hold_expires_at FROM reservations WHERE id = $1',
      [holdA.bookingId],
    );
    expect(reservationA.rows[0]).toEqual({ status: 'CONFIRMED', hold_expires_at: null });
    const localPaymentA = await ctx.pool.query(
      'SELECT status, provider_payment_id, paid_at FROM payments WHERE id = $1',
      [holdA.paymentId],
    );
    expect(localPaymentA.rows[0].status).toBe('PAID');
    expect(localPaymentA.rows[0].provider_payment_id).toBe(paymentA.id);
    expect(localPaymentA.rows[0].paid_at).not.toBeNull();
    const auditA = await ctx.pool.query(
      `SELECT metadata FROM audit_logs WHERE action = 'booking.confirmed' AND entity_id = $1`,
      [holdA.bookingId],
    );
    expect(auditA.rows[0].metadata).toMatchObject({ source: 'reconciliation', providerPaymentId: paymentA.id });

    // B: sweeper expired the hold and offered the waiter; the late capture is
    // unallocated with a full LATE_PAYMENT refund and does not disturb the offer.
    const reservationB = await ctx.pool.query(
      'SELECT status, hold_expires_at FROM reservations WHERE id = $1',
      [holdB.bookingId],
    );
    expect(reservationB.rows[0]).toEqual({ status: 'EXPIRED', hold_expires_at: null });
    const localPaymentB = await ctx.pool.query(
      'SELECT status, provider_payment_id, closed_at FROM payments WHERE id = $1',
      [holdB.paymentId],
    );
    expect(localPaymentB.rows[0]).toEqual({
      status: 'UNALLOCATED',
      provider_payment_id: paymentB.id,
      closed_at: null,
    });
    const refundB = await ctx.pool.query(
      'SELECT amount_minor, reason, status, idempotency_key FROM refunds WHERE payment_id = $1',
      [holdB.paymentId],
    );
    expect(refundB.rows[0]).toEqual({
      amount_minor: holdB.amountMinor,
      reason: 'LATE_PAYMENT',
      status: 'PENDING',
      idempotency_key: `late_capture_${holdB.paymentId}`,
    });
    const entry = await ctx.pool.query(
      `SELECT w.status, w.offer_reservation_id, r.status AS reservation_status, p.status AS payment_status
         FROM waitlist_entries w
         JOIN reservations r ON r.id = w.offer_reservation_id
         JOIN payments p ON p.reservation_id = r.id
        WHERE w.id = $1`,
      [joined.body.data.id],
    );
    expect(entry.rows[0]).toEqual({
      status: 'OFFERED',
      offer_reservation_id: expect.any(String),
      reservation_status: 'HELD',
      payment_status: 'CREATED',
    });

    // G: the unprocessed webhook row was retried and confirmed the booking.
    const webhookRow = await ctx.pool.query(
      'SELECT status, attempts, last_error FROM webhook_events WHERE provider_event_id = $1',
      ['evt_failed_worker_event'],
    );
    expect(webhookRow.rows[0]).toEqual({ status: 'PROCESSED', attempts: 2, last_error: null });
    const reservationG = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [holdG.bookingId]);
    expect(reservationG.rows[0].status).toBe('CONFIRMED');
    const localPaymentG = await ctx.pool.query('SELECT status, provider_payment_id FROM payments WHERE id = $1', [
      holdG.paymentId,
    ]);
    expect(localPaymentG.rows[0]).toEqual({ status: 'PAID', provider_payment_id: paymentG.id });

    // E: stale PENDING payment closed with a run-linked STALE_PENDING issue.
    const localPaymentE = await ctx.pool.query('SELECT status, closed_at FROM payments WHERE id = $1', [
      holdE.paymentId,
    ]);
    expect(localPaymentE.rows[0].status).toBe('CLOSED');
    expect(localPaymentE.rows[0].closed_at).not.toBeNull();
    const issueE = await ctx.pool.query(
      `SELECT run_id, type, provider_ref, payment_id, status, details
         FROM reconciliation_issues WHERE provider_ref = $1`,
      [orderE.razorpayOrderId],
    );
    expect(issueE.rows).toHaveLength(1);
    expect(issueE.rows[0]).toMatchObject({
      run_id: run.id,
      type: 'STALE_PENDING',
      provider_ref: orderE.razorpayOrderId,
      payment_id: holdE.paymentId,
      status: 'OPEN',
    });
    expect(issueE.rows[0].details).toMatchObject({
      reason: 'unpaid_order_closed_during_reconciliation',
      previousPaymentStatus: 'PENDING',
      previousReservationStatus: 'CANCELLED',
      reservationStatus: 'CANCELLED',
      reservationExpired: false,
    });

    // F: stale CREATED payment closed, hold expired, issue keyed by local payment.
    const localPaymentF = await ctx.pool.query('SELECT status, closed_at FROM payments WHERE id = $1', [
      holdF.paymentId,
    ]);
    expect(localPaymentF.rows[0].status).toBe('CLOSED');
    expect(localPaymentF.rows[0].closed_at).not.toBeNull();
    const reservationF = await ctx.pool.query('SELECT status FROM reservations WHERE id = $1', [holdF.bookingId]);
    expect(reservationF.rows[0].status).toBe('EXPIRED');
    const issueF = await ctx.pool.query(
      `SELECT run_id, type, provider_ref, payment_id, status, details
         FROM reconciliation_issues WHERE provider_ref = $1`,
      [`payment:${holdF.paymentId}`],
    );
    expect(issueF.rows).toHaveLength(1);
    expect(issueF.rows[0]).toMatchObject({
      run_id: run.id,
      type: 'STALE_PENDING',
      provider_ref: `payment:${holdF.paymentId}`,
      payment_id: holdF.paymentId,
      status: 'OPEN',
    });
    expect(issueF.rows[0].details).toMatchObject({
      reason: 'unpaid_payment_closed_during_reconciliation',
      previousPaymentStatus: 'CREATED',
      previousReservationStatus: 'HELD',
      reservationStatus: 'EXPIRED',
      reservationExpired: true,
    });
  });

  it('syncs local refunds, flags gateway-only records, and deduplicates open issues across runs', async () => {
    const { turf } = await setupTurf();
    const player = await registerPlayer(ctx);

    // C: refund settles at the gateway -> reconciliation marks it SUCCEEDED.
    const bookingC = await createConfirmedBooking(ctx, player.agent, turf.id, slotStartAt(futureDate(7), '10:00'));
    const refundC = await cancelForRefund(player.agent, bookingC.bookingId);
    await runRefundExecutor(ctx.pool, ctx.gateway);
    const providerRefundC = (
      await ctx.pool.query('SELECT provider_refund_id FROM refunds WHERE id = $1', [refundC])
    ).rows[0].provider_refund_id as string;
    ctx.gateway.processRefund(providerRefundC);

    // D: refund fails at the gateway -> reconciliation marks FAILED + issue.
    const bookingD = await createConfirmedBooking(ctx, player.agent, turf.id, slotStartAt(futureDate(7), '11:00'));
    const refundD = await cancelForRefund(player.agent, bookingD.bookingId);
    await runRefundExecutor(ctx.pool, ctx.gateway);
    const providerRefundD = (
      await ctx.pool.query('SELECT provider_refund_id FROM refunds WHERE id = $1', [refundD])
    ).rows[0].provider_refund_id as string;
    ctx.gateway.failRefund(providerRefundD, 'Beneficiary bank rejected the credit');

    // H: a captured payment that exists only at the gateway.
    const ghostOrder = await ctx.gateway.createOrder({
      amountMinor: 50000,
      currency: 'INR',
      receipt: randomUUID(),
      notes: {},
    });
    const ghostPayment = ctx.gateway.captureOrder(ghostOrder.id);

    // I: a processed refund at the gateway with no local refund row.
    const bookingA = await createConfirmedBooking(ctx, player.agent, turf.id, slotStartAt(futureDate(7), '18:00'));
    const ghostRefund = await ctx.gateway.createRefund({
      paymentId: bookingA.gatewayPaymentId,
      amountMinor: bookingA.amountMinor,
      currency: 'INR',
      idempotencyKey: 'orphan_refund_key_0001',
      notes: {},
    });
    ctx.gateway.processRefund(ghostRefund.id);

    const run = await createReconciliationRun(ctx.pool, { provider: 'razorpay' });
    const result = await processReconciliationRun(ctx.pool, ctx.gateway, run.id);
    expect(result).toMatchObject({
      id: run.id,
      status: 'COMPLETED',
      paymentsChecked: 4,
      refundsChecked: 3,
      issuesFound: 3,
    });

    const settledC = await ctx.pool.query('SELECT status, processed_at, last_error FROM refunds WHERE id = $1', [
      refundC,
    ]);
    expect(settledC.rows[0].status).toBe('SUCCEEDED');
    expect(settledC.rows[0].processed_at).not.toBeNull();
    expect(settledC.rows[0].last_error).toBeNull();
    expect(
      await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'refund_succeeded' AND dedupe_key = $1`, [
        `refund_succeeded:${refundC}`,
      ]),
    ).toBe(1);
    expect(
      await countRows(`SELECT count(*)::text AS count FROM audit_logs WHERE action = 'refund.succeeded' AND entity_id = $1`, [
        refundC,
      ]),
    ).toBe(1);

    const failedD = await ctx.pool.query('SELECT status, last_error, processed_at FROM refunds WHERE id = $1', [
      refundD,
    ]);
    expect(failedD.rows[0].status).toBe('FAILED');
    expect(failedD.rows[0].last_error).toContain('Beneficiary bank rejected');
    expect(failedD.rows[0].processed_at).toBeNull();
    expect(
      await countRows(`SELECT count(*)::text AS count FROM outbox_messages WHERE topic = 'refund_failed' AND dedupe_key = $1`, [
        `refund_failed:${refundD}`,
      ]),
    ).toBe(1);

    const issues = await ctx.pool.query(
      `SELECT id, run_id, type, provider_ref, payment_id, refund_id, status, details
         FROM reconciliation_issues ORDER BY type::text, provider_ref`,
    );
    expect(issues.rows).toHaveLength(3);
    const refundIssue = issues.rows.find((row) => row.type === 'REFUND_FAILED');
    expect(refundIssue).toMatchObject({
      run_id: run.id,
      type: 'REFUND_FAILED',
      provider_ref: providerRefundD,
      payment_id: bookingD.paymentId,
      refund_id: refundD,
      status: 'OPEN',
    });
    expect(refundIssue!.details).toMatchObject({ error: 'Beneficiary bank rejected the credit', source: 'reconciliation' });
    expect(refundIssue!.details).not.toHaveProperty('reason');
    const missingPayment = issues.rows.find((row) => row.type === 'MISSING_LOCAL_PAYMENT');
    expect(missingPayment).toMatchObject({
      run_id: run.id,
      type: 'MISSING_LOCAL_PAYMENT',
      provider_ref: ghostPayment.id,
      payment_id: null,
      refund_id: null,
      status: 'OPEN',
    });
    expect(missingPayment!.details).toMatchObject({
      reason: 'gateway_payment_not_in_local_ledger',
      gatewayOrderId: ghostOrder.id,
      amountMinor: 50000,
      currency: 'INR',
      gatewayStatus: 'captured',
    });
    const missingRefund = issues.rows.find((row) => row.type === 'MISSING_LOCAL_REFUND');
    expect(missingRefund).toMatchObject({
      run_id: run.id,
      type: 'MISSING_LOCAL_REFUND',
      provider_ref: ghostRefund.id,
      payment_id: null,
      refund_id: null,
      status: 'OPEN',
    });
    expect(missingRefund!.details).toMatchObject({
      reason: 'gateway_refund_not_in_local_ledger',
      gatewayPaymentId: bookingA.gatewayPaymentId,
      gatewayAmountMinor: bookingA.amountMinor,
      gatewayCurrency: 'INR',
      gatewayStatus: 'processed',
    });

    // A second run finds the same open problems: no duplicate issue rows are
    // created, all three open issues are counted and linked to the new run.
    const second = await createReconciliationRun(ctx.pool, { provider: 'razorpay' });
    const secondResult = await processReconciliationRun(ctx.pool, ctx.gateway, second.id);
    expect(secondResult).toMatchObject({ status: 'COMPLETED', issuesFound: 3 });
    expect(await countRows('SELECT count(*)::text AS count FROM reconciliation_issues')).toBe(3);
    const ghostIssueAfter = await ctx.pool.query(
      `SELECT id, run_id FROM reconciliation_issues WHERE type = 'MISSING_LOCAL_PAYMENT' AND provider_ref = $1`,
      [ghostPayment.id],
    );
    expect(ghostIssueAfter.rows).toEqual([{ id: missingPayment!.id, run_id: second.id }]);
  });
});

describe('admin reconciliation issue endpoints', () => {
  async function createIssue(): Promise<string> {
    // An unknown order capture webhook opens a MISSING_LOCAL_PAYMENT issue.
    const webhook = paymentWebhookEvent({
      eventId: 'evt_issue_seed',
      orderId: 'order_unknown_issue_seed',
      paymentId: 'pay_unknown_issue_seed',
      amountMinor: 100000,
    });
    expect((await sendWebhook(ctx, webhook)).status).toBe(200);
    const issue = await ctx.pool.query(`SELECT id FROM reconciliation_issues WHERE provider_ref = 'pay_unknown_issue_seed'`);
    expect(issue.rows[0].id).toBeTruthy();
    return issue.rows[0].id as string;
  }

  it('lists open issues with pagination and resolves or ignores them exactly once with an audit entry', async () => {
    const issueId = await createIssue();
    const admin = await createAdminAgent(ctx);
    const player = await registerPlayer(ctx);

    const forbidden = await player.agent.get('/api/v1/admin/reconciliation/issues').set('Origin', TEST_ORIGIN);
    expect(forbidden.status).toBe(403);

    const list = await admin.agent.get('/api/v1/admin/reconciliation/issues?status=OPEN').set('Origin', TEST_ORIGIN);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      id: issueId,
      runId: null,
      type: 'MISSING_LOCAL_PAYMENT',
      providerRef: 'pay_unknown_issue_seed',
      status: 'OPEN',
      note: null,
      resolvedByUserId: null,
      resolvedAt: null,
    });
    expect(list.body.pagination).toEqual({ page: 1, limit: 20, total: 1, totalPages: 1 });

    const empty = await admin.agent.get('/api/v1/admin/reconciliation/issues?status=RESOLVED').set('Origin', TEST_ORIGIN);
    expect(empty.body.data).toEqual([]);
    expect(empty.body.pagination.total).toBe(0);

    const badStatus = await admin.agent.get('/api/v1/admin/reconciliation/issues?status=BOGUS').set('Origin', TEST_ORIGIN);
    expect(badStatus.status).toBe(400);

    const emptyNote = await admin.agent
      .patch(`/api/v1/admin/reconciliation/issues/${issueId}`)
      .set('Origin', TEST_ORIGIN)
      .send({ status: 'RESOLVED', note: '   ' });
    expect(emptyNote.status).toBe(400);
    expect(emptyNote.body.error.code).toBe('VALIDATION_ERROR');

    const extraField = await admin.agent
      .patch(`/api/v1/admin/reconciliation/issues/${issueId}`)
      .set('Origin', TEST_ORIGIN)
      .send({ status: 'RESOLVED', note: 'Checked', extra: true });
    expect(extraField.status).toBe(400);
    expect(extraField.body.error.code).toBe('VALIDATION_ERROR');

    const resolved = await admin.agent
      .patch(`/api/v1/admin/reconciliation/issues/${issueId}`)
      .set('Origin', TEST_ORIGIN)
      .send({ status: 'RESOLVED', note: 'Verified with the bank statement' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.data).toMatchObject({
      id: issueId,
      status: 'RESOLVED',
      note: 'Verified with the bank statement',
      resolvedByUserId: admin.user.id,
      details: { reason: 'capture_for_unknown_order' },
    });
    expect(resolved.body.data.resolvedAt).not.toBeNull();

    const audit = await ctx.pool.query(
      `SELECT actor_user_id, actor_role, entity_type, entity_id, metadata
         FROM audit_logs WHERE action = 'reconciliation_issue.resolved'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_user_id: admin.user.id,
      actor_role: 'ADMIN',
      entity_type: 'reconciliation_issue',
      entity_id: issueId,
      metadata: {
        issueId,
        type: 'MISSING_LOCAL_PAYMENT',
        providerRef: 'pay_unknown_issue_seed',
        previousStatus: 'OPEN',
        status: 'RESOLVED',
        note: 'Verified with the bank statement',
      },
    });

    const again = await admin.agent
      .patch(`/api/v1/admin/reconciliation/issues/${issueId}`)
      .set('Origin', TEST_ORIGIN)
      .send({ status: 'IGNORED' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_PROCESSED');
    expect(again.body.error.details).toEqual({ issueId, status: 'RESOLVED' });

    const unknown = await admin.agent
      .patch('/api/v1/admin/reconciliation/issues/00000000-0000-4000-8000-000000000000')
      .set('Origin', TEST_ORIGIN)
      .send({ status: 'IGNORED' });
    expect(unknown.status).toBe(404);
  });
});
