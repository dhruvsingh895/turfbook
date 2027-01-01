import { afterEach, describe, expect, it, vi } from 'vitest';

function stubProductionBase(gateway: 'razorpay' | 'demo' | 'fake'): void {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('APP_ORIGIN', 'https://turfbook.example');
  vi.stubEnv('SMTP_HOST', 'smtp.example');
  vi.stubEnv('EMAIL_FROM', 'bookings@example.com');
  vi.stubEnv('PAYMENT_GATEWAY', gateway);
  vi.stubEnv('RAZORPAY_KEY_ID', '');
  vi.stubEnv('RAZORPAY_KEY_SECRET', '');
  vi.stubEnv('RAZORPAY_WEBHOOK_SECRET', '');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('PAYMENT_GATEWAY production configuration', () => {
  it('accepts the simulated demo gateway without Razorpay keys', async () => {
    stubProductionBase('demo');
    vi.resetModules();
    const { config } = await import('../src/config.js');
    expect(config.isProduction).toBe(true);
    expect(config.paymentGateway).toBe('demo');
  });

  it('still requires Razorpay keys when the gateway is razorpay', async () => {
    stubProductionBase('razorpay');
    vi.resetModules();
    await expect(import('../src/config.js')).rejects.toThrow(
      /RAZORPAY_KEY_ID: required in production[\s\S]*RAZORPAY_KEY_SECRET: required in production[\s\S]*RAZORPAY_WEBHOOK_SECRET: required in production/,
    );
  });

  it('still rejects the in-memory fake gateway in production', async () => {
    stubProductionBase('fake');
    vi.resetModules();
    await expect(import('../src/config.js')).rejects.toThrow(/the fake gateway is not allowed in production/);
  });
});
