import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../auth';
import { Alert, Loading, SectionHeader } from '../components/ui';
import { api, ApiError, buildQuery, errorMessage, newIdempotencyKey } from '../lib/api';
import {
  formatCalendarDate,
  formatMoney,
  titleCase,
  WEEKDAY_DISPLAY_ORDER,
  weekdayLabel,
} from '../lib/format';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import type {
  AvailabilityDto,
  AvailabilitySlotDto,
  CreateBookingResponse,
  TurfDto,
  WaitlistEntryDto,
} from '../types';

const SLOT_STATUS_LABEL: Record<AvailabilitySlotDto['status'], string> = {
  AVAILABLE: 'Available',
  HELD: 'On hold',
  BOOKED: 'Booked',
  BLOCKED: 'Blocked',
  PAST: 'Past',
};

interface WaitlistMessage {
  variant: 'success' | 'info' | 'warning' | 'error';
  text: string;
  linkTo?: string;
  linkLabel?: string;
}

export function TurfDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [turf, setTurf] = useState<TurfDto | null>(null);
  useDocumentTitle(turf ? turf.name : 'Turf details');
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();

  const [turfLoading, setTurfLoading] = useState(true);
  const [turfError, setTurfError] = useState<string | null>(null);

  const [availability, setAvailability] = useState<AvailabilityDto | null>(null);
  const [availLoading, setAvailLoading] = useState(true);
  const [availError, setAvailError] = useState<string | null>(null);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const availabilityRequest = useRef(0);

  const [actionError, setActionError] = useState<string | null>(null);
  const [holdingStartAt, setHoldingStartAt] = useState<string | null>(null);
  const idempotencyRef = useRef<{ startAt: string; key: string } | null>(null);

  const [waitlistMessage, setWaitlistMessage] = useState<WaitlistMessage | null>(null);
  const [joiningWaitlistStartAt, setJoiningWaitlistStartAt] = useState<string | null>(null);
  const waitlistIdempotencyRef = useRef<{ turfId: string; startAt: string; key: string } | null>(
    null,
  );

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setTurfLoading(true);
    setTurfError(null);
    api<TurfDto>(`/turfs/${id}`, { signal: controller.signal })
      .then((result) => setTurf(result.data))
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setTurf(null);
        setTurfError(errorMessage(error, 'Could not load this turf.'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setTurfLoading(false);
      });
    return () => controller.abort();
  }, [id]);

  const loadAvailability = useCallback(
    async (from?: string, to?: string) => {
      if (!id) return;
      const requestId = ++availabilityRequest.current;
      setAvailLoading(true);
      setAvailError(null);
      try {
        const result = await api<AvailabilityDto>(
          `/turfs/${id}/availability${buildQuery({ from, to })}`,
        );
        if (availabilityRequest.current !== requestId) return;
        setAvailability(result.data);
        setFromDate(result.data.from);
        setToDate(result.data.to);
      } catch (error) {
        if (availabilityRequest.current !== requestId) return;
        setAvailability(null);
        setAvailError(errorMessage(error, 'Could not load availability.'));
      } finally {
        if (availabilityRequest.current === requestId) setAvailLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    void loadAvailability();
  }, [loadAvailability]);

  function applyDateRange(event: FormEvent) {
    event.preventDefault();
    if (!fromDate || !toDate) {
      setAvailError('Choose both a start and end date.');
      return;
    }
    if (toDate < fromDate) {
      setAvailError('The end date must be on or after the start date.');
      return;
    }
    const days = Math.round(
      (Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000,
    );
    if (days > 13) {
      setAvailError('Choose a range of 14 days or fewer.');
      return;
    }
    void loadAvailability(fromDate, toDate);
  }

  function resetDateRange() {
    void loadAvailability();
  }

  async function handleBook(slot: AvailabilitySlotDto) {
    if (!turf || holdingStartAt) return;
    setActionError(null);

    if (!user) {
      const next = encodeURIComponent(`/turfs/${turf.id}`);
      navigate(`/login?next=${next}`);
      return;
    }

    let entry = idempotencyRef.current;
    if (!entry || entry.startAt !== slot.startAt) {
      entry = { startAt: slot.startAt, key: newIdempotencyKey() };
      idempotencyRef.current = entry;
    }

    setHoldingStartAt(slot.startAt);
    try {
      const result = await api<CreateBookingResponse>('/bookings', {
        method: 'POST',
        idempotencyKey: entry.key,
        body: { turfId: turf.id, startAt: slot.startAt },
      });
      idempotencyRef.current = null;
      navigate(`/bookings/${result.data.booking.id}`, { state: { justBooked: true } });
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) {
          navigate(`/login?next=${encodeURIComponent(location.pathname)}`);
          return;
        }
        if (error.status !== 0) idempotencyRef.current = null;
        setActionError(errorMessage(error, 'Could not hold this slot.'));
        if (error.code === 'SLOT_UNAVAILABLE') {
          void loadAvailability(availability?.from, availability?.to);
        }
      } else {
        setActionError(errorMessage(error, 'Could not hold this slot.'));
      }
    } finally {
      setHoldingStartAt(null);
    }
  }

  async function handleJoinWaitlist(slot: AvailabilitySlotDto) {
    if (!turf || joiningWaitlistStartAt) return;
    setActionError(null);
    setWaitlistMessage(null);

    if (!user) {
      navigate(`/login?next=${encodeURIComponent(location.pathname)}`);
      return;
    }

    let entry = waitlistIdempotencyRef.current;
    if (!entry || entry.turfId !== turf.id || entry.startAt !== slot.startAt) {
      entry = { turfId: turf.id, startAt: slot.startAt, key: newIdempotencyKey() };
      waitlistIdempotencyRef.current = entry;
    }

    setJoiningWaitlistStartAt(slot.startAt);
    const refreshRange = () => {
      void loadAvailability(availability?.from, availability?.to);
    };
    try {
      const result = await api<WaitlistEntryDto>('/waitlist', {
        method: 'POST',
        idempotencyKey: entry.key,
        body: { turfId: turf.id, startAt: slot.startAt },
      });
      waitlistIdempotencyRef.current = null;
      const position = result.data.position;
      setWaitlistMessage({
        variant: 'success',
        text: `You're on the waitlist for ${slot.localStart}–${slot.localEnd}${
          position !== null ? ` at position #${position}` : ''
        }. We'll email you if the slot opens up.`,
        linkTo: '/waitlist',
        linkLabel: 'View my waitlist',
      });
      refreshRange();
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) {
          navigate(`/login?next=${encodeURIComponent(location.pathname)}`);
          return;
        }
        if (error.status !== 0) waitlistIdempotencyRef.current = null;
        if (error.code === 'SLOT_AVAILABLE') {
          setWaitlistMessage({
            variant: 'info',
            text: 'That slot just became available — book it directly before someone else takes it.',
          });
          refreshRange();
        } else if (error.code === 'ALREADY_WAITLISTED') {
          setWaitlistMessage({
            variant: 'info',
            text: "You're already on the waitlist for this slot.",
            linkTo: '/waitlist',
            linkLabel: 'View my waitlist',
          });
        } else if (error.code === 'ALREADY_HAS_SLOT') {
          setWaitlistMessage({
            variant: 'info',
            text: 'You already hold or have booked this slot.',
            linkTo: '/bookings',
            linkLabel: 'View my bookings',
          });
        } else if (error.code === 'WAITLIST_NOT_ALLOWED') {
          setWaitlistMessage({
            variant: 'warning',
            text: "Waitlist isn't available for this slot. Availability has been refreshed.",
          });
          refreshRange();
        } else {
          setWaitlistMessage({
            variant: 'error',
            text: errorMessage(error, 'Could not join the waitlist.'),
          });
        }
      } else {
        setWaitlistMessage({
          variant: 'error',
          text: errorMessage(error, 'Could not join the waitlist.'),
        });
      }
    } finally {
      setJoiningWaitlistStartAt(null);
    }
  }

  if (turfLoading) {
    return (
      <div className="container page">
        <Loading label="Loading turf…" />
      </div>
    );
  }

  if (turfError || !turf) {
    return (
      <div className="container page narrow">
        <div className="panel center-panel">
          <p className="eyebrow">Turf unavailable</p>
          <h1>We couldn&apos;t open this turf</h1>
          <Alert variant="error">{turfError ?? 'Turf not found.'}</Alert>
          <Link to="/" className="btn btn-primary">
            Browse other turfs
          </Link>
        </div>
      </div>
    );
  }

  const hoursByDay = new Map<number, Array<{ opensAt: string; closesAt: string }>>();
  for (const window of turf.openingHours) {
    const list = hoursByDay.get(window.weekday) ?? [];
    list.push({ opensAt: window.opensAt, closesAt: window.closesAt });
    hoursByDay.set(window.weekday, list);
  }

  return (
    <div className="container page">
      <Link to="/" className="back-link">
        ← All turfs
      </Link>

      <header className="turf-hero panel">
        <div className="turf-hero-main">
          <p className="eyebrow">
            {turf.city} · {turf.timezone}
          </p>
          <h1>{turf.name}</h1>
          <p className="turf-address">{turf.address}</p>
          {turf.description && <p className="turf-description">{turf.description}</p>}
          <div className="chip-row">
            {turf.sports.map((sport) => (
              <span key={sport} className="chip chip-strong">
                {titleCase(sport)}
              </span>
            ))}
          </div>
        </div>
        <dl className="stat-strip">
          <div>
            <dt>Base price</dt>
            <dd>{formatMoney(turf.basePriceMinor)}</dd>
            <small>per {turf.slotMinutes}-min slot</small>
          </div>
          <div>
            <dt>Free cancellation</dt>
            <dd>
              {turf.cancellationCutoffHours === 0
                ? 'Anytime'
                : `${turf.cancellationCutoffHours} hours`}
            </dd>
            <small>before the slot starts</small>
          </div>
          <div>
            <dt>Peak pricing</dt>
            <dd>{turf.peakPrices.length > 0 ? 'Applies' : 'None'}</dd>
            <small>{turf.peakPrices.length} rule{turf.peakPrices.length === 1 ? '' : 's'}</small>
          </div>
        </dl>
      </header>

      <div className="detail-layout">
        <section className="panel availability-panel" aria-labelledby="availability-title">
          <SectionHeader
            title="Pick a slot"
            titleId="availability-title"
            description={
              availability
                ? `Showing ${formatCalendarDate(availability.from)} – ${formatCalendarDate(availability.to)} in ${availability.timezone}`
                : 'Live availability from the turf schedule'
            }
          />

          <form className="date-range-form" onSubmit={applyDateRange}>
            <div className="field">
              <label htmlFor="availability-from">From</label>
              <input
                id="availability-from"
                type="date"
                value={fromDate}
                onChange={(event) => setFromDate(event.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="availability-to">To</label>
              <input
                id="availability-to"
                type="date"
                value={toDate}
                onChange={(event) => setToDate(event.target.value)}
                required
              />
            </div>
            <div className="date-range-actions">
              <button type="submit" className="btn btn-primary" disabled={availLoading}>
                Show slots
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={resetDateRange}
                disabled={availLoading}
              >
                Next 7 days
              </button>
            </div>
          </form>

          {actionError && (
            <Alert variant="error" onDismiss={() => setActionError(null)}>
              {actionError}
            </Alert>
          )}
          {waitlistMessage && (
            <Alert
              variant={waitlistMessage.variant}
              onDismiss={() => setWaitlistMessage(null)}
            >
              {waitlistMessage.text}
              {waitlistMessage.linkTo && waitlistMessage.linkLabel && (
                <>
                  {' '}
                  <Link to={waitlistMessage.linkTo}>{waitlistMessage.linkLabel}</Link>
                </>
              )}
            </Alert>
          )}
          {availError && <Alert variant="error">{availError}</Alert>}
          {availLoading && <Loading label="Checking availability…" />}

          {!availLoading && !availError && availability && (
            <div className="availability-days">
              {availability.days.map((day) => (
                <div key={day.date} className="availability-day">
                  <div className="day-heading">
                    <h3>{formatCalendarDate(day.date, 'long')}</h3>
                    <span className="muted small">{day.date}</span>
                  </div>
                  {day.slots.length === 0 ? (
                    <p className="muted small day-empty">Closed — no bookable slots this day.</p>
                  ) : (
                    <div className="slot-grid">
                      {day.slots.map((slot) => {
                        const status = SLOT_STATUS_LABEL[slot.status];
                        if (slot.status === 'AVAILABLE') {
                          const isHolding = holdingStartAt === slot.startAt;
                          return (
                            <button
                              key={slot.startAt}
                              type="button"
                              className={`slot slot-available${slot.isPeak ? ' slot-peak' : ''}`}
                              onClick={() => handleBook(slot)}
                              disabled={holdingStartAt !== null}
                              aria-label={
                                isHolding
                                  ? `Holding ${slot.localStart} to ${slot.localEnd}`
                                  : `Book ${slot.localStart} to ${slot.localEnd} for ${formatMoney(slot.priceMinor)}${slot.isPeak ? ', peak price' : ''}`
                              }
                            >
                              <span className="slot-time">
                                {slot.localStart}–{slot.localEnd}
                              </span>
                              <span className="slot-price">{formatMoney(slot.priceMinor)}</span>
                              <span className="slot-status">
                                {isHolding ? 'Holding…' : slot.isPeak ? 'Peak · Available' : 'Available'}
                              </span>
                            </button>
                          );
                        }
                        if (slot.canJoinWaitlist) {
                          const isJoining = joiningWaitlistStartAt === slot.startAt;
                          return (
                            <button
                              key={slot.startAt}
                              type="button"
                              className={`slot slot-${slot.status.toLowerCase()}${slot.isPeak ? ' slot-peak' : ''} slot-waitlist`}
                              onClick={() => void handleJoinWaitlist(slot)}
                              disabled={joiningWaitlistStartAt !== null}
                              aria-label={
                                isJoining
                                  ? `Joining waitlist for ${slot.localStart} to ${slot.localEnd}`
                                  : `Join waitlist for ${slot.localStart} to ${slot.localEnd} (${status.toLowerCase()})`
                              }
                              data-testid="join-waitlist"
                            >
                              <span className="slot-time">
                                {slot.localStart}–{slot.localEnd}
                              </span>
                              <span className="slot-price">{formatMoney(slot.priceMinor)}</span>
                              <span className="slot-status">{status}</span>
                              <span className="slot-waitlist-cta">
                                {isJoining ? 'Joining…' : 'Join waitlist'}
                              </span>
                            </button>
                          );
                        }
                        return (
                          <div
                            key={slot.startAt}
                            className={`slot slot-${slot.status.toLowerCase()}${slot.isPeak ? ' slot-peak' : ''}`}
                          >
                            <span className="slot-time">
                              {slot.localStart}–{slot.localEnd}
                            </span>
                            <span className="slot-price">{formatMoney(slot.priceMinor)}</span>
                            <span className="slot-status">{status}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          <p className="muted small slot-note">
            Holds last 10 minutes. Payment confirms the slot; if the hold expires, the slot is
            released automatically. Peak-priced slots are priced per slot and locked in when you
            hold them. On a held or booked slot, join the waitlist: if it frees up, the first
            person in line gets a 15-minute hold and an email.
          </p>
        </section>

        <aside className="panel turf-side">
          <h2>Opening hours</h2>
          <p className="muted small">Local time ({turf.timezone})</p>
          <ul className="hours-list">
            {WEEKDAY_DISPLAY_ORDER.map((weekday) => {
              const windows = hoursByDay.get(weekday) ?? [];
              return (
                <li key={weekday}>
                  <span>{weekdayLabel(weekday, 'long')}</span>
                  <span className="hours-windows">
                    {windows.length === 0
                      ? 'Closed'
                      : windows.map((window) => `${window.opensAt}–${window.closesAt}`).join(', ')}
                  </span>
                </li>
              );
            })}
          </ul>
          <div className="side-note">
            <strong>Cancellation policy</strong>
            <p className="muted small">
              Cancel at least {turf.cancellationCutoffHours} hour
              {turf.cancellationCutoffHours === 1 ? '' : 's'} before the start time for a full
              refund. Owner cancellations are always fully refunded.
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
}
