import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { Dialog } from '../components/Dialog';
import {
  OpeningHoursEditor,
  PeakPricesEditor,
  peakDraftsToPayload,
  type OpeningWindowDraft,
  type PeakRuleDraft,
} from '../components/ScheduleEditors';
import {
  Alert,
  EmptyState,
  Loading,
  Pagination,
  StatusBadge,
  TabList,
  TabPanel,
  TableWrap,
} from '../components/ui';
import { api, ApiError, buildQuery, errorMessage, newIdempotencyKey } from '../lib/api';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import {
  formatCalendarDateOnly,
  formatDateTime,
  formatMoney,
  formatShortTime,
  paiseToRupeesInput,
  rupeesToPaise,
  SPORTS,
  titleCase,
  todayInZone,
} from '../lib/format';
import type {
  BookingDto,
  OwnerBlockDto,
  OwnerCancelResponse,
  OwnerStatsDto,
  PaginationDto,
  TurfDto,
  TurfStatus,
} from '../types';

type ManageTab = 'details' | 'stats' | 'schedule' | 'blocks' | 'bookings';

const TABS: Array<{ key: ManageTab; label: string }> = [
  { key: 'details', label: 'Details & status' },
  { key: 'stats', label: 'Earnings & occupancy' },
  { key: 'schedule', label: 'Hours & pricing' },
  { key: 'blocks', label: 'Blocked dates' },
  { key: 'bookings', label: 'Bookings' },
];

function sameSports(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((sport) => b.includes(sport));
}

