import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Alert, EmptyState, Loading, Pagination } from '../components/ui';
import { api, buildQuery, errorMessage } from '../lib/api';
import { formatMoney, SPORTS, titleCase } from '../lib/format';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import type { PaginationDto, PublicTurfListItemDto } from '../types';

const PAGE_SIZE = 12;

function filterKey(q: string, city: string, sport: string): string {
  return JSON.stringify([q, city, sport]);
}

export function BrowsePage() {
  useDocumentTitle('Find sports turfs');
  const [searchParams, setSearchParams] = useSearchParams();
  const qParam = searchParams.get('q') ?? '';
  const cityParam = searchParams.get('city') ?? '';
  const sportParam = searchParams.get('sport') ?? '';
  const pageParam = Number(searchParams.get('page') ?? '1') || 1;

  const [q, setQ] = useState(qParam);
  const [city, setCity] = useState(cityParam);
  const [sport, setSport] = useState(sportParam);
  const [turfs, setTurfs] = useState<PublicTurfListItemDto[]>([]);
  const [pagination, setPagination] = useState<PaginationDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filter params this form applied itself. React Router commits navigations
  // in a transition, so the URL can catch up after the user has already typed
  // the next query; that commit must not overwrite the draft inputs.
  const selfAppliedKey = useRef<string | null>(null);
  const appliedKey = filterKey(qParam, cityParam, sportParam);

  useEffect(() => {
    if (selfAppliedKey.current === appliedKey) {
      selfAppliedKey.current = null;
      return;
    }
    selfAppliedKey.current = null;
    setQ(qParam);
    setCity(cityParam);
    setSport(sportParam);
  }, [appliedKey, qParam, cityParam, sportParam]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api<PublicTurfListItemDto[]>(
      `/turfs${buildQuery({
        q: qParam,
        city: cityParam,
        sport: sportParam,
        page: pageParam,
        limit: PAGE_SIZE,
      })}`,
      { signal: controller.signal },
    )
      .then((result) => {
        setTurfs(result.data);
        setPagination(result.pagination ?? null);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(errorMessage(err, 'Could not load turfs.'));
        setTurfs([]);
        setPagination(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [qParam, cityParam, sportParam, pageParam]);

  function applyFilters(event: FormEvent) {
    event.preventDefault();
    const trimmedQ = q.trim();
    const trimmedCity = city.trim();
    const next = new URLSearchParams();
    if (trimmedQ) next.set('q', trimmedQ);
    if (trimmedCity) next.set('city', trimmedCity);
    if (sport) next.set('sport', sport);
    setQ(trimmedQ);
    setCity(trimmedCity);
    selfAppliedKey.current = filterKey(trimmedQ, trimmedCity, sport);
    setSearchParams(next);
  }

  function clearFilters() {
    selfAppliedKey.current = filterKey('', '', '');
    setQ('');
    setCity('');
    setSport('');
    setSearchParams(new URLSearchParams());
  }

  function goToPage(page: number) {
    const next = new URLSearchParams(searchParams);
    if (page <= 1) next.delete('page');
    else next.set('page', String(page));
    setSearchParams(next);
  }

  const hasFilters = Boolean(qParam || cityParam || sportParam);

  return (
    <>
      <section className="hero">
        <div className="container hero-inner">
          <div className="hero-copy">
            <p className="eyebrow eyebrow-light">Local sports, one tap away</p>
            <h1>
              Find your next game.
              <br />
              Book the turf in minutes.
            </h1>
            <p className="hero-sub">
              Search verified local turfs, see real-time slot availability and lock in your
              game with a secure online booking.
            </p>
          </div>

          <form className="search-card" onSubmit={applyFilters} aria-label="Search turfs">
            <div className="search-field search-field-wide">
              <label htmlFor="search-q">Search</label>
              <input
                id="search-q"
                type="search"
                placeholder="Turf name or city"
                value={q}
                onChange={(event) => setQ(event.target.value)}
                maxLength={100}
              />
            </div>
            <div className="search-field">
              <label htmlFor="search-city">City</label>
              <input
                id="search-city"
                type="text"
                placeholder="e.g. Pune"
                value={city}
                onChange={(event) => setCity(event.target.value)}
                maxLength={100}
              />
            </div>
            <div className="search-field">
              <label htmlFor="search-sport">Sport</label>
              <select
                id="search-sport"
                value={sport}
                onChange={(event) => setSport(event.target.value)}
              >
                <option value="">Any sport</option>
                {SPORTS.map((item) => (
                  <option key={item} value={item}>
                    {titleCase(item)}
                  </option>
                ))}
              </select>
            </div>
            <button type="submit" className="btn btn-primary search-submit">
              Search turfs
            </button>
          </form>
        </div>
      </section>

      <section className="container page">
        <div className="results-heading">
          <div>
            <p className="eyebrow">Browse</p>
            <h2>Turfs taking bookings</h2>
            <p className="muted">
              {pagination
                ? `${pagination.total} active ${pagination.total === 1 ? 'turf' : 'turfs'}`
                : 'Live availability from local venues'}
            </p>
          </div>
          {hasFilters && (
            <button type="button" className="btn btn-secondary btn-small" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>

        {error && <Alert variant="error">{error}</Alert>}
        {loading && <Loading label="Loading turfs…" />}

        {!loading && !error && turfs.length === 0 && (
          <EmptyState
            title="No turfs match those filters"
            action={
              hasFilters ? (
                <button type="button" className="btn btn-secondary" onClick={clearFilters}>
                  Clear filters
                </button>
              ) : undefined
            }
          >
            {hasFilters
              ? 'Try a different city, sport or search term.'
              : 'No turfs are published yet. Owners can publish a turf from the owner studio.'}
          </EmptyState>
        )}

        {!loading && !error && turfs.length > 0 && (
          <>
            <div className="turf-grid">
              {turfs.map((turf) => (
                <article key={turf.id} className="turf-card">
                  <div className="turf-card-top">
                    <span className="turf-pin" aria-hidden="true">
                      {turf.name.slice(0, 1).toUpperCase()}
                    </span>
                    <div>
                      <h3>{turf.name}</h3>
                      <p className="muted small">{turf.city}</p>
                    </div>
                  </div>
                  <div className="chip-row">
                    {turf.sports.map((item) => (
                      <span key={item} className="chip">
                        {titleCase(item)}
                      </span>
                    ))}
                  </div>
                  <dl className="turf-facts">
                    <div>
                      <dt>From</dt>
                      <dd>
                        <strong>{formatMoney(turf.basePriceMinor)}</strong>
                        <span className="muted"> / slot</span>
                      </dd>
                    </div>
                    <div>
                      <dt>Slot length</dt>
                      <dd>{turf.slotMinutes} min</dd>
                    </div>
                    <div>
                      <dt>Free cancellation</dt>
                      <dd>
                        {turf.cancellationCutoffHours === 0
                          ? 'Anytime before start'
                          : `Until ${turf.cancellationCutoffHours}h before`}
                      </dd>
                    </div>
                  </dl>
                  <Link to={`/turfs/${turf.id}`} className="btn btn-primary btn-block">
                    View slots
                  </Link>
                </article>
              ))}
            </div>
            {pagination && (
              <Pagination
                page={pagination.page}
                totalPages={pagination.totalPages}
                total={pagination.total}
                onPage={goToPage}
              />
            )}
          </>
        )}
      </section>
    </>
  );
}
