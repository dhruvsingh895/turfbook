import { expect, test } from '@playwright/test';
import {
  approvePendingApplication,
  createPaidBookingViaApi,
  createPublishedTurf,
  futureLocalDate,
  kolkataStartAt,
  loginAdminClient,
  processReconciliation,
  registerAccount,
  resetState,
} from '../support/api';
import { ADMIN_EMAIL, ADMIN_PASSWORD } from '../support/env';
import { expectMobileLayout } from '../support/mobile';
import { mockRazorpayCheckout } from '../support/razorpay';
import { uiLogin } from '../support/ui';

test.beforeEach(async ({ context }) => {
  await resetState();
  await mockRazorpayCheckout(context);
});

test('admin reviews owner applications, runs reconciliation, and searches the audit log on mobile', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const adminClient = await loginAdminClient();

  // Seed an approved owner + published turf + one real paid booking so the
  // reconciliation run has a gateway payment to compare against local state.
  const ownerAccount = await registerAccount('ownerfix', 'Owner');
  const seededBusiness = 'E2E Seeded Sports';
  await ownerAccount.client.submitOwnerApplication(seededBusiness, '+91 9000000001', 'Seed owner.');
  await approvePendingApplication(adminClient, seededBusiness);
  const turf = await createPublishedTurf(ownerAccount.client, { name: 'E2E Reconciliation Turf' });
  const playerAccount = await registerAccount('playerfix', 'Player');
  await createPaidBookingViaApi(
    ownerAccount.client,
    playerAccount.client,
    turf.id,
    kolkataStartAt(futureLocalDate(3), '06:00'),
  );

  // Two pending applications for the UI review flows. The long email local
  // parts make sure the applicant line wraps instead of widening the card on
  // narrow screens regardless of platform font metrics.
  const approveApplicant = await registerAccount('appapprovelongaddress', 'Applicant');
  await approveApplicant.client.submitOwnerApplication(
    'E2E Approved Sports',
    '+91 9000000002',
    'Approve this application.',
  );
  const rejectApplicant = await registerAccount('apprejectverylongaddress', 'Applicant');
  await rejectApplicant.client.submitOwnerApplication(
    'E2E Rejected Sports',
    '+91 9000000003',
    'Reject this application.',
  );

  await uiLogin(page, ADMIN_EMAIL, ADMIN_PASSWORD);
  await page.getByRole('link', { name: 'Admin', exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await expect(
    page.getByRole('heading', { name: 'Approvals, reconciliation & audit' }),
  ).toBeVisible();
  await expect(page.getByRole('tablist', { name: 'Admin sections' })).toBeVisible();

  // Approve the first pending application via the confirmation dialog.
  const approvedCard = page.locator('article.admin-card').filter({ hasText: 'E2E Approved Sports' });
  await expect(approvedCard).toBeVisible();
  await expectMobileLayout(page, 'admin applications');
  await approvedCard.getByRole('button', { name: 'Approve as owner' }).click();
  const approveDialog = page.getByRole('dialog', { name: 'Approve this owner application?' });
  await expect(approveDialog).toBeVisible();
  await approveDialog.getByRole('button', { name: 'Approve as owner', exact: true }).click();
  await expect(page.getByText(/Approved E2E Approved Sports\./)).toBeVisible();
  await expect(approvedCard).toHaveCount(0);

  await page.locator('#admin-app-status').selectOption('APPROVED');
  await expect(
    page.locator('article.admin-card').filter({ hasText: 'E2E Approved Sports' }),
  ).toBeVisible();
  await page.locator('#admin-app-status').selectOption('PENDING');

  // Reject the second application, first without a reason (validation), then with one.
  const rejectedCard = page.locator('article.admin-card').filter({ hasText: 'E2E Rejected Sports' });
  await expect(rejectedCard).toBeVisible();
  await rejectedCard.getByRole('button', { name: 'Reject', exact: true }).click();
  const rejectDialog = page.getByRole('dialog', { name: 'Reject this owner application?' });
  await expect(rejectDialog).toBeVisible();
  await rejectDialog.getByRole('button', { name: 'Reject application', exact: true }).click();
  await expect(rejectDialog.getByText('A rejection reason is required.')).toBeVisible();
  await page.locator('#admin-reject-reason').fill('E2E incomplete documents');
  await rejectDialog.getByRole('button', { name: 'Reject application', exact: true }).click();
  await expect(page.getByText(/Rejected E2E Rejected Sports\./)).toBeVisible();
  await expect(rejectedCard).toHaveCount(0);

  await page.locator('#admin-app-status').selectOption('REJECTED');
  const rejectedViewCard = page.locator('article.admin-card').filter({
    hasText: 'E2E Rejected Sports',
  });
  await expect(rejectedViewCard).toBeVisible();
  await expect(rejectedViewCard.locator('.badge-rejected')).toBeVisible();
  await expect(rejectedViewCard).toContainText('E2E incomplete documents');

  // Reconciliation: queue a run from the UI, let the E2E control route execute it,
  // and verify the page's polling shows the completed run summary.
  await page.getByRole('tab', { name: 'Reconciliation' }).click();
  await expect(page.locator('[data-testid="reconciliation-section"]')).toBeVisible();
  const queuedRun = page.waitForResponse(
    (res) =>
      res.url().includes('/api/v1/admin/reconciliation/runs') &&
      res.request().method() === 'POST' &&
      res.status() === 202,
  );
  await page.getByTestId('start-reconciliation-run').click();
  await queuedRun;
  // The page polls the new run immediately, so the transient "waiting" line
  // can be replaced by the RUNNING run summary before an assertion sees it.
  const summary = page.getByTestId('reconciliation-run-summary');
  await expect(summary).toBeVisible({ timeout: 15_000 });
  await expect(summary.locator('.badge-running')).toBeVisible();
  const processed = await processReconciliation();
  expect(processed.data.length).toBeGreaterThanOrEqual(1);
  expect(processed.data[0]?.status).toBe('COMPLETED');
  await expect(summary.locator('.badge-completed')).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByText(/Reconciliation run completed: checked \d+ payments? and \d+ refunds?;/),
  ).toBeVisible({ timeout: 15_000 });
  await expectMobileLayout(page, 'admin reconciliation');

  // Audit log: exact-action filters surface the approval and rejection entries.
  await page.getByRole('tab', { name: 'Audit log' }).click();
  await expect(page.getByRole('region', { name: 'Audit log entries' })).toBeVisible();
  const filterForm = page.locator('form.filter-form');
  const approvedAuditResponse = page.waitForResponse(
    (res) =>
      res.url().includes('/api/v1/admin/audit-logs') &&
      res.url().includes('action=owner_application.approved') &&
      res.request().method() === 'GET' &&
      res.status() === 200,
  );
  await page.locator('#audit-action').fill('owner_application.approved');
  await filterForm.getByRole('button', { name: 'Apply', exact: true }).click();
  await approvedAuditResponse;
  await expect(page.locator('.audit-table')).toContainText('owner_application.approved');
  await expect(page.locator('.audit-table')).not.toContainText('owner_application.rejected');

  const rejectedAuditResponse = page.waitForResponse(
    (res) =>
      res.url().includes('/api/v1/admin/audit-logs') &&
      res.url().includes('action=owner_application.rejected') &&
      res.request().method() === 'GET' &&
      res.status() === 200,
  );
  await page.locator('#audit-action').fill('owner_application.rejected');
  await filterForm.getByRole('button', { name: 'Apply', exact: true }).click();
  await rejectedAuditResponse;
  await expect(page.locator('.audit-table tbody tr')).toHaveCount(1);
  await expect(page.locator('.audit-table tbody tr').first()).toContainText(
    'owner_application.rejected',
  );
  await expectMobileLayout(page, 'admin audit');

  // API cross-check: the approved applicant is now an OWNER; the rejected one stayed PLAYER.
  const approvedSession = await approveApplicant.client.expectOk<{ user: { role: string } }>(
    'GET',
    '/auth/me',
  );
  expect(approvedSession.user.role).toBe('OWNER');
  const rejectedSession = await rejectApplicant.client.expectOk<{ user: { role: string } }>(
    'GET',
    '/auth/me',
  );
  expect(rejectedSession.user.role).toBe('PLAYER');
});
