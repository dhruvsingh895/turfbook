import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  E2E_PASSWORD,
  createHold,
  futureLocalDate,
  kolkataStartAt,
  registerAccount,
  resetState,
  seedPublishedTurf,
} from '../support/api';
import { expectMobileLayout } from '../support/mobile';
import { mockRazorpayCheckout } from '../support/razorpay';
import { payHeldBookingWithMockCheckout, showDaySlots, uiLogin, uiRegister } from '../support/ui';

test.beforeEach(async ({ context }) => {
  await resetState();
  await mockRazorpayCheckout(context);
});

test('player registers on mobile, searches, books and pays, then cancels with a full refund', async ({
  page,
}) => {
  const seeded = await seedPublishedTurf('E2E Riverside Turf');
  const bookingDate = futureLocalDate(3);
  const player = {
    fullName: 'E2E Player One',
    email: 'player.one@example.test',
    password: E2E_PASSWORD,
  };

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Turfs taking bookings' })).toBeVisible();
  await expect(page.locator('.turf-card').filter({ hasText: 'E2E Riverside Turf' })).toBeVisible();
  await expectMobileLayout(page, 'browse home');

  // Search and filter, then clear back to the full list.
  await page.locator('#search-q').fill('Riverside');
  await page.locator('#search-city').fill('Pune');
  await page.locator('#search-sport').selectOption('football');
  const filteredResponse = page.waitForResponse(
    (res) =>
      res.request().method() === 'GET' &&
      res.url().includes('/api/v1/turfs?') &&
      res.url().includes('q=Riverside') &&
      res.url().includes('city=Pune') &&
      res.url().includes('sport=football'),
  );
  await page.getByRole('button', { name: 'Search turfs' }).click();
  await expect(page).toHaveURL(/[?&]q=Riverside/);
  await filteredResponse;
  await expect(page.locator('.turf-card').filter({ hasText: 'E2E Riverside Turf' })).toBeVisible();
  const emptyResponse = page.waitForResponse(
    (res) =>
      res.request().method() === 'GET' &&
      res.url().includes('/api/v1/turfs?') &&
      res.url().includes('q=NoSuchVenue'),
  );
  await page.locator('#search-q').fill('NoSuchVenue');
  await page.getByRole('button', { name: 'Search turfs' }).click();
  await expect(page).toHaveURL(/[?&]q=NoSuchVenue/);
  await emptyResponse;
  await expect(page.getByText('No turfs match those filters')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await expect(page.locator('.turf-card').filter({ hasText: 'E2E Riverside Turf' })).toBeVisible();

  // Register through the real form.
  await page.getByRole('link', { name: 'Sign up' }).click();
  await uiRegister(page, player);
  await expect(page.getByRole('link', { name: 'My bookings' })).toBeVisible();

  // Open the turf and request one specific day so the exact slot is stable.
  await page
    .locator('.turf-card')
    .filter({ hasText: 'E2E Riverside Turf' })
    .getByRole('link', { name: 'View slots' })
    .click();
  await expect(page).toHaveURL(new RegExp(`/turfs/${seeded.turf.id}$`));
  await expectMobileLayout(page, 'turf detail');
  await page.locator('#availability-from').fill(bookingDate);
  await page.locator('#availability-to').fill(bookingDate);
  const availabilityResponse = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/v1/turfs/${seeded.turf.id}/availability`) &&
      res.request().method() === 'GET' &&
      res.status() === 200,
  );
  await page.getByRole('button', { name: 'Show slots' }).click();
  await availabilityResponse;

  const morningSlot = page.locator('.slot-available[aria-label^="Book 06:00 to 07:00"]');
  await expect(morningSlot).toBeVisible();
  await morningSlot.click();

  // Held booking page: countdown + badges + pay button.
  await expect(page).toHaveURL(/\/bookings\/[0-9a-f-]+$/);
  await expect(page.locator('.heading-badges .badge-held')).toBeVisible();
  await expect(page.getByRole('timer')).toBeVisible();
  await expect(page.getByText('Slot held!')).toBeVisible();
  await expectMobileLayout(page, 'booking detail held');

  await payHeldBookingWithMockCheckout(page);
  await expect(page.getByRole('heading', { name: 'Booking confirmed' })).toBeVisible();
  await expect(page.getByText('Payment confirmed! Your booking is locked in.')).toBeVisible();
  await expectMobileLayout(page, 'booking detail confirmed');

  // My bookings shows the confirmed booking under Upcoming.
  await page.getByRole('link', { name: 'My bookings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'My bookings' })).toBeVisible();
  const upcomingCard = page.locator('.booking-card').filter({ hasText: 'E2E Riverside Turf' });
  await expect(upcomingCard).toBeVisible();
  await expect(upcomingCard.locator('.badge-confirmed')).toBeVisible();
  await expectMobileLayout(page, 'my bookings upcoming');

  await upcomingCard.getByRole('link', { name: 'View booking' }).click();
  await expect(page.getByRole('button', { name: 'Cancel booking' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel booking' }).click();
  await expect(page.getByRole('heading', { name: 'Cancel this booking?' })).toBeVisible();
  await page.getByRole('button', { name: 'Confirm cancellation' }).click();
  await expect(
    page.getByText(/Booking cancelled\. A full refund of ₹1,000 was created and is currently Pending\./),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Booking cancelled' }).last()).toBeVisible();
  await expect(page.locator('.refund-section')).toContainText('Refunds');
  await expect(page.locator('.refund-section')).toContainText('₹1,000');
  await expect(page.locator('.refund-section .badge-pending')).toBeVisible();
  await expectMobileLayout(page, 'booking detail cancelled');

  // Cancelled booking shows under Past & cancelled in My bookings.
  await page.getByRole('link', { name: 'My bookings', exact: true }).click();
  await page.getByRole('tab', { name: 'Past & cancelled' }).click();
  const cancelledCard = page.locator('.booking-card').filter({ hasText: 'E2E Riverside Turf' });
  await expect(cancelledCard).toBeVisible();
  await expect(cancelledCard.locator('.badge-cancelled')).toBeVisible();
});

test('player joins a waitlist on mobile, gets an offer, and pays to fulfil it', async ({ page }) => {
  const seeded = await seedPublishedTurf('E2E Waitlist Arena');
  const slotDate = futureLocalDate(4);
  const startAt = kolkataStartAt(slotDate, '10:00');
  const holder = await registerAccount('holder', 'Holder');
  const hold = await createHold(holder.client, seeded.turf.id, startAt);

  const waiter = await registerAccount('waiter', 'Waiter');
  await uiLogin(page, waiter.email, waiter.password);

  await showDaySlots(page, seeded.turf.id, slotDate);
  const joinButton = page.locator('[data-testid="join-waitlist"]').filter({ hasText: '10:00–11:00' });
  await expect(joinButton).toBeVisible();
  await joinButton.click();
  await expect(page.getByText(/You're on the waitlist for 10:00–11:00 at position #1/)).toBeVisible();
  await expectMobileLayout(page, 'turf detail waitlist joined');

  await page.getByRole('link', { name: 'View my waitlist' }).click();
  await expect(page).toHaveURL(/\/waitlist$/);
  const waitingCard = page.locator('article.waitlist-card[data-waitlist-status="WAITING"]');
  await expect(waitingCard).toBeVisible();
  await expect(waitingCard).toContainText('Position #1');
  await expectMobileLayout(page, 'waitlist waiting');

  // The holder releases the slot; the waitlist offer is created in the same transaction.
  await holder.client.expectOk('POST', `/bookings/${hold.id}/cancel`, {
    idempotencyKey: randomUUID(),
  });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const offeredCard = page.locator('article.waitlist-card[data-waitlist-status="OFFERED"]');
  await expect(offeredCard).toBeVisible();
  await expect(offeredCard.locator('.waitlist-offer-box')).toBeVisible();
  await expect(offeredCard.getByRole('timer')).toBeVisible();
  await expect(offeredCard.getByTestId('waitlist-pay-offer')).toBeVisible();
  await expectMobileLayout(page, 'waitlist offered');

  await offeredCard.getByTestId('waitlist-pay-offer').click();
  await expect(page).toHaveURL(/\/bookings\/[0-9a-f-]+$/);
  await expect(page.locator('.heading-badges .badge-held')).toBeVisible();
  await payHeldBookingWithMockCheckout(page);

  await page.getByRole('link', { name: 'Waitlist', exact: true }).click();
  const fulfilledCard = page.locator('article.waitlist-card[data-waitlist-status="FULFILLED"]');
  await expect(fulfilledCard).toBeVisible();
  await expect(fulfilledCard).toContainText('Offer accepted');
  await expect(fulfilledCard.getByRole('link', { name: 'View my bookings' })).toBeVisible();
});

test('player withdraws from a waitlist and declines an offer on mobile', async ({ page }) => {
  const seeded = await seedPublishedTurf('E2E Decline Arena');
  const slotDate = futureLocalDate(4);
  const startAt = kolkataStartAt(slotDate, '11:00');
  const holder = await registerAccount('holder', 'Holder');
  const hold = await createHold(holder.client, seeded.turf.id, startAt);

  const waiter = await registerAccount('waiter', 'Waiter');
  await uiLogin(page, waiter.email, waiter.password);

  // Join, then withdraw from the waitlist page.
  await showDaySlots(page, seeded.turf.id, slotDate);
  await page.locator('[data-testid="join-waitlist"]').filter({ hasText: '11:00–12:00' }).click();
  await expect(page.getByText(/You're on the waitlist for 11:00–12:00/)).toBeVisible();
  await page.getByRole('link', { name: 'View my waitlist' }).click();
  await expect(page.locator('article.waitlist-card[data-waitlist-status="WAITING"]')).toBeVisible();
  await page.getByTestId('waitlist-withdraw').click();
  const withdrawDialog = page.getByRole('dialog', { name: 'Withdraw from waitlist?' });
  await expect(withdrawDialog).toBeVisible();
  await withdrawDialog.getByRole('button', { name: 'Withdraw', exact: true }).click();
  await expect(page.getByText('Withdrawn from the waitlist.')).toBeVisible();
  await expect(page.locator('article.waitlist-card[data-waitlist-status="CANCELLED"]')).toBeVisible();

  // Join again, open the waitlist, then release the slot and refresh into an offer.
  await showDaySlots(page, seeded.turf.id, slotDate);
  await page.locator('[data-testid="join-waitlist"]').filter({ hasText: '11:00–12:00' }).click();
  await expect(page.getByText(/You're on the waitlist for 11:00–12:00/)).toBeVisible();
  await page.getByRole('link', { name: 'View my waitlist' }).click();
  await expect(page.locator('article.waitlist-card[data-waitlist-status="WAITING"]')).toBeVisible();
  await holder.client.expectOk('POST', `/bookings/${hold.id}/cancel`, {
    idempotencyKey: randomUUID(),
  });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const offeredCard = page.locator('article.waitlist-card[data-waitlist-status="OFFERED"]');
  await expect(offeredCard).toBeVisible();
  await offeredCard.getByTestId('waitlist-decline').click();
  const declineDialog = page.getByRole('dialog', { name: 'Decline this offer?' });
  await expect(declineDialog).toBeVisible();
  await expectMobileLayout(page, 'waitlist decline dialog');
  await declineDialog.getByRole('button', { name: 'Decline offer', exact: true }).click();
  await expect(
    page.getByText('Offer declined. The hold was released and the slot is being offered to the next person in line.'),
  ).toBeVisible();
  const declinedCard = page.locator('article.waitlist-card[data-waitlist-status="DECLINED"]');
  await expect(declinedCard).toBeVisible();
  await expect(declinedCard).toContainText('You declined this offer.');
  await expectMobileLayout(page, 'waitlist declined');

  // The declined offer's hold was released: nobody else can hold it and it is bookable again.
  const availability = await waiter.client.expectOk<any>(
    'GET',
    `/turfs/${seeded.turf.id}/availability?from=${slotDate}&to=${slotDate}`,
  );
  const slot = availability.days[0].slots.find(
    (item: any) => item.startAt === startAt,
  );
  expect(slot?.status).toBe('AVAILABLE');
});