function DetailsSection({
  turf,
  onUpdated,
}: {
  turf: TurfDto;
  onUpdated: (turf: TurfDto) => void;
}) {
  const [name, setName] = useState(turf.name);
  const [description, setDescription] = useState(turf.description ?? '');
  const [address, setAddress] = useState(turf.address);
  const [city, setCity] = useState(turf.city);
  const [sports, setSports] = useState<string[]>(turf.sports);
  const [basePrice, setBasePrice] = useState(paiseToRupeesInput(turf.basePriceMinor));
  const [cutoffHours, setCutoffHours] = useState(String(turf.cancellationCutoffHours));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function toggleSport(sport: string, checked: boolean) {
    setSports((previous) =>
      checked
        ? Array.from(new Set([...previous, sport]))
        : previous.filter((item) => item !== sport),
    );
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);

    if (sports.length === 0) {
      setError('Choose at least one sport.');
      return;
    }
    const basePriceMinor = rupeesToPaise(basePrice);
    if (basePriceMinor === null) {
      setError('Enter a valid base price in rupees (between ₹0.01 and ₹1,00,000).');
      return;
    }
    const cutoffNumber = Number(cutoffHours);
    if (!Number.isInteger(cutoffNumber) || cutoffNumber < 0 || cutoffNumber > 168) {
      setError('Cancellation cutoff must be a whole number of hours between 0 and 168.');
      return;
    }

    const patch: Record<string, unknown> = {};
    if (name.trim() !== turf.name) patch.name = name.trim();
    const descriptionValue = description.trim() === '' ? null : description.trim();
    if (descriptionValue !== turf.description) patch.description = descriptionValue;
    if (address.trim() !== turf.address) patch.address = address.trim();
    if (city.trim() !== turf.city) patch.city = city.trim();
    if (!sameSports(sports, turf.sports)) patch.sports = sports;
    if (basePriceMinor !== turf.basePriceMinor) patch.basePriceMinor = basePriceMinor;
    if (cutoffNumber !== turf.cancellationCutoffHours) {
      patch.cancellationCutoffHours = cutoffNumber;
    }

    if (Object.keys(patch).length === 0) {
      setNotice('No changes to save.');
      return;
    }

    setSaving(true);
    try {
      const result = await api<TurfDto>(`/owner/turfs/${turf.id}`, {
        method: 'PATCH',
        body: patch,
      });
      onUpdated(result.data);
      setNotice('Turf details saved.');
    } catch (err) {
      setError(errorMessage(err, 'Could not save turf details.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="panel form-section" onSubmit={handleSubmit}>
      <h2>Turf details</h2>
      <p className="muted">
        Keep the listing accurate. Timezone and slot length are fixed in this basic screen; the
        API also blocks slot-length or cutoff changes while future bookings or open waitlist
        entries exist.
      </p>
      <dl className="readonly-facts">
        <div>
          <dt>Status</dt>
          <dd>
            <StatusBadge status={turf.status} />
          </dd>
        </div>
        <div>
          <dt>Timezone</dt>
          <dd>{turf.timezone}</dd>
        </div>
        <div>
          <dt>Slot length</dt>
          <dd>{turf.slotMinutes} min</dd>
        </div>
        <div>
          <dt>Currency</dt>
          <dd>{turf.currency}</dd>
        </div>
      </dl>

      {error && <Alert variant="error">{error}</Alert>}
      {notice && (
        <Alert variant="success" onDismiss={() => setNotice(null)}>
          {notice}
        </Alert>
      )}

      <div className="form-grid-2">
        <div className="field">
          <label htmlFor="manage-name">Turf name</label>
          <input
            id="manage-name"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            minLength={2}
            maxLength={120}
          />
        </div>
        <div className="field">
          <label htmlFor="manage-city">City</label>
          <input
            id="manage-city"
            type="text"
            value={city}
            onChange={(event) => setCity(event.target.value)}
            required
            maxLength={100}
          />
        </div>
      </div>
      <div className="field">
        <label htmlFor="manage-address">Address</label>
        <input
          id="manage-address"
          type="text"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          required
          maxLength={300}
        />
      </div>
      <div className="field">
        <label htmlFor="manage-description">Description (optional)</label>
        <textarea
          id="manage-description"
          rows={3}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          maxLength={1000}
        />
      </div>
      <fieldset className="field fieldset">
        <legend>Sports</legend>
        <div className="checkbox-grid">
          {SPORTS.map((sport) => (
            <label key={sport} className="checkbox-pill">
              <input
                type="checkbox"
                checked={sports.includes(sport)}
                onChange={(event) => toggleSport(sport, event.target.checked)}
              />
              <span>{titleCase(sport)}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="form-grid-2">
        <div className="field">
          <label htmlFor="manage-base-price">Base price per slot (₹)</label>
          <input
            id="manage-base-price"
            type="number"
            value={basePrice}
            onChange={(event) => setBasePrice(event.target.value)}
            required
            min="1"
            max="100000"
            step="0.01"
            inputMode="decimal"
          />
          <small className="muted">Applies to new holds; existing bookings keep their price.</small>
        </div>
        <div className="field">
          <label htmlFor="manage-cutoff">Free cancellation (hours)</label>
          <input
            id="manage-cutoff"
            type="number"
            value={cutoffHours}
            onChange={(event) => setCutoffHours(event.target.value)}
            required
            min="0"
            max="168"
            step="1"
          />
          <small className="muted">0–168 hours before the slot starts.</small>
        </div>
      </div>
      <div className="button-row">
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </form>
  );
}

function ScheduleSection({
  turf,
  onUpdated,
}: {
  turf: TurfDto;
  onUpdated: (turf: TurfDto) => void;
}) {
  const [windows, setWindows] = useState<OpeningWindowDraft[]>(() =>
    turf.openingHours.map((window) => ({
      weekday: window.weekday,
      opensAt: window.opensAt,
      closesAt: window.closesAt,
    })),
  );
  const [rules, setRules] = useState<PeakRuleDraft[]>(() =>
    turf.peakPrices.map((rule) => ({
      weekday: rule.weekday,
      startsAt: rule.startsAt,
      endsAt: rule.endsAt,
      priceRupees: paiseToRupeesInput(rule.priceMinor),
    })),
  );

  const [savingHours, setSavingHours] = useState(false);
  const [hoursError, setHoursError] = useState<string | null>(null);
  const [hoursNotice, setHoursNotice] = useState<string | null>(null);
  const [savingPeaks, setSavingPeaks] = useState(false);
  const [peaksError, setPeaksError] = useState<string | null>(null);
  const [peaksNotice, setPeaksNotice] = useState<string | null>(null);

  async function saveHours(event: FormEvent) {
    event.preventDefault();
    setHoursError(null);
    setHoursNotice(null);
    if (windows.length === 0) {
      setHoursError('Add at least one opening window.');
      return;
    }
    setSavingHours(true);
    try {
      const result = await api<TurfDto>(`/owner/turfs/${turf.id}/opening-hours`, {
        method: 'PUT',
        body: {
          windows: windows.map((window) => ({
            weekday: window.weekday,
            opensAt: window.opensAt.trim(),
            closesAt: window.closesAt.trim(),
          })),
        },
      });
      onUpdated(result.data);
      setHoursNotice(
        'Opening hours saved. New slots follow these hours; existing bookings keep their slots.',
      );
    } catch (err) {
      setHoursError(errorMessage(err, 'Could not save opening hours.'));
    } finally {
      setSavingHours(false);
    }
  }

  async function savePeaks(event: FormEvent) {
    event.preventDefault();
    setPeaksError(null);
    setPeaksNotice(null);
    const payload = peakDraftsToPayload(rules);
    if (!payload.ok) {
      setPeaksError(payload.message);
      return;
    }
    setSavingPeaks(true);
    try {
      const result = await api<TurfDto>(`/owner/turfs/${turf.id}/peak-prices`, {
        method: 'PUT',
        body: { rules: payload.rules },
      });
      onUpdated(result.data);
      setPeaksNotice(
        'Peak prices saved. New holds use the new prices; existing bookings keep their snapshot.',
      );
    } catch (err) {
      setPeaksError(errorMessage(err, 'Could not save peak prices.'));
    } finally {
      setSavingPeaks(false);
    }
  }

  return (
    <div className="form-stack-lg">
      <form className="panel form-section" onSubmit={saveHours}>
        <h2>Weekly opening hours</h2>
        <p className="muted">
          Local to <strong>{turf.timezone}</strong>. Use 24-hour <code>HH:mm</code>; closing time
          may be <code>24:00</code>. Windows cannot cross midnight or overlap, and every window
          must fit at least one {turf.slotMinutes}-minute slot. Saving new hours cancels waiting
          waitlist entries whose slots no longer exist.
        </p>
        {hoursError && <Alert variant="error">{hoursError}</Alert>}
        {hoursNotice && (
          <Alert variant="success" onDismiss={() => setHoursNotice(null)}>
            {hoursNotice}
          </Alert>
        )}
        <OpeningHoursEditor windows={windows} onChange={setWindows} />
        <div className="button-row">
          <button type="submit" className="btn btn-primary" disabled={savingHours}>
            {savingHours ? 'Saving…' : 'Save opening hours'}
          </button>
        </div>
      </form>

      <form className="panel form-section" onSubmit={savePeaks}>
        <h2>Peak pricing</h2>
        <p className="muted">
          Peak windows replace the base price ({formatMoney(turf.basePriceMinor)} per slot) for
          slots whose start time falls inside the window. Windows on the same weekday cannot
          overlap. Remove every row to use base pricing all day.
        </p>
        {peaksError && <Alert variant="error">{peaksError}</Alert>}
        {peaksNotice && (
          <Alert variant="success" onDismiss={() => setPeaksNotice(null)}>
            {peaksNotice}
          </Alert>
        )}
        <PeakPricesEditor rules={rules} onChange={setRules} />
        <div className="button-row">
          <button type="submit" className="btn btn-primary" disabled={savingPeaks}>
            {savingPeaks ? 'Saving…' : 'Save peak prices'}
          </button>
        </div>
      </form>
    </div>
  );
}

function BlocksSection({ turf }: { turf: TurfDto }) {
  const [blocks, setBlocks] = useState<OwnerBlockDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [startDate, setStartDate] = useState(() => todayInZone(turf.timezone));
  const [endDate, setEndDate] = useState(() => todayInZone(turf.timezone));
  const [note, setNote] = useState('');
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [blockToDelete, setBlockToDelete] = useState<OwnerBlockDto | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const loadBlocks = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<OwnerBlockDto[]>(`/owner/turfs/${turf.id}/blocks`);
      setBlocks(result.data);
    } catch (err) {
      setError(errorMessage(err, 'Could not load blocked dates.'));
      setBlocks([]);
    } finally {
      setLoading(false);
    }
  }, [turf.id]);

  useEffect(() => {
    void loadBlocks();
  }, [loadBlocks]);

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    setActionError(null);
    setNotice(null);
    if (!startDate || !endDate) {
      setActionError('Choose both a start date and an end date.');
      return;
    }
    if (endDate < startDate) {
      setActionError('The end date must be on or after the start date.');
      return;
    }
    setCreating(true);
    try {
      const result = await api<OwnerBlockDto>(`/owner/turfs/${turf.id}/blocks`, {
        method: 'POST',
        body: {
          startDate,
          endDate,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      const block = result.data;
      setNotice(
        `Blocked ${formatCalendarDateOnly(block.startDate)}${
          block.endDate !== block.startDate
            ? ` – ${formatCalendarDateOnly(block.endDate)}`
            : ''
        }. The time is no longer bookable.`,
      );
      setNote('');
      await loadBlocks();
    } catch (err) {
      setActionError(errorMessage(err, 'Could not create the block.'));
      if (err instanceof ApiError && err.code === 'BLOCK_CONFLICT') {
        await loadBlocks();
      }
    } finally {
      setCreating(false);
    }
  }

  function openDelete(block: OwnerBlockDto) {
    if (deletingId !== null) return;
    setBlockToDelete(block);
    setDeleteError(null);
    setActionError(null);
    setNotice(null);
  }

  async function confirmDelete() {
    if (!blockToDelete || deletingId !== null) return;
    setDeletingId(blockToDelete.id);
    setDeleteError(null);
    setActionError(null);
    setNotice(null);
    try {
      await api<void>(`/owner/blocks/${blockToDelete.id}`, { method: 'DELETE' });
      setNotice('Block removed. The time is bookable again.');
      await loadBlocks();
      setBlockToDelete(null);
    } catch (err) {
      setDeleteError(errorMessage(err, 'Could not remove the block.'));
    } finally {
      setDeletingId(null);
    }
  }

  const deleteBusy = blockToDelete !== null && deletingId === blockToDelete.id;

  return (
    <section className="panel form-section">
      <h2>Blocked dates</h2>
      <p className="muted">
        Block whole local days in <strong>{turf.timezone}</strong> for maintenance or private
        events. Blocking prevents new holds and cancels waiting waitlist entries in the range; it
        fails with a conflict if an active hold or booking overlaps.
      </p>
      {actionError && (
        <Alert variant="error" onDismiss={() => setActionError(null)}>
          {actionError}
        </Alert>
      )}
      {notice && (
        <Alert variant="success" onDismiss={() => setNotice(null)}>
          {notice}
        </Alert>
      )}

      <form className="block-form" onSubmit={handleCreate}>
        <div className="field">
          <label htmlFor="block-start">Start date</label>
          <input
            id="block-start"
            type="date"
            value={startDate}
            onChange={(event) => setStartDate(event.target.value)}
            required
          />
        </div>
        <div className="field">
          <label htmlFor="block-end">End date</label>
          <input
            id="block-end"
            type="date"
            value={endDate}
            onChange={(event) => setEndDate(event.target.value)}
            required
          />
        </div>
        <div className="field block-note-field">
          <label htmlFor="block-note">Note (optional)</label>
          <input
            id="block-note"
            type="text"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            maxLength={500}
            placeholder="Turf maintenance"
          />
        </div>
        <button type="submit" className="btn btn-primary" disabled={creating}>
          {creating ? 'Blocking…' : 'Block dates'}
        </button>
      </form>

      {error && <Alert variant="error">{error}</Alert>}
      {loading && <Loading label="Loading blocked dates…" />}
      {!loading && !error && blocks.length === 0 && (
        <p className="muted">No blocked dates yet.</p>
      )}
      {!loading && !error && blocks.length > 0 && (
        <TableWrap label="Blocked dates">
          <table className="data-table">
            <caption className="sr-only">Blocked dates for {turf.name}</caption>
            <thead>
              <tr>
                <th scope="col">Dates</th>
                <th scope="col">Note</th>
                <th scope="col">Created</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {blocks.map((block) => (
                <tr key={block.id}>
                  <td>
                    <strong>{formatCalendarDateOnly(block.startDate)}</strong>
                    {block.endDate !== block.startDate && (
                      <> – {formatCalendarDateOnly(block.endDate)}</>
                    )}
                  </td>
                  <td>{block.note ?? <span className="muted">—</span>}</td>
                  <td className="small">{formatDateTime(block.createdAt, turf.timezone)}</td>
                  <td className="table-actions">
                    <button
                      type="button"
                      className="btn btn-danger-outline btn-small"
                      onClick={() => openDelete(block)}
                      disabled={deletingId !== null}
                      aria-label={`Remove block ${formatCalendarDateOnly(
                        block.startDate,
                      )} to ${formatCalendarDateOnly(block.endDate)}`}
                    >
                      {deletingId === block.id ? 'Removing…' : 'Remove'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}

      {blockToDelete && (
        <Dialog
          title="Remove this blocked date?"
          description={`The block for ${formatCalendarDateOnly(
            blockToDelete.startDate,
          )}${
            blockToDelete.endDate !== blockToDelete.startDate
              ? ` – ${formatCalendarDateOnly(blockToDelete.endDate)}`
              : ''
          } is removed and the time becomes bookable again.`}
          busy={deleteBusy}
          onClose={() => {
            if (!deleteBusy) setBlockToDelete(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn btn-secondary"
                data-autofocus
                onClick={() => setBlockToDelete(null)}
                disabled={deleteBusy}
              >
                Keep block
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void confirmDelete()}
                disabled={deleteBusy}
              >
                {deleteBusy ? 'Removing…' : 'Remove block'}
              </button>
            </>
          }
        >
          {deleteError && <Alert variant="error">{deleteError}</Alert>}
        </Dialog>
      )}
    </section>
  );
}

const OWNER_BOOKINGS_PAGE_SIZE = 10;

function OwnerBookingsSection({ turf }: { turf: TurfDto }) {
  const [fromDraft, setFromDraft] = useState('');
  const [toDraft, setToDraft] = useState('');
  const [appliedFrom, setAppliedFrom] = useState('');
  const [appliedTo, setAppliedTo] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);

  const [bookings, setBookings] = useState<BookingDto[]>([]);
  const [pagination, setPagination] = useState<PaginationDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<BookingDto | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const cancelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const cancelReasonRef = useRef<HTMLTextAreaElement>(null);
  const wasConfirmingCancelRef = useRef(false);

  // The inline owner-cancel confirmation replaces the row action; move focus to
  // the reason field when it opens and return it to the trigger when it closes.
  useEffect(() => {
    if (cancelTarget) {
      wasConfirmingCancelRef.current = true;
      cancelReasonRef.current?.focus();
    } else if (wasConfirmingCancelRef.current) {
      wasConfirmingCancelRef.current = false;
      const trigger = cancelTriggerRef.current;
      if (trigger && document.contains(trigger) && !trigger.disabled) trigger.focus();
      else document.getElementById('main-content')?.focus({ preventScroll: true });
    }
  }, [cancelTarget]);

  const timezone = turf.timezone;

  const loadBookings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<BookingDto[]>(
        `/owner/turfs/${turf.id}/bookings${buildQuery({
          from: appliedFrom || undefined,
          to: appliedTo || undefined,
          status: status || undefined,
          page,
          limit: OWNER_BOOKINGS_PAGE_SIZE,
        })}`,
      );
      setBookings(result.data);
      setPagination(result.pagination ?? null);
    } catch (err) {
      setError(errorMessage(err, 'Could not load turf bookings.'));
      setBookings([]);
      setPagination(null);
    } finally {
      setLoading(false);
    }
  }, [turf.id, appliedFrom, appliedTo, status, page]);

  useEffect(() => {
    void loadBookings();
  }, [loadBookings]);

  function applyFilter(event: FormEvent) {
    event.preventDefault();
    setPage(1);
    setAppliedFrom(fromDraft);
    setAppliedTo(toDraft);
  }

  function clearFilter() {
    setFromDraft('');
    setToDraft('');
    setAppliedFrom('');
    setAppliedTo('');
    setStatus('');
    setPage(1);
  }

  function beginCancel(booking: BookingDto, trigger: HTMLButtonElement) {
    cancelTriggerRef.current = trigger;
    setCancelTarget(booking);
    setCancelReason('');
    setCancelError(null);
    setNotice(null);
  }

  async function submitCancel() {
    if (!cancelTarget || cancelling) return;
    const reason = cancelReason.trim();
    if (!reason) {
      setCancelError('A cancellation reason is required.');
      return;
    }
    setCancelling(true);
    setCancelError(null);
    try {
      const result = await api<OwnerCancelResponse>(
        `/owner/bookings/${cancelTarget.id}/cancel`,
        {
          method: 'POST',
          idempotencyKey: newIdempotencyKey(),
          body: { reason },
        },
      );
      const refund = result.data.refund;
      const hadPaidPayment = cancelTarget.payment.status === 'PAID';
      setNotice(
        refund
          ? `Booking cancelled. A full refund of ${formatMoney(refund.amountMinor)} was created (${titleCase(refund.status)}). The background worker submits it to the gateway.`
          : hadPaidPayment
            ? 'Booking cancelled. No new refund was created; check the refund list on the booking.'
            : 'Booking cancelled and the slot released. No payment had been taken, so no refund was needed.',
      );
      await loadBookings();
      setCancelTarget(null);
    } catch (err) {
      setCancelError(errorMessage(err, 'Could not cancel this booking.'));
      if (
        err instanceof ApiError &&
        (err.code === 'BOOKING_STARTED' || err.code === 'BOOKING_NOT_CANCELLABLE')
      ) {
        await loadBookings();
      }
    } finally {
      setCancelling(false);
    }
  }

  return (
    <section className="panel form-section">
      <h2>Bookings on this turf</h2>
      <p className="muted">
        Dates are local to <strong>{timezone}</strong>. With no dates, bookings in the current
        local month are shown. Owner cancellations always create a full refund for paid bookings;
        unpaid holds are released without a refund.
      </p>
      {notice && (
        <Alert variant="success" onDismiss={() => setNotice(null)}>
          {notice}
        </Alert>
      )}

      <form className="filter-form" onSubmit={applyFilter}>
        <div className="field">
          <label htmlFor="ob-from">From</label>
          <input
            id="ob-from"
            type="date"
            value={fromDraft}
            onChange={(event) => setFromDraft(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="ob-to">To</label>
          <input
            id="ob-to"
            type="date"
            value={toDraft}
            onChange={(event) => setToDraft(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="ob-status">Status</label>
          <select
            id="ob-status"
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
        <div className="filter-actions">
          <button type="submit" className="btn btn-primary btn-small">
            Apply
          </button>
          <button type="button" className="btn btn-ghost btn-small" onClick={clearFilter}>
            Clear
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => void loadBookings()}
            disabled={loading}
          >
            Refresh
          </button>
        </div>
      </form>

      {cancelTarget && (
        <div
          className="confirm-box"
          role="group"
          aria-labelledby="owner-cancel-confirm-title"
        >
          <h3 id="owner-cancel-confirm-title">
            Cancel {cancelTarget.player?.fullName ?? 'player'}&apos;s booking?
          </h3>
          <p className="muted small">
            {formatDateTime(cancelTarget.startAt, timezone)} ·{' '}
            {formatMoney(cancelTarget.amountMinor)} ·{' '}
            {cancelTarget.payment.status === 'PAID'
              ? 'A full refund will be created automatically.'
              : 'No payment has been taken; the hold will be released without a refund.'}
          </p>
          <div className="field">
            <label htmlFor="owner-cancel-reason">Reason for cancellation (required)</label>
            <textarea
              ref={cancelReasonRef}
              id="owner-cancel-reason"
              rows={2}
              value={cancelReason}
              onChange={(event) => setCancelReason(event.target.value)}
              maxLength={500}
              placeholder="e.g. Turf flooded"
              aria-describedby="owner-cancel-reason-hint"
            />
            <small id="owner-cancel-reason-hint" className="muted">
              {cancelReason.trim().length}/500 characters. Shown to the player with the
              cancellation.
            </small>
          </div>
          {cancelError && <Alert variant="error">{cancelError}</Alert>}
          <div className="button-row">
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void submitCancel()}
              disabled={cancelling || cancelReason.trim().length === 0}
            >
              {cancelling ? 'Cancelling…' : 'Confirm owner cancellation'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setCancelTarget(null);
                setCancelError(null);
              }}
              disabled={cancelling}
            >
              Keep booking
            </button>
          </div>
        </div>
      )}

      {error && <Alert variant="error">{error}</Alert>}
      {loading && <Loading label="Loading bookings…" />}
      {!loading && !error && bookings.length === 0 && (
        <EmptyState title="No bookings in this view">
          Try clearing the dates or status filter, or check back after players start booking.
        </EmptyState>
      )}
      {!loading && !error && bookings.length > 0 && (
        <>
          <TableWrap label="Bookings on this turf">
            <table className="data-table">
              <caption className="sr-only">Bookings on {turf.name}</caption>
              <thead>
                <tr>
                  <th scope="col">Player</th>
                  <th scope="col">Slot</th>
                  <th scope="col">Status</th>
                  <th scope="col">Payment</th>
                  <th scope="col">Refunds</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {bookings.map((booking) => (
                  <tr key={booking.id}>
                    <td>
                      <strong>{booking.player?.fullName ?? 'Player'}</strong>
                      {booking.player?.email && (
                        <div className="muted small">{booking.player.email}</div>
                      )}
                    </td>
                    <td>
                      <strong>{formatDateTime(booking.startAt, timezone)}</strong>
                      <div className="muted small">
                        to {formatShortTime(booking.endAt, timezone)} ({timezone})
                      </div>
                    </td>
                    <td>
                      <StatusBadge status={booking.status} />
                    </td>
                    <td>
                      <StatusBadge status={booking.payment.status} />
                      <div className="small">{formatMoney(booking.amountMinor)}</div>
                    </td>
                    <td>
                      {booking.refunds.length === 0 ? (
                        <span className="muted">—</span>
                      ) : (
                        <div className="refund-badges">
                          {booking.refunds.map((refund) => (
                            <span key={refund.id}>
                              <StatusBadge status={refund.status} />{' '}
                              <span className="small">
                                {formatMoney(refund.amountMinor)}
                              </span>
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="table-actions">
                      {(booking.status === 'HELD' || booking.status === 'CONFIRMED') && (
                        <button
                          type="button"
                          className="btn btn-danger-outline btn-small"
                          onClick={(event) => beginCancel(booking, event.currentTarget)}
                          aria-label={`Cancel booking for ${
                            booking.player?.fullName ?? 'player'
                          } at ${formatDateTime(booking.startAt, timezone)}`}
                        >
                          Cancel
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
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
    </section>
  );
}

function currentMonthBounds(timeZone: string): { from: string; to: string } {
  const today = todayInZone(timeZone);
  const [yearText, monthText] = today.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    from: `${yearText}-${monthText}-01`,
    to: `${yearText}-${monthText}-${String(lastDay).padStart(2, '0')}`,
  };
}

function daysInRangeInclusive(from: string, to: string): number {
  return (
    Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) +
    1
  );
}

function validateStatsRange(from: string, to: string): string | null {
  const pattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!from || !to) return 'Choose both a start date and an end date.';
  if (!pattern.test(from) || !pattern.test(to)) return 'Enter valid start and end dates.';
  if (to < from) return 'The end date must be on or after the start date.';
  if (daysInRangeInclusive(from, to) > 366) return 'Choose a range of 366 days or fewer.';
  return null;
}

function StatsSection({ turf }: { turf: TurfDto }) {
  const [initialRange] = useState(() => currentMonthBounds(turf.timezone));
  const [fromDraft, setFromDraft] = useState(initialRange.from);
  const [toDraft, setToDraft] = useState(initialRange.to);
  const [appliedFrom, setAppliedFrom] = useState(initialRange.from);
  const [appliedTo, setAppliedTo] = useState(initialRange.to);
  const [formError, setFormError] = useState<string | null>(null);

  const [stats, setStats] = useState<OwnerStatsDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadStats = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<OwnerStatsDto>(
        `/owner/turfs/${turf.id}/stats${buildQuery({
          from: appliedFrom,
          to: appliedTo,
        })}`,
      );
      setStats(result.data);
    } catch (err) {
      setError(errorMessage(err, 'Could not load turf stats.'));
      setStats(null);
    } finally {
      setLoading(false);
    }
  }, [turf.id, appliedFrom, appliedTo]);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  function applyRange(event: FormEvent) {
    event.preventDefault();
    const validationError = validateStatsRange(fromDraft, toDraft);
    if (validationError) {
      setFormError(validationError);
      return;
    }
    setFormError(null);
    if (fromDraft === appliedFrom && toDraft === appliedTo) {
      void loadStats();
      return;
    }
    setAppliedFrom(fromDraft);
    setAppliedTo(toDraft);
  }

  function resetToCurrentMonth() {
    const bounds = currentMonthBounds(turf.timezone);
    setFormError(null);
    setFromDraft(bounds.from);
    setToDraft(bounds.to);
    if (bounds.from !== appliedFrom || bounds.to !== appliedTo) {
      setAppliedFrom(bounds.from);
      setAppliedTo(bounds.to);
    } else {
      void loadStats();
    }
  }

  const periodDays = stats ? daysInRangeInclusive(stats.from, stats.to) : 0;
  const occupancyWidth = stats ? Math.min(100, Math.max(0, stats.occupancyPercent)) : 0;

  return (
    <section className="form-stack-lg" data-testid="owner-stats-section">
      <div className="panel form-section">
        <h2>Earnings &amp; occupancy</h2>
        <p className="muted">
          Local calendar dates in <strong>{turf.timezone}</strong>, inclusive. With no filter, the
          current local month is shown; ranges can span up to 366 days.
        </p>

        <Alert variant="info">
          <strong>Test-mode ledger.</strong> These figures reflect captured test payments and
          refunds recorded in TurfBook for this turf. They are not settled payouts: gateway fees,
          taxes, and bank settlement timings are not modelled.
        </Alert>

        <form className="filter-form stats-filter" onSubmit={applyRange}>
          <div className="field">
            <label htmlFor="stats-from">From ({turf.timezone})</label>
            <input
              id="stats-from"
              type="date"
              value={fromDraft}
              onChange={(event) => setFromDraft(event.target.value)}
              required
              aria-invalid={formError ? true : undefined}
              aria-describedby={formError ? 'stats-form-error' : undefined}
            />
          </div>
          <div className="field">
            <label htmlFor="stats-to">To ({turf.timezone})</label>
            <input
              id="stats-to"
              type="date"
              value={toDraft}
              onChange={(event) => setToDraft(event.target.value)}
              required
              aria-invalid={formError ? true : undefined}
              aria-describedby={formError ? 'stats-form-error' : undefined}
            />
          </div>
          <div className="filter-actions">
            <button type="submit" className="btn btn-primary btn-small">
              Apply range
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={resetToCurrentMonth}
            >
              This month
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={() => void loadStats()}
              disabled={loading}
            >
              Refresh
            </button>
          </div>
        </form>

        {formError && (
          <Alert variant="error" id="stats-form-error">
            {formError}
          </Alert>
        )}
        {error && <Alert variant="error">{error}</Alert>}
        {loading && <Loading label="Calculating earnings and occupancy…" />}

        {!loading && !error && stats && (
          <>
            <div className="stats-heading-row">
              <div>
                <p className="eyebrow">Reporting period</p>
                <h3>
                  {formatCalendarDateOnly(stats.from)} – {formatCalendarDateOnly(stats.to)}
                </h3>
                <p className="muted small">
                  {periodDays} day{periodDays === 1 ? '' : 's'} · {stats.timezone} ·{' '}
                  {stats.currency}
                </p>
              </div>
              <span className="chip chip-strong">Test-mode ledger</span>
            </div>

            <div className="stats-grid">
              <div className="stat-card stat-card-primary">
                <span className="stat-label">Net earnings</span>
                <strong className="stat-value" data-testid="owner-stats-net">
                  {formatMoney(stats.netEarningsMinor, stats.currency)}
                </strong>
                <span className="stat-hint">Gross collected minus succeeded refunds</span>
              </div>
              <div className="stat-card">
                <span className="stat-label">Gross collected</span>
                <strong className="stat-value" data-testid="owner-stats-gross">
                  {formatMoney(stats.grossCollectedMinor, stats.currency)}
                </strong>
                <span className="stat-hint">Paid bookings starting in range</span>
              </div>
              <div className="stat-card">
                <span className="stat-label">Refunded</span>
                <strong className="stat-value" data-testid="owner-stats-refunded">
                  {formatMoney(stats.refundedMinor, stats.currency)}
                </strong>
                <span className="stat-hint">Succeeded refunds only</span>
              </div>
              <div className="stat-card">
                <span className="stat-label">Refunds pending</span>
                <strong className="stat-value" data-testid="owner-stats-refund-pending">
                  {formatMoney(stats.refundPendingMinor, stats.currency)}
                </strong>
                <span className="stat-hint">Pending or processing</span>
              </div>
              <div
                className={`stat-card${stats.refundFailedMinor > 0 ? ' stat-card-danger' : ''}`}
              >
                <span className="stat-label">Refunds failed</span>
                <strong className="stat-value" data-testid="owner-stats-refund-failed">
                  {formatMoney(stats.refundFailedMinor, stats.currency)}
                </strong>
                <span className="stat-hint">Needs admin retry in reconciliation</span>
              </div>
              <div className="stat-card">
                <span className="stat-label">Booked slots</span>
                <strong className="stat-value" data-testid="owner-stats-booked">
                  {stats.bookedSlots}
                </strong>
                <span className="stat-hint">Confirmed bookings in range</span>
              </div>
              <div className="stat-card">
                <span className="stat-label">Scheduled slots</span>
                <strong className="stat-value" data-testid="owner-stats-scheduled">
                  {stats.scheduledSlots}
                </strong>
                <span className="stat-hint">
                  From current hours · {turf.slotMinutes}-min slots
                </span>
              </div>
              <div className="stat-card">
                <span className="stat-label">Occupancy</span>
                <strong className="stat-value" data-testid="owner-stats-occupancy">
                  {stats.occupancyPercent.toFixed(1)}%
                </strong>
                <div
                  className="occupancy-bar"
                  role="progressbar"
                  aria-label="Occupancy"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={stats.occupancyPercent}
                >
                  <span style={{ width: `${occupancyWidth}%` }} />
                </div>
                <span className="stat-hint">
                  {stats.bookedSlots} booked ÷ {stats.scheduledSlots} scheduled
                </span>
              </div>
            </div>

            <div className="stats-notes">
              <p>
                <strong>Gross collected</strong> sums <code>PAID</code> payments for bookings whose
                slot starts inside the range. <strong>Net earnings</strong> subtracts only
                succeeded refunds; pending and failed refunds are listed separately.
              </p>
              <p>
                <strong>Occupancy</strong> is confirmed bookings divided by scheduled slots.
                Scheduled slots come from the turf&apos;s <em>current</em> opening hours and slot
                length, even for past dates. Owner-blocked dates still count as scheduled slots but
                not booked slots.
              </p>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

export function ManageTurfPage() {
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const created = (location.state as { created?: boolean } | null)?.created === true;

  const [turf, setTurf] = useState<TurfDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<ManageTab>('details');
  useDocumentTitle(turf ? `${turf.name} · Manage` : 'Manage turf');

  const [statusBusy, setStatusBusy] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [createdNoticeDismissed, setCreatedNoticeDismissed] = useState(false);

  const loadTurf = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setLoadError(null);
    try {
      const result = await api<TurfDto>(`/owner/turfs/${id}`);
      setTurf(result.data);
    } catch (error) {
      setLoadError(errorMessage(error, 'Could not load this turf.'));
      setTurf(null);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    setTurf(null);
    setTab('details');
    setStatusError(null);
    setStatusNotice(null);
    setCreatedNoticeDismissed(false);
    void loadTurf();
  }, [loadTurf]);

  async function changeStatus(nextStatus: TurfStatus) {
    if (!turf || statusBusy) return;
    setStatusBusy(true);
    setStatusError(null);
    setStatusNotice(null);
    const previousStatus = turf.status;
    try {
      const result = await api<TurfDto>(`/owner/turfs/${turf.id}`, {
        method: 'PATCH',
        body: { status: nextStatus },
      });
      setTurf(result.data);
      setCreatedNoticeDismissed(true);
      if (nextStatus === 'ACTIVE') {
        setStatusNotice(
          previousStatus === 'DRAFT'
            ? 'Turf published — it now appears in public search and accepts bookings.'
            : 'Turf reactivated — it appears in public search and accepts bookings again.',
        );
      } else {
        setStatusNotice(
          'Turf deactivated — hidden from public search, and no new holds, waitlist entries or offers are accepted. Existing bookings stay valid.',
        );
      }
    } catch (error) {
      setStatusError(errorMessage(error, 'Could not update turf status.'));
    } finally {
      setStatusBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="container page">
        <Loading label="Loading turf…" />
      </div>
    );
  }

  if (loadError || !turf) {
    return (
      <div className="container page narrow">
        <div className="panel center-panel">
          <p className="eyebrow">Turf unavailable</p>
          <h1>We couldn&apos;t open this turf</h1>
          <Alert variant="error">{loadError ?? 'Turf not found.'}</Alert>
          <div className="button-row center">
            <button type="button" className="btn btn-secondary" onClick={() => void loadTurf()}>
              Try again
            </button>
            <Link to="/owner" className="btn btn-primary">
              Back to owner studio
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="container page">
      <Link to="/owner" className="back-link">
        ← Owner studio
      </Link>

      {created && !createdNoticeDismissed && (
        <Alert variant="success" onDismiss={() => setCreatedNoticeDismissed(true)}>
          Turf created as a <strong>DRAFT</strong>. Check the opening hours and peak prices,
          then publish it when you are ready to accept bookings.
        </Alert>
      )}

      <div className="page-heading manage-heading">
        <div>
          <p className="eyebrow">Manage turf</p>
          <h1>{turf.name}</h1>
          <p className="muted">
            {turf.city} · {turf.timezone} · {turf.slotMinutes}-minute slots
          </p>
        </div>
        <div className="heading-badges">
          <StatusBadge status={turf.status} />
          {turf.status === 'ACTIVE' && (
            <Link to={`/turfs/${turf.id}`} className="btn btn-ghost btn-small">
              View public page
            </Link>
          )}
          {turf.status === 'DRAFT' && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void changeStatus('ACTIVE')}
              disabled={statusBusy}
            >
              {statusBusy ? 'Publishing…' : 'Publish turf'}
            </button>
          )}
          {turf.status === 'ACTIVE' && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void changeStatus('INACTIVE')}
              disabled={statusBusy}
            >
              {statusBusy ? 'Updating…' : 'Deactivate'}
            </button>
          )}
          {turf.status === 'INACTIVE' && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void changeStatus('ACTIVE')}
              disabled={statusBusy}
            >
              {statusBusy ? 'Updating…' : 'Reactivate'}
            </button>
          )}
        </div>
      </div>

      {statusNotice && (
        <Alert variant="success" onDismiss={() => setStatusNotice(null)}>
          {statusNotice}
        </Alert>
      )}
      {statusError && (
        <Alert variant="error" onDismiss={() => setStatusError(null)}>
          {statusError}
        </Alert>
      )}

      <TabList<ManageTab>
        tabs={TABS}
        active={tab}
        onChange={setTab}
        idPrefix="manage"
        ariaLabel="Turf management sections"
        className="tabs tab-bar panel"
      />

      <TabPanel key={tab} idPrefix="manage" tabKey={tab}>
        {tab === 'details' && (
          <DetailsSection
            key={turf.id}
            turf={turf}
            onUpdated={(next) => setTurf(next)}
          />
        )}
        {tab === 'stats' && <StatsSection key={turf.id} turf={turf} />}
        {tab === 'schedule' && (
          <ScheduleSection
            key={turf.id}
            turf={turf}
            onUpdated={(next) => setTurf(next)}
          />
        )}
        {tab === 'blocks' && <BlocksSection key={turf.id} turf={turf} />}
        {tab === 'bookings' && <OwnerBookingsSection key={turf.id} turf={turf} />}
      </TabPanel>
    </div>
  );
}
