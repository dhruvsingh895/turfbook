import type { BrowserContext } from '@playwright/test';

/**
 * Stand-in for Razorpay's Checkout script. When the page opens Checkout, it
 * asks the E2E control endpoint to capture the order in the in-process fake
 * gateway (which returns a real payment id + valid HMAC), then invokes the
 * page's success handler so the real verify-payment API call runs.
 */
export const MOCK_RAZORPAY_CHECKOUT_JS = `
(function () {
  function MockRazorpay(options) {
    this.options = options;
    this.handlers = {};
    this.open = function () {
      var self = this;
      fetch('/api/v1/__e2e__/payments/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: self.options.order_id })
      })
        .then(function (res) {
          if (!res.ok) throw new Error('E2E capture failed with HTTP ' + res.status);
          return res.json();
        })
        .then(function (data) {
          if (typeof self.options.handler === 'function') {
            self.options.handler({
              razorpay_order_id: data.razorpayOrderId,
              razorpay_payment_id: data.razorpayPaymentId,
              razorpay_signature: data.razorpaySignature
            });
          }
        })
        .catch(function (error) {
          if (typeof self.handlers['payment.failed'] === 'function') {
            self.handlers['payment.failed']({ error: { description: error.message } });
          }
          if (self.options.modal && typeof self.options.modal.ondismiss === 'function') {
            self.options.modal.ondismiss();
          }
        });
    };
  }
  MockRazorpay.prototype.on = function (event, handler) {
    this.handlers[event] = handler;
  };
  MockRazorpay.prototype.close = function () {};
  window.Razorpay = MockRazorpay;
})();
`;

export async function mockRazorpayCheckout(context: BrowserContext): Promise<void> {
  await context.route('https://checkout.razorpay.com/v1/checkout.js', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript; charset=utf-8',
      body: MOCK_RAZORPAY_CHECKOUT_JS,
    });
  });
}
