import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Alert } from '../components/ui';
import {
  OpeningHoursEditor,
  PeakPricesEditor,
  peakDraftsToPayload,
  type OpeningWindowDraft,
  type PeakRuleDraft,
} from '../components/ScheduleEditors';
import { api, errorMessage } from '../lib/api';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import {
  rupeesToPaise,
  SPORTS,
  TIMEZONES,
  titleCase,
  WEEKDAYS,
  weekdayLabel,
} from '../lib/format';
import type { CreateTurfPayload, TurfDto } from '../types';

const OPEN_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const CLOSE_PATTERN = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;

function toMinutes(value: string): number {
  const [hours, minutes] = value.split(':').map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

function validateOpeningHours(windows: OpeningWindowDraft[]): string | null {
  if (windows.length === 0) return 'Add at least one opening window.';
  for (const window of windows) {
    const opensAt = window.opensAt.trim();
    const closesAt = window.closesAt.trim();
    const day = weekdayLabel(window.weekday, 'long');
    if (!OPEN_PATTERN.test(opensAt)) {
      return `${day}: opening time "${opensAt || 'empty'}" must be HH:mm between 00:00 and 23:59.`;
    }
    if (!CLOSE_PATTERN.test(closesAt)) {
      return `${day}: closing time "${closesAt || 'empty'}" must be HH:mm between 00:00 and 24:00.`;
    }
    if (toMinutes(closesAt) <= toMinutes(opensAt)) {
      return `${day}: closing time must be after opening time (overnight windows are not supported).`;
    }
  }
  return null;
}

function initialOpeningHours(): OpeningWindowDraft[] {
  return WEEKDAYS.map((day) => ({
    weekday: day.value,
    opensAt: '06:00',
    closesAt: '23:00',
  }));
}

function initialPeakRules(): PeakRuleDraft[] {
  return WEEKDAYS.map((day) => ({
    weekday: day.value,
    startsAt: '18:00',
    endsAt: '22:00',
    priceRupees: '1500',
  }));
}

export function NewTurfPage() {
  useDocumentTitle('Add a turf');
  const navigate = useNavigate();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('');
  const [sports, setSports] = useState<string[]>(['football']);
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [slotMinutes, setSlotMinutes] = useState('60');
  const [basePrice, setBasePrice] = useState('1000');
  const [cutoffHours, setCutoffHours] = useState('24');
  const [windows, setWindows] = useState<OpeningWindowDraft[]>(initialOpeningHours);
  const [peakRules, setPeakRules] = useState<PeakRuleDraft[]>(initialPeakRules);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

    if (sports.length === 0) {
      setError('Choose at least one sport.');
      return;
    }
    const basePriceMinor = rupeesToPaise(basePrice);
    if (basePriceMinor === null) {
      setError('Enter a valid base price in rupees (between ₹0.01 and ₹1,00,000).');
      return;
    }
    const slotMinutesNumber = Number(slotMinutes);
    if (!Number.isInteger(slotMinutesNumber) || slotMinutesNumber < 15 || slotMinutesNumber > 240) {
      setError('Slot length must be between 15 and 240 minutes.');
      return;
    }
    const cutoffNumber = Number(cutoffHours);
    if (!Number.isInteger(cutoffNumber) || cutoffNumber < 0 || cutoffNumber > 168) {
      setError('Cancellation cutoff must be a whole number of hours between 0 and 168.');
      return;
    }
    const hoursError = validateOpeningHours(windows);
    if (hoursError) {
      setError(hoursError);
      return;
    }
    const peaks = peakDraftsToPayload(peakRules);
    if (!peaks.ok) {
      setError(peaks.message);
      return;
    }
    for (const rule of peaks.rules) {
      const day = weekdayLabel(rule.weekday, 'long');
      if (!OPEN_PATTERN.test(rule.startsAt)) {
        setError(`${day}: peak start "${rule.startsAt || 'empty'}" must be HH:mm between 00:00 and 23:59.`);
        return;
      }
      if (!CLOSE_PATTERN.test(rule.endsAt)) {
        setError(`${day}: peak end "${rule.endsAt || 'empty'}" must be HH:mm between 00:00 and 24:00.`);
        return;
      }
      if (toMinutes(rule.endsAt) <= toMinutes(rule.startsAt)) {
        setError(`${day}: peak end must be after peak start.`);
        return;
      }
    }

    const payload: CreateTurfPayload = {
      name: name.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      address: address.trim(),
      city: city.trim(),
      sports,
      timezone: timezone.trim(),
      slotMinutes: slotMinutesNumber,
      basePriceMinor,
      cancellationCutoffHours: cutoffNumber,
      openingHours: windows.map((window) => ({
        weekday: window.weekday,
        opensAt: window.opensAt.trim(),
        closesAt: window.closesAt.trim(),
      })),
      peakPrices: peaks.rules,
    };

    setSubmitting(true);
    try {
      const result = await api<TurfDto>('/owner/turfs', { method: 'POST', body: payload });
      navigate(`/owner/turfs/${result.data.id}`, { state: { created: true } });
    } catch (err) {
      setError(errorMessage(err, 'Could not create the turf.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="container page">
      <Link to="/owner" className="back-link">
        ← Owner studio
      </Link>

      <div className="page-heading">
        <div>
          <p className="eyebrow">New venue</p>
          <h1>Add a turf</h1>
          <p className="muted">
            New turfs are saved as <strong>DRAFT</strong>. You can review everything and publish
            from the manage screen once it is ready.
          </p>
        </div>
      </div>

      <form className="form-stack-lg" onSubmit={handleSubmit}>
        <section className="panel form-section">
          <h2>Basics</h2>
          <div className="form-grid-2">
            <div className="field">
              <label htmlFor="turf-name">Turf name</label>
              <input
                id="turf-name"
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                required
                minLength={2}
                maxLength={120}
                placeholder="Green Field Turf"
              />
            </div>
            <div className="field">
              <label htmlFor="turf-city">City</label>
              <input
                id="turf-city"
                type="text"
                value={city}
                onChange={(event) => setCity(event.target.value)}
                required
                maxLength={100}
                placeholder="Pune"
              />
            </div>
          </div>
          <div className="field">
            <label htmlFor="turf-address">Address</label>
            <input
              id="turf-address"
              type="text"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              required
              maxLength={300}
              placeholder="12 FC Road, Shivajinagar"
            />
          </div>
          <div className="field">
            <label htmlFor="turf-description">Description (optional)</label>
            <textarea
              id="turf-description"
              rows={3}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={1000}
              placeholder="Floodlit 5-a-side turf near the metro."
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

          <div className="form-grid-4">
            <div className="field">
              <label htmlFor="turf-timezone">Timezone</label>
              <input
                id="turf-timezone"
                type="text"
                list="timezone-options"
                value={timezone}
                onChange={(event) => setTimezone(event.target.value)}
                required
                maxLength={64}
                placeholder="Asia/Kolkata"
              />
              <datalist id="timezone-options">
                {TIMEZONES.map((zone) => (
                  <option key={zone} value={zone} />
                ))}
              </datalist>
              <small className="muted">IANA name, e.g. Asia/Kolkata.</small>
            </div>
            <div className="field">
              <label htmlFor="turf-slot">Slot length</label>
              <select
                id="turf-slot"
                value={slotMinutes}
                onChange={(event) => setSlotMinutes(event.target.value)}
              >
                {[15, 30, 45, 60, 90, 120, 180, 240].map((value) => (
                  <option key={value} value={String(value)}>
                    {value} minutes
                  </option>
                ))}
              </select>
              <small className="muted">Fixed after creation in this UI.</small>
            </div>
            <div className="field">
              <label htmlFor="turf-base-price">Base price per slot (₹)</label>
              <input
                id="turf-base-price"
                type="number"
                value={basePrice}
                onChange={(event) => setBasePrice(event.target.value)}
                required
                min="1"
                max="100000"
                step="0.01"
                inputMode="decimal"
              />
              <small className="muted">Non-peak price, in rupees.</small>
            </div>
            <div className="field">
              <label htmlFor="turf-cutoff">Free cancellation (hours)</label>
              <input
                id="turf-cutoff"
                type="number"
                value={cutoffHours}
                onChange={(event) => setCutoffHours(event.target.value)}
                required
                min="0"
                max="168"
                step="1"
              />
              <small className="muted">0–168 hours before start.</small>
            </div>
          </div>
        </section>

        <section className="panel form-section">
          <h2>Weekly opening hours</h2>
          <p className="muted">
            Times are local to the turf timezone. Use 24-hour <code>HH:mm</code>; closing time
            can be <code>24:00</code>. Windows cannot cross midnight — add a second window or
            split across days. Every window must fit at least one full slot.
          </p>
          <OpeningHoursEditor windows={windows} onChange={setWindows} />
        </section>

        <section className="panel form-section">
          <h2>Peak pricing (optional)</h2>
          <p className="muted">
            A peak price replaces the base price for slots whose start time falls inside the
            window. Remove all peak windows to use base pricing all day. The starting template
            adds an evening peak on every day — edit or remove it as needed.
          </p>
          <PeakPricesEditor rules={peakRules} onChange={setPeakRules} />
        </section>

        <div className="form-actions panel">
          {error && <Alert variant="error">{error}</Alert>}
          <div className="button-row">
            <button type="submit" className="btn btn-primary btn-large" disabled={submitting}>
              {submitting ? 'Creating turf…' : 'Create draft turf'}
            </button>
            <Link to="/owner" className="btn btn-ghost">
              Cancel
            </Link>
          </div>
        </div>
      </form>
    </div>
  );
}
