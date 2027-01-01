import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { Alert, Loading, StatusBadge } from '../components/ui';
import { api, ApiError, errorMessage, newIdempotencyKey } from '../lib/api';
import {
  formatCountdown,
  formatDateTime,
  formatMoney,
  formatShortTime,
  titleCase,
} from '../lib/format';
import {
  loadRazorpayScript,
  type RazorpaySuccessResponse,
} from '../lib/razorpay';
import { useCountdown } from '../lib/useCountdown';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import type {
  BookingDto,
  PaymentOrderDto,
  PlayerCancelResponse,
  RefundDto,
  VerifyPaymentDto,
} from '../types';

type MessageVariant = 'success' | 'warning' | 'info' | 'error';

interface PaymentMessage {
  variant: MessageVariant;
  text: string;
}

interface CancelOutcome {
  refund: RefundDto | null;
  hadPaidPayment: boolean;
  paidAmountMinor: number;
}

export function BookingDetailPage() {
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const justBooked = (location.state as { justBooked?: boolean } | null)?.justBooked === true;

  const [booking, setBooking] = useState<BookingDto | null>(null);
  useDocumentTitle(booking ? `Booking · ${booking.turf.name}` : 'Booking');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [paymentMessage, setPaymentMessage] = useState<PaymentMessage | null>(null);
  const [paying, setPaying] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [demoOrder, setDemoOrder] = useState<PaymentOrderDto | null>(null);

  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelOutcome, setCancelOutcome] = useState<CancelOutcome | null>(null);

  const countdown = useCountdown(booking?.status === 'HELD' ? booking.holdExpiresAt : null);
  const expiredRefreshKey = useRef<string | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const confirmHeadingRef = useRef<HTMLHeadingElement>(null);
  const wasConfirmingRef = useRef(false);

  // The inline cancel confirmation replaces the Cancel button, so move focus to
  // the question when it opens and back to the button when it is dismissed.
  useEffect(() => {
    if (confirmCancel) {
      wasConfirmingRef.current = true;
      confirmHeadingRef.current?.focus();
    } else if (wasConfirmingRef.current) {
      wasConfirmingRef.current = false;
      if (cancelButtonRef.current) cancelButtonRef.current.focus();
      else document.getElementById('main-content')?.focus({ preventScroll: true });
    }
  }, [confirmCancel]);

  const loadBooking = useCallback(
    async (options: { silent?: boolean } = {}) => {
      if (!id) return;
      if (!options.silent) setLoading(true);
      try {
        const result = await api<BookingDto>(`/bookings/${id}`);
        setBooking(result.data);
        setLoadError(null);
      } catch (error) {
        if (!options.silent) {
          setLoadError(errorMessage(error, 'Could not load this booking.'));
          setBooking(null);
        }
      } finally {
        if (!options.silent) setLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    setBooking(null);
    setPaymentMessage(null);
    setDemoOrder(null);
    setActionError(null);
    setNotice(null);
    setCancelOutcome(null);
    setConfirmCancel(false);
    setCancelError(null);
    expiredRefreshKey.current = null;
    void loadBooking();
  }, [loadBooking]);

  // Once a hold crosses its expiry, refresh the booking exactly once after a
  // short delay so status changes from the sweeper/another write become visible.
  useEffect(() => {
    if (!booking || booking.status !== 'HELD' || !booking.holdExpiresAt || !countdown.expired) {
      return;
    }
    const key = `${booking.id}:${booking.holdExpiresAt}`;
    if (expiredRefreshKey.current === key) return;
    const timer = window.setTimeout(() => {
      expiredRefreshKey.current = key;
      void loadBooking({ silent: true });
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [booking, countdown.expired, loadBooking]);

  function applyPaymentResult(status: number, data: VerifyPaymentDto, simulated = false) {
    if (status === 202) {
      setPaymentMessage({
        variant: 'info',
        text: simulated
          ? `Simulated payment is still pending (booking ${titleCase(data.bookingStatus)}, payment ${titleCase(data.paymentStatus)}). Refresh in a moment.`
          : `Payment received, but Razorpay has not captured it yet (booking ${titleCase(data.bookingStatus)}, payment ${titleCase(data.paymentStatus)}). We'll confirm it automatically once the gateway captures the payment — refresh in a moment.`,
      });
    } else if (data.bookingStatus === 'CONFIRMED') {
      const refundText = data.refund
        ? ` A refund of ${formatMoney(data.refund.amountMinor)} is ${titleCase(data.refund.status).toLowerCase()}.`
        : '';
      setPaymentMessage({
        variant: 'success',
        text: simulated
          ? `Simulated payment complete — your booking is confirmed. No real money was charged.${refundText}`
          : `Payment confirmed! Your booking is locked in.${refundText}`,
      });
    } else if (
      data.bookingStatus === 'CANCELLED' ||
      data.bookingStatus === 'EXPIRED' ||
      data.paymentStatus === 'UNALLOCATED'
    ) {
      const refundText = data.refund
        ? ` A full${simulated ? ' simulated' : ''} refund of ${formatMoney(data.refund.amountMinor)} was created (${titleCase(data.refund.status)}).`
        : '';
      setPaymentMessage({
        variant: 'warning',
        text: simulated
          ? `Simulated payment arrived too late — the hold was no longer valid, so the booking is ${titleCase(data.bookingStatus).toLowerCase()} and the payment is unallocated.${refundText} No slot is reserved and no real money was moved; the simulated refund is processed automatically.`
          : `Payment arrived too late — the hold was no longer valid, so the booking is ${titleCase(data.bookingStatus).toLowerCase()} and the payment is unallocated.${refundText} No slot is reserved; refunds are processed automatically.`,
      });
    } else {
      setPaymentMessage({
        variant: 'info',
        text: `${simulated ? 'Simulated payment' : 'Payment'} response received. Booking: ${titleCase(data.bookingStatus)}, payment: ${titleCase(data.paymentStatus)}.`,
      });
    }
  }

  async function verifyPayment(order: PaymentOrderDto, response: RazorpaySuccessResponse) {
    setVerifying(true);
    setActionError(null);
    setNotice(null);
    setPaymentMessage(null);
    try {
      const result = await api<VerifyPaymentDto>('/payments/razorpay/verify', {
        method: 'POST',
        body: {
          razorpayOrderId: response.razorpay_order_id || order.razorpayOrderId,
          razorpayPaymentId: response.razorpay_payment_id,
          razorpaySignature: response.razorpay_signature,
        },
      });
      applyPaymentResult(result.status, result.data);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PAYMENT_GATEWAY_ERROR') {
        setPaymentMessage({
          variant: 'warning',
          text: 'We could not reach the payment gateway to verify yet. If money was deducted, it will be reconciled automatically — refresh in a moment.',
        });
      } else if (error instanceof ApiError && error.code === 'PAYMENT_NOT_VERIFIED') {
        setPaymentMessage({
          variant: 'error',
          text: `${error.message} If money was deducted, the payment will be reconciled automatically.`,
        });
      } else {
        setPaymentMessage({
          variant: 'error',
          text: errorMessage(error, 'Payment verification failed.'),
        });
      }
    } finally {
      setCheckoutOpen(false);
      setVerifying(false);
      await loadBooking({ silent: true });
    }
  }

  async function handleDemoConfirm() {
    if (!booking || !demoOrder || verifying) return;
    setVerifying(true);
    setActionError(null);
    setNotice(null);
    setPaymentMessage(null);
    try {
      const result = await api<VerifyPaymentDto>('/payments/demo/confirm', {
        method: 'POST',
        body: { orderId: demoOrder.razorpayOrderId },
      });
      setDemoOrder(null);
      applyPaymentResult(result.status, result.data, true);
    } catch (error) {
      setPaymentMessage({
        variant: 'error',
        text: errorMessage(error, 'Simulated payment failed. Please try again.'),
      });
    } finally {
      setVerifying(false);
      await loadBooking({ silent: true });
    }
  }

  async function handlePay() {
    if (!booking || paying || verifying || checkoutOpen) return;
    setActionError(null);
    setNotice(null);
    setPaymentMessage(null);
    setPaying(true);

    try {
      const orderResult = await api<PaymentOrderDto>(
        `/bookings/${booking.id}/payment-order`,
        { method: 'POST' },
      );
      const order = orderResult.data;

      if (order.provider === 'demo' || order.simulated) {
        setDemoOrder(order);
        return;
      }
      if (order.razorpayOrderId.startsWith('order_fake_')) {
        setPaymentMessage({
          variant: 'warning',
          text: 'The API is running with the local fake payment gateway (smoke/test mode), so Razorpay Checkout cannot be opened. Restart the API with PAYMENT_GATEWAY=razorpay and Razorpay test keys in .env to pay from the browser.',
        });
        return;
      }
      if (!order.razorpayKeyId) {
        setPaymentMessage({
          variant: 'error',
          text: 'The server did not return a Razorpay key id. Add Razorpay test keys to .env and restart the API.',
        });
        return;
      }

      await loadRazorpayScript();
      const RazorpayCtor = window.Razorpay;
      if (typeof RazorpayCtor !== 'function') {
        throw new Error('Razorpay Checkout is unavailable.');
      }

      const checkout = new RazorpayCtor({
        key: order.razorpayKeyId,
        amount: order.amountMinor,
        currency: order.currency,
        name: 'TurfBook',
        description: `${booking.turf.name} · ${formatDateTime(booking.startAt, booking.turf.timezone)}`,
        order_id: order.razorpayOrderId,
        prefill: { name: order.prefill.name, email: order.prefill.email },
        notes: { bookingId: order.bookingId },
        theme: { color: '#0f3d2e' },
        handler: (response) => {
          void verifyPayment(order, response);
        },
        modal: {
          ondismiss: () => {
            setCheckoutOpen(false);
            setNotice('Checkout closed. Your hold is still active until the countdown ends.');
          },
        },
      });
      checkout.on('payment.failed', (response) => {
        const description =
          response.error?.description || response.error?.reason || 'Payment failed at checkout.';
        setActionError(`Payment failed: ${description}`);
      });
      setCheckoutOpen(true);
      checkout.open();
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.code === 'HOLD_EXPIRED') {
          setActionError(errorMessage(error));
          void loadBooking({ silent: true });
        } else if (error.code === 'ALREADY_PROCESSED') {
          setNotice('This booking was already processed. Refreshing its latest status…');
          void loadBooking({ silent: true });
        } else {
          setActionError(errorMessage(error, 'Could not start payment.'));
        }
      } else {
        setActionError(errorMessage(error, 'Could not start payment.'));
      }
    } finally {
      setPaying(false);
    }
  }

  async function handleCancel() {
    if (!booking || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    setActionError(null);
    const hadPaidPayment = booking.payment.status === 'PAID';
    try {
      const result = await api<PlayerCancelResponse>(`/bookings/${booking.id}/cancel`, {
        method: 'POST',
        idempotencyKey: newIdempotencyKey(),
      });
      setBooking(result.data.booking);
      setCancelOutcome({
        refund: result.data.refund,
        hadPaidPayment,
        paidAmountMinor: booking.amountMinor,
      });
      setConfirmCancel(false);
    } catch (error) {
      setCancelError(errorMessage(error, 'Could not cancel this booking.'));
      if (
        error instanceof ApiError &&
        (error.code === 'BOOKING_STARTED' || error.code === 'BOOKING_NOT_CANCELLABLE')
      ) {
        void loadBooking({ silent: true });
      }
    } finally {
      setCancelling(false);
    }
  }

  if (loading) {
    return (
      <div className="container page">
        <Loading label="Loading booking…" />
      </div>
    );
  }

  if (loadError || !booking) {
    return (
      <div className="container page narrow">
        <div className="panel center-panel">
          <p className="eyebrow">Booking unavailable</p>
          <h1>We couldn&apos;t open this booking</h1>
          <Alert variant="error">{loadError ?? 'Booking not found.'}</Alert>
          <Link to="/bookings" className="btn btn-primary">
            Back to my bookings
          </Link>
        </div>
      </div>
    );
  }

  const timezone = booking.turf.timezone;
  const isHeld = booking.status === 'HELD';
  const canPay =
    isHeld &&
    !countdown.expired &&
    (booking.payment.status === 'CREATED' || booking.payment.status === 'PENDING');
  const canCancel = booking.status === 'HELD' || booking.status === 'CONFIRMED';
  const busyPayment = paying || verifying || checkoutOpen;

  let cancelOutcomeText = '';
  if (cancelOutcome) {
    if (cancelOutcome.refund) {
      cancelOutcomeText = `Booking cancelled. A full refund of ${formatMoney(cancelOutcome.refund.amountMinor)} was created and is currently ${titleCase(cancelOutcome.refund.status)}. Refund updates appear here as the gateway processes them.`;
    } else if (cancelOutcome.hadPaidPayment) {
      cancelOutcomeText = `Booking cancelled. This cancellation was inside the turf's cutoff window, so no refund is due for the ${formatMoney(cancelOutcome.paidAmountMinor)} payment.`;
    } else {
      cancelOutcomeText = 'Booking cancelled and the slot released. No payment had been taken, so no refund is needed.';
    }
  }

  return (
    <div className="container page">
      <Link to="/bookings" className="back-link">
        ← My bookings
      </Link>

      {justBooked && isHeld && (
        <Alert variant="info">
          <strong>Slot held!</strong> Complete payment before the countdown ends to confirm your
          booking.
        </Alert>
      )}
      {cancelOutcome && (
        <Alert variant={cancelOutcome.refund ? 'success' : 'info'}>{cancelOutcomeText}</Alert>
      )}

      <div className="page-heading booking-detail-heading">
        <div>
          <p className="eyebrow">Booking details</p>
          <h1>{booking.turf.name}</h1>
          <p className="muted">
            {booking.turf.city} · {formatDateTime(booking.startAt, timezone)} –{' '}
            {formatShortTime(booking.endAt, timezone)} ({timezone})
          </p>
        </div>
        <div className="heading-badges">
          <StatusBadge status={booking.status} />
          <StatusBadge status={booking.payment.status} />
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => void loadBooking({ silent: true })}
          >
            Refresh status
          </button>
        </div>
      </div>

      <div className="detail-layout booking-layout">
        <section className="panel">
          <h2>Reservation summary</h2>
          <dl className="detail-list">
            <div>
              <dt>Turf</dt>
              <dd>
                <Link to={`/turfs/${booking.turfId}`}>{booking.turf.name}</Link>
                <span className="muted"> · {booking.turf.city}</span>
              </dd>
            </div>
            <div>
              <dt>Start</dt>
              <dd>
                {formatDateTime(booking.startAt, timezone)}
                <span className="muted small"> ({timezone})</span>
              </dd>
            </div>
            <div>
              <dt>End</dt>
              <dd>{formatDateTime(booking.endAt, timezone)}</dd>
            </div>
            <div>
              <dt>Amount</dt>
              <dd>
                <strong>{formatMoney(booking.amountMinor)}</strong>
              </dd>
            </div>
            {booking.priceBreakdown.length > 0 && (
              <div>
                <dt>Price breakdown</dt>
                <dd>
                  <ul className="plain-list">
                    {booking.priceBreakdown.map((item, index) => (
                      <li key={index} className="spread-row">
                        <span>{item.peak ? 'Peak slot' : 'Standard slot'}</span>
                        <span>{formatMoney(item.priceMinor)}</span>
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
            <div>
              <dt>Payment</dt>
              <dd>
                <StatusBadge status={booking.payment.status} />
                {booking.payment.paidAt && (
                  <span className="muted small">
                    {' '}
                    · paid {formatDateTime(booking.payment.paidAt, timezone)}
                  </span>
                )}
              </dd>
            </div>
            {booking.holdExpiresAt && isHeld && (
              <div>
                <dt>Hold expires</dt>
                <dd>{formatDateTime(booking.holdExpiresAt, timezone)}</dd>
              </div>
            )}
            <div>
              <dt>Booking reference</dt>
              <dd className="mono small">{booking.id}</dd>
            </div>
            <div>
              <dt>Booked on</dt>
              <dd>{formatDateTime(booking.createdAt, timezone)}</dd>
            </div>
            {booking.cancelledAt && (
              <div>
                <dt>Cancelled</dt>
                <dd>
                  {formatDateTime(booking.cancelledAt, timezone)}
                  {booking.cancellationReason && (
                    <span className="muted small">
                      {' '}
                      · {titleCase(booking.cancellationReason)}
                    </span>
                  )}
                </dd>
              </div>
            )}
          </dl>

          {booking.refunds.length > 0 && (
            <div className="refund-section">
              <h3>Refunds</h3>
              <ul className="refund-list">
                {booking.refunds.map((refund) => (
                  <li key={refund.id}>
                    <div>
                      <strong>{formatMoney(refund.amountMinor)}</strong>
                      <span className="muted small"> · {titleCase(refund.reason)}</span>
                    </div>
                    <div className="refund-meta">
                      <StatusBadge status={refund.status} />
                      <span className="muted small">
                        Created {formatDateTime(refund.createdAt, timezone)}
                        {refund.processedAt
                          ? ` · processed ${formatDateTime(refund.processedAt, timezone)}`
                          : ''}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
              <p className="muted small">
                Refunds are executed by a background worker. A failed automatic refund opens an
                admin reconciliation issue and can be retried.
              </p>
            </div>
          )}
        </section>

        <aside className="panel payment-panel">
          <h2>Payment</h2>

          {paymentMessage && (
            <Alert variant={paymentMessage.variant}>{paymentMessage.text}</Alert>
          )}
          {notice && (
            <Alert variant="info" onDismiss={() => setNotice(null)}>
              {notice}
            </Alert>
          )}
          {actionError && (
            <Alert variant="error" onDismiss={() => setActionError(null)}>
              {actionError}
            </Alert>
          )}

          {isHeld && (
            <>
              <div className={`hold-banner${countdown.expired ? ' expired' : ''}`}>
                <span className="hold-label">
                  {countdown.expired ? 'Hold expired' : 'Hold expires in'}
                </span>
                <strong className="hold-clock" role="timer">
                  {countdown.expired ? '0:00' : formatCountdown(countdown.msRemaining)}
                </strong>
                {booking.holdExpiresAt && (
                  <span className="muted small">
                    Expires {formatDateTime(booking.holdExpiresAt, timezone)} ({timezone})
                  </span>
                )}
              </div>

              {countdown.expired ? (
                <p className="muted">
                  This hold has expired, so it can no longer be paid. The slot will be released;
                  refresh the status to see the final state, or pick another slot from the turf
                  page.
                </p>
              ) : demoOrder ? (
                <div className="demo-payment-box" role="group" aria-label="Simulated demo payment">
                  <p className="eyebrow">Demo mode · Simulated payment</p>
                  <p>
                    <strong>No real money will be charged.</strong> No card, UPI, or bank details
                    are needed. This public demo uses a simulated gateway: continue below to mark
                    the booking as paid and confirm it.
                  </p>
                  <p className="muted small">
                    Amount {formatMoney(booking.amountMinor)} · Order reference{' '}
                    <span className="mono">{demoOrder.razorpayOrderId}</span>
                  </p>
                  <div className="demo-payment-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-block btn-large"
                      onClick={() => void handleDemoConfirm()}
                      disabled={busyPayment}
                    >
                      {verifying ? 'Simulating payment…' : 'Simulate successful payment'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-block"
                      onClick={() => {
                        setDemoOrder(null);
                        setNotice(
                          'Demo payment cancelled. Your hold is still active until the countdown ends.',
                        );
                      }}
                      disabled={busyPayment}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-block btn-large"
                    onClick={handlePay}
                    disabled={!canPay || busyPayment}
                  >
                    {paying
                      ? 'Starting payment…'
                      : verifying
                        ? 'Verifying payment…'
                        : checkoutOpen
                          ? 'Complete checkout in the Razorpay window…'
                          : `Pay ${formatMoney(booking.amountMinor)} securely`}
                  </button>
                  <p className="muted small">
                    The next step opens Razorpay Checkout (test mode) or a clearly labelled
                    simulated demo payment panel. Card/UPI details are never entered on TurfBook,
                    and your booking is confirmed only after the server verifies the payment.
                  </p>
                </>
              )}
              {booking.holdExpiresAt && isHeld && (
                <p className="muted small">
                  Hold reference: <span className="mono">{booking.id.slice(0, 8)}</span>
                </p>
              )}
            </>
          )}

          {booking.status === 'CONFIRMED' && (
            <div className="pay-state pay-state-success">
              <div className="pay-state-icon" aria-hidden="true">
                ✓
              </div>
              <h3>Booking confirmed</h3>
              <p>
                {formatMoney(booking.amountMinor)} paid
                {booking.payment.paidAt
                  ? ` on ${formatDateTime(booking.payment.paidAt, timezone)}`
                  : ''}
                .
              </p>
              <p className="muted small">
                Your slot is locked in. Show your booking reference at the turf.
              </p>
              <p className="muted small">
                Payments are Razorpay test-mode or clearly labelled simulated demo payments;
                no real money moves.
              </p>
            </div>
          )}

          {booking.status === 'CANCELLED' && (
            <div className="pay-state">
              <h3>Booking cancelled</h3>
              <p className="muted">
                This booking is cancelled
                {booking.cancellationReason
                  ? ` (${titleCase(booking.cancellationReason)})`
                  : ''}
                . The slot has been released.
              </p>
            </div>
          )}

          {booking.status === 'EXPIRED' && (
            <div className="pay-state">
              <h3>Hold expired</h3>
              <p className="muted">
                The unpaid hold expired and the slot was released. No payment is due.
              </p>
            </div>
          )}

          {canCancel && (
            <div className="cancel-section">
              {!confirmCancel ? (
                <>
                  <button
                    ref={cancelButtonRef}
                    type="button"
                    className="btn btn-danger-outline btn-block"
                    onClick={() => {
                      setConfirmCancel(true);
                      setCancelError(null);
                    }}
                  >
                    Cancel booking
                  </button>
                  <p className="muted small">
                    Cancel at least the turf&apos;s cutoff before the start time for a full
                    refund. Inside the cutoff, paid bookings are not refunded.
                  </p>
                </>
              ) : (
                <div
                  className="confirm-box"
                  role="group"
                  aria-labelledby="cancel-confirm-title"
                >
                  <h3
                    id="cancel-confirm-title"
                    ref={confirmHeadingRef}
                    tabIndex={-1}
                    className="confirm-title"
                  >
                    Cancel this booking?
                  </h3>
                  <p className="muted small">
                    {booking.payment.status === 'PAID'
                      ? 'If you are at least the turf’s cancellation cutoff before the start time you will get a full refund; inside the cutoff no refund is due.'
                      : 'This unpaid hold will be released immediately. No payment will be taken for it.'}
                  </p>
                  {cancelError && <Alert variant="error">{cancelError}</Alert>}
                  <div className="button-row">
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={handleCancel}
                      disabled={cancelling}
                    >
                      {cancelling ? 'Cancelling…' : 'Confirm cancellation'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setConfirmCancel(false);
                        setCancelError(null);
                      }}
                      disabled={cancelling}
                    >
                      Keep booking
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
