import {
  rupeesToPaise,
  WEEKDAY_DISPLAY_ORDER,
  weekdayLabel,
} from '../lib/format';

export interface OpeningWindowDraft {
  weekday: number;
  opensAt: string;
  closesAt: string;
}

export interface PeakRuleDraft {
  weekday: number;
  startsAt: string;
  endsAt: string;
  priceRupees: string;
}

interface TimeInputProps {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
}

function TimeInput({ value, onChange, label, placeholder = 'HH:mm' }: TimeInputProps) {
  return (
    <input
      type="text"
      className="time-input"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      aria-label={label}
      placeholder={placeholder}
      maxLength={5}
      inputMode="numeric"
      autoComplete="off"
      spellCheck={false}
    />
  );
}

export function OpeningHoursEditor({
  windows,
  onChange,
}: {
  windows: OpeningWindowDraft[];
  onChange: (next: OpeningWindowDraft[]) => void;
}) {
  function updateWindow(index: number, patch: Partial<OpeningWindowDraft>) {
    onChange(windows.map((window, i) => (i === index ? { ...window, ...patch } : window)));
  }

  function addWindow(weekday: number) {
    onChange([...windows, { weekday, opensAt: '06:00', closesAt: '23:00' }]);
  }

  function removeWindow(index: number) {
    onChange(windows.filter((_, i) => i !== index));
  }

  return (
    <div className="schedule-editor">
      <div className="schedule-head" aria-hidden="true">
        <span className="schedule-head-day">Day</span>
        <div className="schedule-head-cols schedule-head-hours">
          <span>Opens</span>
          <span />
          <span>Closes</span>
          <span />
        </div>
      </div>
      {WEEKDAY_DISPLAY_ORDER.map((weekday) => {
        const dayWindows = windows
          .map((window, index) => ({ ...window, index }))
          .filter((window) => window.weekday === weekday);

        return (
          <div key={weekday} className="schedule-day">
            <div className="schedule-day-name">{weekdayLabel(weekday, 'long')}</div>
            <div className="schedule-day-windows">
              {dayWindows.length === 0 && <span className="muted small day-closed">Closed</span>}
              {dayWindows.map((window, position) => (
                <div key={`${weekday}-${window.index}`} className="schedule-window-row">
                  <TimeInput
                    value={window.opensAt}
                    onChange={(value) => updateWindow(window.index, { opensAt: value })}
                    label={`${weekdayLabel(weekday, 'long')} window ${position + 1} opens at`}
                    placeholder="06:00"
                  />
                  <span className="row-sep muted small">to</span>
                  <TimeInput
                    value={window.closesAt}
                    onChange={(value) => updateWindow(window.index, { closesAt: value })}
                    label={`${weekdayLabel(weekday, 'long')} window ${position + 1} closes at`}
                    placeholder="23:00"
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => removeWindow(window.index)}
                    aria-label={`Remove ${weekdayLabel(weekday, 'long')} window ${position + 1}`}
                    title="Remove window"
                  >
                    ×
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="btn btn-ghost btn-small add-window-btn"
                onClick={() => addWindow(weekday)}
              >
                + Add window
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function PeakPricesEditor({
  rules,
  onChange,
}: {
  rules: PeakRuleDraft[];
  onChange: (next: PeakRuleDraft[]) => void;
}) {
  function updateRule(index: number, patch: Partial<PeakRuleDraft>) {
    onChange(rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)));
  }

  function addRule(weekday: number) {
    onChange([
      ...rules,
      { weekday, startsAt: '18:00', endsAt: '22:00', priceRupees: '' },
    ]);
  }

  function removeRule(index: number) {
    onChange(rules.filter((_, i) => i !== index));
  }

  return (
    <div className="schedule-editor">
      <div className="schedule-head" aria-hidden="true">
        <span className="schedule-head-day">Day</span>
        <div className="schedule-head-cols schedule-head-peak">
          <span>Peak from</span>
          <span />
          <span>Peak to</span>
          <span>Price (₹)</span>
          <span />
        </div>
      </div>
      {WEEKDAY_DISPLAY_ORDER.map((weekday) => {
        const dayRules = rules
          .map((rule, index) => ({ ...rule, index }))
          .filter((rule) => rule.weekday === weekday);

        return (
          <div key={weekday} className="schedule-day">
            <div className="schedule-day-name">{weekdayLabel(weekday, 'long')}</div>
            <div className="schedule-day-windows">
              {dayRules.length === 0 && (
                <span className="muted small day-closed">Base price all day</span>
              )}
              {dayRules.map((rule, position) => (
                <div key={`${weekday}-${rule.index}`} className="schedule-window-row peak-row">
                  <TimeInput
                    value={rule.startsAt}
                    onChange={(value) => updateRule(rule.index, { startsAt: value })}
                    label={`${weekdayLabel(weekday, 'long')} peak window ${position + 1} starts at`}
                    placeholder="18:00"
                  />
                  <span className="row-sep muted small">to</span>
                  <TimeInput
                    value={rule.endsAt}
                    onChange={(value) => updateRule(rule.index, { endsAt: value })}
                    label={`${weekdayLabel(weekday, 'long')} peak window ${position + 1} ends at`}
                    placeholder="22:00"
                  />
                  <input
                    type="number"
                    className="price-input"
                    value={rule.priceRupees}
                    onChange={(event) =>
                      updateRule(rule.index, { priceRupees: event.target.value })
                    }
                    aria-label={`${weekdayLabel(weekday, 'long')} peak window ${position + 1} price in rupees`}
                    placeholder="1500"
                    min="1"
                    step="0.01"
                    inputMode="decimal"
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => removeRule(rule.index)}
                    aria-label={`Remove ${weekdayLabel(weekday, 'long')} peak window ${position + 1}`}
                    title="Remove peak window"
                  >
                    ×
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="btn btn-ghost btn-small add-window-btn"
                onClick={() => addRule(weekday)}
              >
                + Add peak window
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface PeakPricePayload {
  weekday: number;
  startsAt: string;
  endsAt: string;
  priceMinor: number;
}

export function peakDraftsToPayload(
  rules: PeakRuleDraft[],
): { ok: true; rules: PeakPricePayload[] } | { ok: false; message: string } {
  const payload: PeakPricePayload[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!;
    const priceMinor = rupeesToPaise(rule.priceRupees);
    if (priceMinor === null) {
      return {
        ok: false,
        message: `Enter a valid peak price in rupees for ${weekdayLabel(rule.weekday, 'long')} (between ₹0.01 and ₹1,00,000).`,
      };
    }
    payload.push({
      weekday: rule.weekday,
      startsAt: rule.startsAt.trim(),
      endsAt: rule.endsAt.trim(),
      priceMinor,
    });
  }
  return { ok: true, rules: payload };
}
