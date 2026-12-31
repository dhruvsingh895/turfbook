import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Dialog } from '../components/Dialog';
import { Alert, EmptyState, Loading, Pagination, StatusBadge } from '../components/ui';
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
import type { PaginationDto, WaitlistEntryDto } from '../types';

const PAGE_SIZE = 10;

function WaitlistEntryCard({
  entry,
  busy,
  onWithdraw,
  onRefresh,
}: {
  entry: WaitlistEntryDto;
  busy: boolean;
  onWithdraw: (entry: WaitlistEntryDto) => void;
  onRefresh: () => void;
}) {
  const timezone = entry.turf.timezone;
  const activeOffer = entry.status === 'OFFERED' && entry.offer !== null ? entry.offer : null;
  const countdown = useCountdown(activeOffer?.holdExpiresAt ?? null);
  const offerExpired = activeOffer !== null && countdown.expired;
  // Mirrors the API's read-side projection: once the offer hold crosses its
  // expiry, stop showing the pay link even before the sweeper runs.
  const effectiveStatus = offerExpired ? 'EXPIRED' : entry.status;
  const expiredRefreshKey = useRef<string | null>(null);

  useEffect(() => {
    if (!offerExpired || !activeOffer) return;
    const key = `${entry.id}:${activeOffer.holdExpiresAt}`;
    if (expiredRefreshKey.current === key) return;
    const timer = window.setTimeout(() => {
      expiredRefreshKey.current = key;
      onRefresh();
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [activeOffer, entry.id, offerExpired, onRefresh]);

  let summary = '';
  if (effectiveStatus === 'WAITING') {
    summary =
      entry.position !== null
        ? `Position #${entry.position} in the queue for this slot. We'll email you if it opens up.`
        : "Waiting for this slot. We'll email you if it opens up.";
  } else if (effectiveStatus === 'OFFERED' && activeOffer) {
    summary = 'A slot opened up — complete payment before the hold expires to claim it.';
  } else if (effectiveStatus === 'EXPIRED') {
    summary = 'This waitlist offer expired before payment was completed.';
  } else if (effectiveStatus === 'FULFILLED') {
    summary = 'Offer accepted — this waitlist entry was fulfilled by a confirmed booking.';
  } else if (effectiveStatus === 'DECLINED') {
    summary = 'You declined this offer. The slot was passed to the next player in line.';
  } else if (effectiveStatus === 'CANCELLED') {
    summary = 'This waitlist entry was withdrawn or cancelled.';
  }

  return (
    <article
      className={`booking-card waitlist-card panel${activeOffer && !offerExpired ? ' waitlist-card-offer' : ''}`}
      data-waitlist-id={entry.id}
      data-waitlist-status={effectiveStatus}
    >
      <div className="booking-card-main">
        <div className="booking-card-heading">
          <div>
            <p className="eyebrow">{entry.turf.city}</p>
            <h3>{entry.turf.name}</h3>
          </div>
          <StatusBadge status={effectiveStatus} />
        </div>

        <p className="booking-when">
          <strong>{formatDateTime(entry.startAt, timezone)}</strong>
          <span className="muted">
            {' '}
            – {formatShortTime(entry.endAt, timezone)} · {timezone}
          </span>
        </p>

        <p className="waitlist-summary">{summary}</p>

        {effectiveStatus === 'WAITING' && (
          <div className="booking-meta-row">
            <span>
              <span className="muted">Position </span>
              <strong>{entry.position !== null ? `#${entry.position}` : 'In queue'}</strong>
            </span>
            <span className="muted small">
              Joined {formatDateTime(entry.createdAt, timezone)}
            </span>
          </div>
        )}

        {activeOffer && !offerExpired && (
          <div className="waitlist-offer-box">
            <div className="waitlist-offer-clock">
              <span className="hold-label">Offer hold expires in</span>
              <strong className="hold-clock" role="timer">
                {formatCountdown(countdown.msRemaining)}
              </strong>
            </div>
            <div className="waitlist-offer-meta">
              <span>
                <span className="muted">Amount </span>
                <strong>{formatMoney(activeOffer.amountMinor, activeOffer.currency)}</strong>
              </span>
              <span className="muted small">
                Hold expires {formatDateTime(activeOffer.holdExpiresAt, timezone)} ({timezone})
              </span>
              <span className="muted small">
                Offer reference: <span className="mono">{activeOffer.bookingId.slice(0, 8)}</span>
              </span>
            </div>
          </div>
        )}

        {offerExpired && activeOffer && (
          <Alert variant="warning">
            The offer hold for this slot ended
            {entry.offer ? ` at ${formatDateTime(activeOffer.holdExpiresAt, timezone)}` : ''}. The slot
            will be offered to the next person in line.
          </Alert>
        )}

        <p className="muted small">
          <Link to={`/turfs/${entry.turfId}`}>Open turf page</Link>
          {' · '}
          {entry.status === 'WAITING'
            ? 'Joining the waitlist does not reserve the slot.'
            : 'Queue order is first come, first served for this exact slot.'}
        </p>
      </div>

      <div className="booking-card-action waitlist-card-action">
        {effectiveStatus === 'OFFERED' && activeOffer && !offerExpired && (
          <>
            <Link
              to={`/bookings/${activeOffer.bookingId}`}
              className="btn btn-primary"
              data-testid="waitlist-pay-offer"
            >
              Pay &amp; confirm
            </Link>
            <button
              type="button"
              className="btn btn-danger-outline"
              onClick={() => onWithdraw(entry)}
              disabled={busy}
              data-testid="waitlist-decline"
            >
              {busy ? 'Declining…' : 'Decline offer'}
            </button>
          </>
        )}

        {effectiveStatus === 'WAITING' && (
          <button
            type="button"
            className="btn btn-danger-outline"
            onClick={() => onWithdraw(entry)}
            disabled={busy}
            data-testid="waitlist-withdraw"
          >
            {busy ? 'Withdrawing…' : 'Withdraw'}
          </button>
        )}

        {offerExpired && (
          <button type="button" className="btn btn-secondary" onClick={onRefresh}>
            Refresh status
          </button>
        )}

        {effectiveStatus === 'FULFILLED' && (
          <Link to="/bookings" className="btn btn-secondary">
            View my bookings
          </Link>
        )}
      </div>
    </article>
  );
}

export function WaitlistPage() {
  useDocumentTitle('My waitlist');
  const [page, setPage] = useState(1);
  const [entries, setEntries] = useState<WaitlistEntryDto[]>([]);
  const [pagination, setPagination] = useState<PaginationDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmEntry, setConfirmEntry] = useState<WaitlistEntryDto | null>(null);

  const loadEntries = useCallback(
    async (options: { silent?: boolean } = {}) => {
      if (!options.silent) setLoading(true);
      setError(null);
      try {
        const result = await api<WaitlistEntryDto[]>(
          `/waitlist/me${buildQuery({ page, limit: PAGE_SIZE })}`,
        );
        setEntries(result.data);
        setPagination(result.pagination ?? null);
      } catch (err) {
        if (!options.silent) {
          setError(errorMessage(err, 'Could not load your waitlist entries.'));
          setEntries([]);
          setPagination(null);
        }
      } finally {
        if (!options.silent) setLoading(false);
      }
    },
    [page],
  );

  useEffect(() => {
    void loadEntries();
  }, [loadEntries]);

  const refreshSilently = useCallback(() => {
    void loadEntries({ silent: true });
  }, [loadEntries]);

  async function performWithdraw(entry: WaitlistEntryDto) {
    if (busyId) return;
    setBusyId(entry.id);
    setActionError(null);
    setNotice(null);
    try {
      const result = await api<WaitlistEntryDto>(`/waitlist/${entry.id}`, { method: 'DELETE' });
      const updated = result.data;
      if (updated.status === 'DECLINED') {
        setNotice(
          'Offer declined. The hold was released and the slot is being offered to the next person in line.',
        );
      } else if (updated.status === 'FULFILLED') {
        setNotice(
          'This offer was already confirmed by a completed payment, so the entry is now fulfilled.',
        );
      } else if (updated.status === 'CANCELLED') {
        setNotice('Withdrawn from the waitlist.');
      } else {
        setNotice(`Waitlist entry updated (${titleCase(updated.status)}).`);
      }
      await loadEntries({ silent: true });
    } catch (err) {
      setActionError(errorMessage(err, 'Could not update this waitlist entry.'));
      await loadEntries({ silent: true });
    } finally {
      setBusyId(null);
      setConfirmEntry(null);
    }
  }

  const confirmIsOffer = confirmEntry?.status === 'OFFERED';
  const confirmBusy = confirmEntry !== null && busyId === confirmEntry.id;

  return (
    <div className="container page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Waitlist</p>
          <h1>My waitlist</h1>
          <p className="muted">
            Queue for a full slot and get a 15-minute hold if it frees up. Offers are sent in
            arrival order and we also email you when it is your turn.
          </p>
        </div>
        <Link to="/" className="btn btn-secondary">
          Find a turf
        </Link>
      </div>

      <div className="toolbar panel">
        <p className="muted small waitlist-toolbar-note">
          Positions update as players leave the queue. An offer hold left unpaid expires and passes
          to the next waiting player.
        </p>
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => void loadEntries()}
          disabled={loading}
        >
          Refresh
        </button>
      </div>

      <h2 className="sr-only">Waitlist entries</h2>

      {notice && (
        <Alert variant="success" onDismiss={() => setNotice(null)}>
          {notice}
        </Alert>
      )}
      {actionError && (
        <Alert variant="error" onDismiss={() => setActionError(null)}>
          {actionError}
        </Alert>
      )}
      {error && <Alert variant="error">{error}</Alert>}
      {loading && <Loading label="Loading your waitlist…" />}

      {!loading && !error && entries.length === 0 && (
        <EmptyState
          title="You're not on any waitlists"
          action={
            <Link to="/" className="btn btn-primary">
              Browse turfs
            </Link>
          }
        >
          When a slot you want is held or booked, open the turf page and choose Join waitlist. If it
          opens up, the first person in line gets a limited-time offer to pay.
        </EmptyState>
      )}

      {!loading && !error && entries.length > 0 && (
        <>
          <div className="booking-list">
            {entries.map((entry) => (
              <WaitlistEntryCard
                key={entry.id}
                entry={entry}
                busy={busyId === entry.id}
                onWithdraw={(target) => {
                  if (!busyId) setConfirmEntry(target);
                }}
                onRefresh={refreshSilently}
              />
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

      {confirmEntry && (
        <Dialog
          title={confirmIsOffer ? 'Decline this offer?' : 'Withdraw from waitlist?'}
          description={
            confirmIsOffer
              ? `The 15-minute hold for ${confirmEntry.turf.name} on ${formatDateTime(
                  confirmEntry.startAt,
                  confirmEntry.turf.timezone,
                )} is released and the slot is offered to the next person in line.`
              : `Withdraw from the waitlist for ${confirmEntry.turf.name} on ${formatDateTime(
                  confirmEntry.startAt,
                  confirmEntry.turf.timezone,
                )}? You will lose your place in the queue.`
          }
          busy={confirmBusy}
          onClose={() => {
            if (!confirmBusy) setConfirmEntry(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn btn-secondary"
                data-autofocus
                onClick={() => setConfirmEntry(null)}
                disabled={confirmBusy}
              >
                Keep waiting
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void performWithdraw(confirmEntry)}
                disabled={confirmBusy}
              >
                {confirmBusy
                  ? confirmIsOffer
                    ? 'Declining…'
                    : 'Withdrawing…'
                  : confirmIsOffer
                    ? 'Decline offer'
                    : 'Withdraw'}
              </button>
            </>
          }
        />
      )}
    </div>
  );
}
