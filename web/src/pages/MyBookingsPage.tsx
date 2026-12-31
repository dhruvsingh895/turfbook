import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Alert,
  EmptyState,
  Loading,
  Pagination,
  StatusBadge,
  TabList,
  TabPanel,
} from '../components/ui';
import { api, buildQuery, errorMessage } from '../lib/api';
import {
  formatCountdown,
  formatDateTime,
  formatMoney,
  formatShortTime,
  titleCase,
} from '../lib/format';
import { useCountdown } from '../lib/useCountdown';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import type { BookingDto, PaginationDto } from '../types';

type Scope = 'upcoming' | 'past' | 'all';
const PAGE_SIZE = 10;

const SCOPES: Array<{ key: Scope; label: string }> = [
  { key: 'upcoming', label: 'Upcoming' },
  { key: 'past', label: 'Past & cancelled' },
  { key: 'all', label: 'All bookings' },
];

function BookingSummaryCard({ booking }: { booking: BookingDto }) {
  const isHeld = booking.status === 'HELD';
  const countdown = useCountdown(isHeld ? booking.holdExpiresAt : null);
  const timezone = booking.turf.timezone;
  const lastRefund = booking.refunds[booking.refunds.length - 1];

  return (
    <article className="booking-card panel">
      <div className="booking-card-main">
        <div className="booking-card-heading">
          <div>
            <p className="eyebrow">{booking.turf.city}</p>
            <h3>{booking.turf.name}</h3>
          </div>
          <StatusBadge status={booking.status} />
        </div>

        <p className="booking-when">
          <strong>{formatDateTime(booking.startAt, timezone)}</strong>
          <span className="muted">
            {' '}
            – {formatShortTime(booking.endAt, timezone)} · {timezone}
          </span>
        </p>

        <div className="booking-meta-row">
          <span>
            <span className="muted">Amount </span>
            <strong>{formatMoney(booking.amountMinor)}</strong>
          </span>
          <span>
            <span className="muted">Payment </span>
            <StatusBadge status={booking.payment.status} />
          </span>
          {lastRefund && (
            <span>
              <span className="muted">Refund </span>
              <StatusBadge status={lastRefund.status} />
              <span className="muted small"> {formatMoney(lastRefund.amountMinor)}</span>
            </span>
          )}
        </div>

        {isHeld && (
          <div
            className={`hold-note${countdown.expired ? ' hold-expired' : ''}`}
            role="timer"
          >
            {countdown.expired
              ? 'Hold expired — refresh the booking to see its final status.'
              : `Complete payment within ${formatCountdown(countdown.msRemaining)} to confirm this slot.`}
          </div>
        )}
        {booking.cancellationReason && (
          <p className="muted small">
            Cancellation: {titleCase(booking.cancellationReason)}
            {booking.cancelledAt
              ? ` · ${formatDateTime(booking.cancelledAt, timezone)}`
              : ''}
          </p>
        )}
      </div>
      <div className="booking-card-action">
        <Link
          to={`/bookings/${booking.id}`}
          className={`btn ${isHeld && !countdown.expired ? 'btn-primary' : 'btn-secondary'}`}
        >
          {isHeld && !countdown.expired ? 'Pay & confirm' : 'View booking'}
        </Link>
      </div>
    </article>
  );
}

export function MyBookingsPage() {
  useDocumentTitle('My bookings');
  const [scope, setScope] = useState<Scope>('upcoming');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [bookings, setBookings] = useState<BookingDto[]>([]);
  const [pagination, setPagination] = useState<PaginationDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadBookings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<BookingDto[]>(
        `/bookings${buildQuery({ scope, status, page, limit: PAGE_SIZE })}`,
      );
      setBookings(result.data);
      setPagination(result.pagination ?? null);
    } catch (err) {
      setError(errorMessage(err, 'Could not load your bookings.'));
      setBookings([]);
      setPagination(null);
    } finally {
      setLoading(false);
    }
  }, [scope, status, page]);

  useEffect(() => {
    void loadBookings();
  }, [loadBookings]);

  function chooseScope(next: Scope) {
    setScope(next);
    setPage(1);
  }

  return (
    <div className="container page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Your games</p>
          <h1>My bookings</h1>
          <p className="muted">
            Pay for holds before the countdown ends, review confirmed slots and track refunds.
          </p>
        </div>
        <Link to="/" className="btn btn-secondary">
          Find a turf
        </Link>
      </div>

      <div className="toolbar panel">
        <TabList<Scope>
          tabs={SCOPES}
          active={scope}
          onChange={chooseScope}
          idPrefix="bookings"
          ariaLabel="Booking scope"
        />
        <div className="toolbar-fields">
          <div className="field field-inline">
            <label htmlFor="bookings-status">Status</label>
            <select
              id="bookings-status"
              value={status}
              onChange={(event) => {
                setStatus(event.target.value);
                setPage(1);
              }}
            >
              <option value="">Any status</option>
              <option value="HELD">Held</option>
              <option value="CONFIRMED">Confirmed</option>
              <option value="CANCELLED">Cancelled</option>
              <option value="EXPIRED">Expired</option>
            </select>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => void loadBookings()}
            disabled={loading}
          >
            Refresh
          </button>
        </div>
      </div>

      <TabPanel idPrefix="bookings" tabKey={scope}>
        <h2 className="sr-only">Booking list</h2>
        {error && <Alert variant="error">{error}</Alert>}
        {loading && <Loading label="Loading your bookings…" />}

        {!loading && !error && bookings.length === 0 && (
          <EmptyState
            title="No bookings here yet"
            action={
              <Link to="/" className="btn btn-primary">
                Browse turfs
              </Link>
            }
          >
            {scope === 'upcoming'
              ? 'Find a turf and hold a slot to see it here.'
              : 'Try another tab or clear the status filter.'}
          </EmptyState>
        )}

        {!loading && !error && bookings.length > 0 && (
          <>
            <div className="booking-list">
              {bookings.map((booking) => (
                <BookingSummaryCard key={booking.id} booking={booking} />
              ))}
            </div>
            {pagination && (
              <Pagination
                page={pagination.page}
                totalPages={pagination.totalPages}
                total={pagination.total}
                onPage={setPage}
              />
            )}
          </>
        )}
      </TabPanel>
    </div>
  );
}
