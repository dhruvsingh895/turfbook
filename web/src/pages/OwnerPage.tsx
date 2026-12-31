import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth';
import { Alert, EmptyState, Loading, StatusBadge } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { formatDateTime, formatMoney, titleCase } from '../lib/format';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import type { OwnerApplicationDto, TurfDto } from '../types';

function OwnerApplicationForm({ onSubmitted }: { onSubmitted: () => void }) {
  const [businessName, setBusinessName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api<OwnerApplicationDto>('/owner-applications', {
        method: 'POST',
        body: {
          businessName: businessName.trim(),
          contactPhone: contactPhone.trim(),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      setBusinessName('');
      setContactPhone('');
      setNote('');
      onSubmitted();
    } catch (err) {
      setError(errorMessage(err, 'Could not submit your application.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="panel form-section" onSubmit={handleSubmit}>
      <h2>Apply to become an owner</h2>
      <p className="muted">
        Tell us about your venue. An admin reviews every application; approval upgrades your
        account to an owner so you can add and publish turfs.
      </p>
      {error && <Alert variant="error">{error}</Alert>}
      <div className="field">
        <label htmlFor="apply-business">Business name</label>
        <input
          id="apply-business"
          type="text"
          value={businessName}
          onChange={(event) => setBusinessName(event.target.value)}
          required
          minLength={2}
          maxLength={120}
          placeholder="Asha Sports"
        />
      </div>
      <div className="field">
        <label htmlFor="apply-phone">Contact phone</label>
        <input
          id="apply-phone"
          type="tel"
          value={contactPhone}
          onChange={(event) => setContactPhone(event.target.value)}
          required
          minLength={5}
          maxLength={30}
          placeholder="+91 90000 00001"
        />
        <small className="muted">Include the country code; 7 to 15 digits.</small>
      </div>
      <div className="field">
        <label htmlFor="apply-note">Note for the reviewer (optional)</label>
        <textarea
          id="apply-note"
          rows={3}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          maxLength={1000}
          placeholder="Two turfs in Kothrud, floodlit, open 6 am to 11 pm."
        />
      </div>
      <button type="submit" className="btn btn-primary" disabled={submitting}>
        {submitting ? 'Submitting application…' : 'Submit application'}
      </button>
    </form>
  );
}

export function OwnerPage() {
  useDocumentTitle('Owner studio');
  const { user, ownerApplication, refresh } = useAuth();
  const [refreshing, setRefreshing] = useState(true);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const [turfs, setTurfs] = useState<TurfDto[]>([]);
  const [turfsLoading, setTurfsLoading] = useState(false);
  const [turfsError, setTurfsError] = useState<string | null>(null);

  const refreshSession = useCallback(async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      await refresh();
    } catch (error) {
      setRefreshError(errorMessage(error, 'Could not refresh your account status.'));
    } finally {
      setRefreshing(false);
    }
  }, [refresh]);

  const loadTurfs = useCallback(async () => {
    setTurfsLoading(true);
    setTurfsError(null);
    try {
      const result = await api<TurfDto[]>('/owner/turfs');
      setTurfs(result.data);
    } catch (error) {
      setTurfsError(errorMessage(error, 'Could not load your turfs.'));
      setTurfs([]);
    } finally {
      setTurfsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  const role = user?.role;
  useEffect(() => {
    if (role === 'OWNER') void loadTurfs();
  }, [role, loadTurfs]);

  if (!user) return null;

  const isOwner = user.role === 'OWNER';
  const isAdmin = user.role === 'ADMIN';

  return (
    <div className="container page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Owner studio</p>
          <h1>
            {isOwner ? 'Your turfs' : isAdmin ? 'Owner tools' : 'Become a turf owner'}
          </h1>
          <p className="muted">
            {isOwner
              ? 'Set up schedules and pricing, block dates and look after bookings.'
              : isAdmin
                ? 'Admin accounts review owner applications and do not manage turfs directly.'
                : 'Apply for an owner account to list your venue on TurfBook.'}
          </p>
        </div>
        <div className="heading-actions">
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => void refreshSession()}
            disabled={refreshing}
          >
            {refreshing ? 'Checking status…' : 'Refresh status'}
          </button>
          {isOwner && (
            <Link to="/owner/turfs/new" className="btn btn-primary">
              + Add a turf
            </Link>
          )}
        </div>
      </div>

      {refreshError && <Alert variant="error">{refreshError}</Alert>}

      {isAdmin && (
        <div className="panel center-panel">
          <h2>Looking for owner approvals?</h2>
          <p className="muted">
            Use the admin console to approve or reject owner applications and review the audit
            log.
          </p>
          <Link to="/admin" className="btn btn-primary">
            Open admin console
          </Link>
        </div>
      )}

      {!isOwner && !isAdmin && (
        <div className="owner-apply-layout">
          <div>
            {ownerApplication?.status === 'PENDING' && (
              <div className="panel status-card">
                <div className="status-card-head">
                  <div>
                    <p className="eyebrow">Application received</p>
                    <h2>Under review</h2>
                  </div>
                  <StatusBadge status="PENDING" />
                </div>
                <dl className="detail-list compact">
                  <div>
                    <dt>Business</dt>
                    <dd>{ownerApplication.businessName}</dd>
                  </div>
                  <div>
                    <dt>Contact phone</dt>
                    <dd>{ownerApplication.contactPhone}</dd>
                  </div>
                  {ownerApplication.note && (
                    <div>
                      <dt>Note</dt>
                      <dd>{ownerApplication.note}</dd>
                    </div>
                  )}
                  <div>
                    <dt>Submitted</dt>
                    <dd>{formatDateTime(ownerApplication.createdAt, 'UTC')} UTC</dd>
                  </div>
                </dl>
                <Alert variant="info">
                  An admin will review your application. Once approved, your role changes to
                  OWNER — press <strong>Refresh status</strong> (or sign in again) to open the
                  owner studio.
                </Alert>
              </div>
            )}

            {ownerApplication?.status === 'REJECTED' && (
              <div className="status-card-gap">
                <Alert variant="warning">
                  <strong>Previous application rejected.</strong>{' '}
                  {ownerApplication.rejectionReason ??
                    'The reviewer did not leave a reason.'}{' '}
                  You can update your details and apply again below.
                </Alert>
              </div>
            )}

            {ownerApplication?.status === 'APPROVED' && (
              <div className="status-card-gap">
                <Alert variant="info">
                  Your application was approved. Press <strong>Refresh status</strong> to load
                  your owner tools.
                </Alert>
              </div>
            )}

            {(!ownerApplication ||
              ownerApplication.status === 'REJECTED' ||
              ownerApplication.status === 'APPROVED') && (
              <OwnerApplicationForm onSubmitted={() => void refreshSession()} />
            )}
          </div>

          <aside className="owner-apply-aside">
            <div className="panel info-panel">
              <h2>How owner onboarding works</h2>
              <ol className="steps-list">
                <li>
                  <strong>Apply</strong>
                  <span className="muted small">Tell us your business name and contact number.</span>
                </li>
                <li>
                  <strong>Admin review</strong>
                  <span className="muted small">
                    An admin approves or rejects the application with a reason.
                  </span>
                </li>
                <li>
                  <strong>Set up your turf</strong>
                  <span className="muted small">
                    Add opening hours, slot length, base price and optional peak pricing.
                  </span>
                </li>
                <li>
                  <strong>Publish</strong>
                  <span className="muted small">
                    Active turfs appear in search and start taking live bookings.
                  </span>
                </li>
              </ol>
            </div>
          </aside>
        </div>
      )}

      {isOwner && (
        <>
          <h2 className="sr-only">Your turfs</h2>
          {turfsLoading && <Loading label="Loading your turfs…" />}
          {turfsError && (
            <Alert variant="error">
              {turfsError}{' '}
              <button
                type="button"
                className="link-button"
                onClick={() => void loadTurfs()}
              >
                Retry
              </button>
            </Alert>
          )}
          {!turfsLoading && !turfsError && turfs.length === 0 && (
            <EmptyState
              title="No turfs yet"
              action={
                <Link to="/owner/turfs/new" className="btn btn-primary">
                  Create your first turf
                </Link>
              }
            >
              Add a venue, set its weekly hours and pricing, then publish it for players to
              book.
            </EmptyState>
          )}
          {!turfsLoading && !turfsError && turfs.length > 0 && (
            <div className="owner-turf-grid">
              {turfs.map((turf) => (
                <article key={turf.id} className="panel owner-turf-card">
                  <div className="owner-turf-head">
                    <div>
                      <h3>{turf.name}</h3>
                      <p className="muted small">
                        {turf.city} · {turf.timezone}
                      </p>
                    </div>
                    <StatusBadge status={turf.status} />
                  </div>
                  <div className="chip-row">
                    {turf.sports.map((sport) => (
                      <span key={sport} className="chip">
                        {titleCase(sport)}
                      </span>
                    ))}
                  </div>
                  <dl className="owner-facts">
                    <div>
                      <dt>Base price</dt>
                      <dd>{formatMoney(turf.basePriceMinor)} / slot</dd>
                    </div>
                    <div>
                      <dt>Slot</dt>
                      <dd>{turf.slotMinutes} min</dd>
                    </div>
                    <div>
                      <dt>Cutoff</dt>
                      <dd>{turf.cancellationCutoffHours} h</dd>
                    </div>
                    <div>
                      <dt>Schedule</dt>
                      <dd>
                        {turf.openingHours.length} window
                        {turf.openingHours.length === 1 ? '' : 's'} · {turf.peakPrices.length}{' '}
                        peak
                      </dd>
                    </div>
                  </dl>
                  {turf.status === 'DRAFT' && (
                    <p className="muted small">Draft — publish it to appear in public search.</p>
                  )}
                  {turf.status === 'INACTIVE' && (
                    <p className="muted small">
                      Inactive — hidden from search; existing bookings remain valid.
                    </p>
                  )}
                  <div className="card-actions">
                    <Link to={`/owner/turfs/${turf.id}`} className="btn btn-primary">
                      Manage turf
                    </Link>
                    {turf.status === 'ACTIVE' && (
                      <Link to={`/turfs/${turf.id}`} className="btn btn-ghost">
                        Public page
                      </Link>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
