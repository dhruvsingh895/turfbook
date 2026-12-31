import { expect, test } from '@playwright/test';
import {
  approvePendingApplication,
  createPaidBookingViaApi,
  futureLocalDate,
  kolkataStartAt,
  loginAdminClient,
  registerAccount,
  resetState,
  seedPublishedTurf,
} from '../support/api';
import { expectMobileLayout } from '../support/mobile';
import { mockRazorpayCheckout } from '../support/razorpay';
import { uiLogin, uiRegister } from '../support/ui';

test.beforeEach(async ({ context }) => {
  await resetState();
  await mockRazorpayCheckout(context);
});

test('owner applies, publishes a turf, edits details, saves schedule, blocks dates, and views stats', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const ownerAccount = {
    fullName: 'E2E Owner One',
    email: 'owner.one@example.test',
    password: 'E2eOwnerPassword!2026',
  };
  const businessName = 'E2E Monsoon Sports';

  await uiRegister(page, ownerAccount);
  await page.getByRole('link', { name: 'Become an owner' }).click();
  await expect(page.getByRole('heading', { name: 'Become a turf owner' })).toBeVisible();
  await page.locator('#apply-business').fill(businessName);
  await page.locator('#apply-phone').fill('+91 90000 00001');
  await page.locator('#apply-note').fill('E2E fixture venue application.');
  await page.getByRole('button', { name: 'Submit application' }).click();
  await expect(page.getByRole('heading', { name: 'Under review' })).toBeVisible();
  await expect(page.locator('.status-card .badge-pending')).toBeVisible();
  await expectMobileLayout(page, 'owner application pending');

  // Admin approval happens through the real API; the owner refreshes status in the UI.
  const admin = await loginAdminClient();
  await approvePendingApplication(admin, businessName);
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(page.getByRole('heading', { name: 'Your turfs', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: '+ Add a turf' })).toBeVisible();
  await expectMobileLayout(page, 'owner studio empty');

  // Create a draft turf with the form defaults (7 days 06:00-23:00, peak 18:00-22:00).
  await page.getByRole('link', { name: '+ Add a turf' }).click();
  await expect(page.getByRole('heading', { name: 'Add a turf' })).toBeVisible();
  await page.locator('#turf-name').fill('E2E Monsoon Arena');
  await page.locator('#turf-city').fill('Pune');
  await page.locator('#turf-address').fill('44 Baner Road');
  await page.locator('#turf-description').fill('Floodlit turf created by the E2E owner journey.');
  await page.getByRole('button', { name: 'Create draft turf' }).click();
  await expect(page).toHaveURL(/\/owner\/turfs\/[0-9a-f-]+$/);
  await expect(page.getByText('Turf created as a')).toBeVisible();
  await expect(page.locator('.heading-badges .badge-draft')).toBeVisible();
  await expectMobileLayout(page, 'manage turf draft');

  await page.getByRole('button', { name: 'Publish turf' }).click();
  await expect(page.getByText(/Turf published/)).toBeVisible();
  await expect(page.locator('.heading-badges .badge-active')).toBeVisible();
  await expect(page.getByRole('link', { name: 'View public page' })).toBeVisible();

  // Details & status: edit details and save.
  await page.locator('#manage-name').fill('E2E Monsoon Arena Updated');
  await page.locator('#manage-base-price').fill('1200');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('.alert-success').filter({ hasText: 'Turf details saved.' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'E2E Monsoon Arena Updated' })).toBeVisible();

  // Hours & pricing: both schedule editors save successfully.
  await page.getByRole('tab', { name: 'Hours & pricing' }).click();
  await expect(page.getByRole('heading', { name: 'Weekly opening hours' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Peak pricing' })).toBeVisible();
  await page.getByRole('button', { name: 'Save opening hours' }).click();
  await expect(
    page.locator('.alert-success').filter({ hasText: 'Opening hours saved.' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Save peak prices' }).click();
  await expect(
    page.locator('.alert-success').filter({ hasText: 'Peak prices saved.' }),
  ).toBeVisible();
  await expect(page.locator('.alert-error')).toHaveCount(0);

  // Blocked dates: create, keep, then remove.
  await page.getByRole('tab', { name: 'Blocked dates' }).click();
  const blockDate = futureLocalDate(5);
  await page.locator('#block-start').fill(blockDate);
  await page.locator('#block-end').fill(blockDate);
  await page.locator('#block-note').fill('E2E maintenance');
  await page.getByRole('button', { name: 'Block dates' }).click();
  await expect(page.getByText(/The time is no longer bookable\./)).toBeVisible();
  const blocksRegion = page.getByRole('region', { name: 'Blocked dates' });
  await expect(blocksRegion).toBeVisible();
  await expect(blocksRegion).toContainText('E2E maintenance');
  await expectMobileLayout(page, 'manage turf blocks');

  await blocksRegion.getByRole('button', { name: /^Remove block / }).click();
  const removeDialog = page.getByRole('dialog', { name: 'Remove this blocked date?' });
  await expect(removeDialog).toBeVisible();
  await removeDialog.getByRole('button', { name: 'Keep block' }).click();
  await expect(removeDialog).toBeHidden();
  await expect(blocksRegion).toContainText('E2E maintenance');

  await blocksRegion.getByRole('button', { name: /^Remove block / }).click();
  await expect(removeDialog).toBeVisible();
  await removeDialog.getByRole('button', { name: 'Remove block', exact: true }).click();
  await expect(page.getByText('Block removed. The time is bookable again.')).toBeVisible();
  await expect(blocksRegion).toBeHidden();
  await expect(page.getByText('No blocked dates yet.')).toBeVisible();

  // Earnings & occupancy tab loads stats and occupancy bar.
  await page.getByRole('tab', { name: 'Earnings & occupancy' }).click();
  await expect(page.locator('[data-testid="owner-stats-section"]')).toBeVisible();
  await expect(page.locator('[data-testid="owner-stats-net"]')).toBeVisible();
  await expect(page.locator('[role="progressbar"]')).toBeVisible();
  await expectMobileLayout(page, 'manage turf stats');

  // Owner studio lists the published, renamed turf.
  await page.goto('/owner');
  const turfCard = page.locator('.owner-turf-card').filter({ hasText: 'E2E Monsoon Arena Updated' });
  await expect(turfCard).toBeVisible();
  await expect(turfCard.locator('.badge-active')).toBeVisible();
});

test('owner filters bookings and cancels a paid booking with a full refund', async ({ page }) => {
  const seeded = await seedPublishedTurf('E2E Owner Cancel Arena');
  const player = await registerAccount('player', 'Player');
  const bookingDate = futureLocalDate(3);
  const startAt = kolkataStartAt(bookingDate, '06:00');
  const paid = await createPaidBookingViaApi(
    seeded.owner.client,
    player.client,
    seeded.turf.id,
    startAt,
  );

  await uiLogin(page, seeded.owner.email, seeded.owner.password);
  await expect(page.getByRole('link', { name: 'Owner studio' })).toBeVisible();
  await page.getByRole('link', { name: 'Owner studio' }).click();
  const turfCard = page.locator('.owner-turf-card').filter({ hasText: 'E2E Owner Cancel Arena' });
  await expect(turfCard).toBeVisible();
  await turfCard.getByRole('link', { name: 'Manage turf' }).click();
  await expect(page.getByRole('heading', { name: 'E2E Owner Cancel Arena' })).toBeVisible();

  await page.getByRole('tab', { name: 'Bookings' }).click();
  const bookingsRegion = page.getByRole('region', { name: 'Bookings on this turf' });
  await expect(page.getByRole('heading', { name: 'Bookings on this turf' })).toBeVisible();
  await page.locator('#ob-from').fill(bookingDate);
  await page.locator('#ob-to').fill(bookingDate);
  const bookingsResponse = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/v1/owner/turfs/${seeded.turf.id}/bookings`) &&
      res.request().method() === 'GET' &&
      res.status() === 200,
  );
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await bookingsResponse;
  await expect(bookingsRegion).toBeVisible();
  await expect(bookingsRegion).toContainText(player.fullName);
  await expect(bookingsRegion.locator('.badge-confirmed')).toBeVisible();
  await expect(bookingsRegion.locator('.badge-paid')).toBeVisible();
  await expectMobileLayout(page, 'owner bookings');

  // On mobile the table scrolls horizontally; Playwright scrolls the action into view.
  await bookingsRegion.getByRole('button', { name: /^Cancel booking for / }).click();
  await expect(page.locator('#owner-cancel-confirm-title')).toHaveText(
    `Cancel ${player.fullName}'s booking?`,
  );
  await page.locator('#owner-cancel-reason').fill('E2E heavy rain');
  await expect(page.getByRole('button', { name: 'Confirm owner cancellation' })).toBeEnabled();
  await page.getByRole('button', { name: 'Confirm owner cancellation' }).click();
  await expect(
    page.getByText(/Booking cancelled\. A full refund of ₹1,000 was created \(Pending\)/),
  ).toBeVisible();
  await expect(bookingsRegion.locator('.badge-cancelled')).toBeVisible();
  await expect(bookingsRegion.locator('.badge-pending')).toBeVisible();
  await expect(bookingsRegion.getByRole('button', { name: /^Cancel booking for / })).toHaveCount(0);

  // API cross-check: booking cancelled, payment retained, full refund obligation created.
  const booking = await player.client.expectOk<any>('GET', `/bookings/${paid.bookingId}`);
  expect(booking).toMatchObject({
    id: paid.bookingId,
    status: 'CANCELLED',
    cancellationReason: 'OWNER_CANCELLED',
    payment: { status: 'PAID' },
  });
  expect(booking.refunds).toHaveLength(1);
  expect(booking.refunds[0]).toMatchObject({
    amountMinor: 100000,
    status: 'PENDING',
  });
});
