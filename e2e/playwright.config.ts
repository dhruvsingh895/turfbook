import { defineConfig } from '@playwright/test';
import { WEB_ORIGIN } from './support/env';

/**
 * Committed mobile-viewport browser E2E suite.
 *
 * Runs against an isolated `_e2e` Postgres database and Redis DB 2, an E2E API
 * process on port 3100, and Vite on port 5273 (matching API APP_ORIGIN). Tests
 * run serially because each test resets the shared database and Redis state.
 * On Windows the browser is the locally installed Microsoft Edge (`msedge`
 * channel) by default; on Linux/CI Playwright's bundled Chromium is used.
 * Override with E2E_BROWSER_CHANNEL (for example `chrome` or `chromium`).
 */
const browserChannel =
  process.env.E2E_BROWSER_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined);

export default defineConfig({
  testDir: './tests',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    baseURL: WEB_ORIGIN,
    browserName: 'chromium',
    channel: browserChannel,
    headless: process.env.E2E_HEADED === '1' ? false : true,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'off',
  },
});
