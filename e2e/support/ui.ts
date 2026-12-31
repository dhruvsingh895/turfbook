import { expect, type Page } from '@playwright/test';
import { waitForIdle } from './mobile';

export async function uiRegister(
  page: Page,
  account: { fullName: string; email: string; password: string },
): Promise<void> {
  await page.goto('/register');
  await page.locator('#register-name').fill(account.fullName);
  await page.locator('#register-email').fill(account.email);
  await page.locator('#register-password').fill(account.password);
  await page.locator('#register-confirm').fill(account.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
}

export async function uiLogin(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  await page.goto('/login');
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(password);
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
}

/**
 * Opens a turf's public page and requests exactly `date` (a local YYYY-MM-DD)
 * through the date-range form, waiting for the real availability request.
 */
export async function showDaySlots(page: Page, turfId: string, date: string): Promise<void> {
  await page.goto(`/turfs/${turfId}`);
  await expect(page.locator('#availability-from')).toBeVisible();
  await page.locator('#availability-from').fill(date);
  await page.locator('#availability-to').fill(date);
  const response = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/v1/turfs/${turfId}/availability`) &&
      res.request().method() === 'GET' &&
      res.status() === 200,
  );
  await page.getByRole('button', { name: 'Show slots' }).click();
  await response;
  await waitForIdle(page);
}

/** Clicks the pay button on a HELD booking detail and waits for confirmation. */
export async function payHeldBookingWithMockCheckout(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: /^Pay ₹.* securely$/ })).toBeVisible();
  await page.getByRole('button', { name: /^Pay ₹.* securely$/ }).click();
  await expect(page.getByText('Payment confirmed! Your booking is locked in.')).toBeVisible();
  await expect(page.locator('.heading-badges .badge-confirmed')).toBeVisible();
  await expect(page.locator('.heading-badges .badge-paid')).toBeVisible();
}
