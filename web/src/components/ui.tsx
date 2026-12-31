import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { titleCase } from '../lib/format';

export function Alert({
  variant = 'error',
  children,
  onDismiss,
  id,
}: {
  variant?: 'error' | 'success' | 'info' | 'warning';
  children: ReactNode;
  onDismiss?: () => void;
  id?: string;
}) {
  return (
    <div
      id={id}
      className={`alert alert-${variant}`}
      role={variant === 'error' ? 'alert' : 'status'}
    >
      <div className="alert-body">{children}</div>
      {onDismiss && (
        <button type="button" className="alert-close" onClick={onDismiss} aria-label="Dismiss message">
          <span aria-hidden="true">×</span>
        </button>
      )}
    </div>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="loading-state" role="status">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <h2>{title}</h2>
      {children && <p>{children}</p>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`badge badge-${status.toLowerCase()}`}>{titleCase(status)}</span>
  );
}

export function Pagination({
  page,
  totalPages,
  total,
  onPage,
}: {
  page: number;
  totalPages: number;
  total: number;
  onPage: (page: number) => void;
}) {
  if (totalPages <= 1) {
    return total > 0 ? <p className="muted small pagination-summary">{total} total</p> : null;
  }
  return (
    <nav className="pagination" aria-label="Pagination">
      <button
        type="button"
        className="btn btn-secondary btn-small"
        disabled={page <= 1}
        onClick={() => onPage(page - 1)}
        aria-label="Previous page"
      >
        <span aria-hidden="true">←</span> Previous
      </button>
      <span className="muted small">
        Page {page} of {totalPages} · {total} total
      </span>
      <button
        type="button"
        className="btn btn-secondary btn-small"
        disabled={page >= totalPages}
        onClick={() => onPage(page + 1)}
        aria-label="Next page"
      >
        Next <span aria-hidden="true">→</span>
      </button>
    </nav>
  );
}

export function SectionHeader({
  title,
  titleId,
  description,
  action,
}: {
  title: string;
  titleId?: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="section-header">
      <div>
        <h2 id={titleId}>{title}</h2>
        {description && <p className="muted">{description}</p>}
      </div>
      {action && <div className="section-action">{action}</div>}
    </div>
  );
}

export interface TabItem<K extends string> {
  key: K;
  label: string;
}

/**
 * WAI-ARIA tab list with roving tabindex and arrow/Home/End keyboard support.
 * Panels are rendered by the page with matching id/labelledby via `TabPanel`.
 */
export function TabList<K extends string>({
  tabs,
  active,
  onChange,
  idPrefix,
  ariaLabel,
  className = 'tabs',
}: {
  tabs: ReadonlyArray<TabItem<K>>;
  active: K;
  onChange: (key: K) => void;
  idPrefix: string;
  ariaLabel: string;
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabs.length - 1;
    if (nextIndex < 0) return;
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    event.preventDefault();
    onChange(nextTab.key);
    refs.current[nextIndex]?.focus();
  }

  return (
    <div className={className} role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab, index) => {
        const selected = tab.key === active;
        return (
          <button
            key={tab.key}
            ref={(node) => {
              refs.current[index] = node;
            }}
            id={`${idPrefix}-tab-${tab.key}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={selected ? `${idPrefix}-panel-${tab.key}` : undefined}
            tabIndex={selected ? 0 : -1}
            className={`tab${selected ? ' active' : ''}`}
            onClick={() => onChange(tab.key)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({
  idPrefix,
  tabKey,
  children,
}: {
  idPrefix: string;
  tabKey: string;
  children: ReactNode;
}) {
  return (
    <div
      id={`${idPrefix}-panel-${tabKey}`}
      className="tab-panel"
      role="tabpanel"
      aria-labelledby={`${idPrefix}-tab-${tabKey}`}
    >
      {children}
    </div>
  );
}

/**
 * Horizontally scrollable table region that is keyboard-focusable and labelled,
 * with a small-screen swipe hint for touch users. Arrow keys scroll the region
 * directly when the region itself has focus (desktop browsers do not reliably
 * scroll an overflow container from the arrow keys alone).
 */
export function TableWrap({ label, children }: { label: string; children: ReactNode }) {
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return;
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const region = event.currentTarget;
    const maxScroll = region.scrollWidth - region.clientWidth;
    if (maxScroll <= 0) return;
    event.preventDefault();
    const step = Math.max(48, Math.round(region.clientWidth * 0.6));
    const delta = event.key === 'ArrowRight' ? step : -step;
    region.scrollLeft = Math.max(0, Math.min(maxScroll, region.scrollLeft + delta));
  }

  return (
    <>
      <p className="table-scroll-hint muted small" aria-hidden="true">
        Swipe or use the arrow keys to see all columns.
      </p>
      <div
        className="table-wrap"
        role="region"
        aria-label={label}
        tabIndex={0}
        onKeyDown={handleKeyDown}
      >
        {children}
      </div>
    </>
  );
}
