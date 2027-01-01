import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog } from '../components/Dialog';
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
import { api, ApiError, buildQuery, errorMessage } from '../lib/api';
import { formatDateTime, formatMoney, titleCase } from '../lib/format';
import { useDocumentTitle } from '../lib/useDocumentTitle';
import type {
  AdminOwnerApplicationDto,
  AuditLogItemDto,
  PaginationDto,
  ReconciliationIssueDto,
  ReconciliationRunDto,
  RefundDto,
} from '../types';

type AdminTab = 'applications' | 'reconciliation' | 'audit';

const ADMIN_TABS: Array<{ key: AdminTab; label: string }> = [
  { key: 'applications', label: 'Owner applications' },
  { key: 'reconciliation', label: 'Reconciliation' },
  { key: 'audit', label: 'Audit log' },
];

const RECON_ISSUE_PAGE_SIZE = 10;
const RECON_RUN_POLL_MS = 900;
const RECON_RUN_MAX_POLLS = 60;

const ISSUE_TYPE_LABEL: Record<ReconciliationIssueDto['type'], string> = {
  MISSING_LOCAL_PAYMENT: 'Missing local payment',
  PAYMENT_STATUS_MISMATCH: 'Payment status mismatch',
  MISSING_LOCAL_REFUND: 'Missing local refund',
  REFUND_STATUS_MISMATCH: 'Refund status mismatch',
  STALE_PENDING: 'Stale pending payment',
  AMOUNT_MISMATCH: 'Amount mismatch',
  REFUND_FAILED: 'Refund failed',
};

const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function ApplicationsSection() {
  const [statusFilter, setStatusFilter] = useState('PENDING');
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<AdminOwnerApplicationDto[]>([]);
  const [pagination, setPagination] = useState<PaginationDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [review, setReview] = useState<{
    application: AdminOwnerApplicationDto;
    action: 'approve' | 'reject';
  } | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [reviewError, setReviewError] = useState<string | null>(null);

  const loadApplications = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<AdminOwnerApplicationDto[]>(
        `/admin/owner-applications${buildQuery({
          status: statusFilter || undefined,
          page,
          limit: 10,
        })}`,
      );
      setItems(result.data);
      setPagination(result.pagination ?? null);
    } catch (err) {
      setError(errorMessage(err, 'Could not load owner applications.'));
      setItems([]);
      setPagination(null);
    } finally {
      setLoading(false);
    }
  }, [statusFilter, page]);

  useEffect(() => {
    void loadApplications();
  }, [loadApplications]);

  function openReview(
    application: AdminOwnerApplicationDto,
    action: 'approve' | 'reject',
  ) {
    if (busyId !== null) return;
    setReview({ application, action });
    setRejectReason('');
    setReviewError(null);
    setActionError(null);
    setNotice(null);
  }

  async function submitReview() {
    if (!review || busyId !== null) return;
    const { application, action } = review;
    const trimmedReason = rejectReason.trim();
    if (action === 'reject' && !trimmedReason) {
      setReviewError('A rejection reason is required.');
      document.getElementById('admin-reject-reason')?.focus();
      return;
    }
    setBusyId(application.id);
    setReviewError(null);
    setActionError(null);
    setNotice(null);
    try {
      if (action === 'approve') {
        await api(`/admin/owner-applications/${application.id}/approve`, {
          method: 'POST',
          body: {},
        });
        setNotice(
          `Approved ${application.businessName}. ${application.applicant.fullName} is now an OWNER and can open the owner studio.`,
        );
      } else {
        await api(`/admin/owner-applications/${application.id}/reject`, {
          method: 'POST',
          body: { reason: trimmedReason },
        });
        setNotice(
          `Rejected ${application.businessName}. ${application.applicant.fullName} can re-apply with updated details.`,
        );
      }
      await loadApplications();
      setReview(null);
    } catch (err) {
      setReviewError(
        errorMessage(
          err,
          action === 'approve'
            ? 'Could not approve the application.'
            : 'Could not reject the application.',
        ),
      );
    } finally {
      setBusyId(null);
    }
  }

  const reviewBusy = review !== null && busyId === review.application.id;

  return (
    <section className="form-stack-lg">
      <h2 className="sr-only">Owner applications</h2>
      <div className="toolbar panel">
        <div className="field field-inline">
          <label htmlFor="admin-app-status">Application status</label>
          <select
            id="admin-app-status"
            value={statusFilter}
            onChange={(event) => {
              setStatusFilter(event.target.value);
              setPage(1);
            }}
          >
            <option value="PENDING">Pending</option>
            <option value="APPROVED">Approved</option>
            <option value="REJECTED">Rejected</option>
            <option value="">All</option>
          </select>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => void loadApplications()}
          disabled={loading}
        >
          Refresh
        </button>
      </div>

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
      {loading && <Loading label="Loading owner applications…" />}

      {!loading && !error && items.length === 0 && (
        <EmptyState title="No applications in this view">
          Try another status filter. New owner applications from players appear here.
        </EmptyState>
      )}

      {!loading && !error && items.length > 0 && (
        <>
          <div className="admin-list">
            {items.map((application) => (
              <article key={application.id} className="panel admin-card">
                <div className="admin-card-head">
                  <div>
                    <h3>{application.businessName}</h3>
                    <p className="muted small">
                      {application.applicant.fullName} · {application.applicant.email}
                    </p>
                  </div>
                  <StatusBadge status={application.status} />
                </div>
                <dl className="detail-list compact">
                  <div>
                    <dt>Contact phone</dt>
                    <dd>{application.contactPhone}</dd>
                  </div>
                  <div>
                    <dt>Submitted</dt>
                    <dd>{formatDateTime(application.createdAt, localTimeZone)}</dd>
                  </div>
                  {application.note && (
                    <div>
                      <dt>Note</dt>
                      <dd>{application.note}</dd>
                    </div>
                  )}
                  {application.reviewedBy && (
                    <div>
                      <dt>Reviewed by</dt>
                      <dd>
                        {application.reviewedBy.fullName} ({application.reviewedBy.email})
                        {application.reviewedAt
                          ? ` · ${formatDateTime(application.reviewedAt, localTimeZone)}`
                          : ''}
                      </dd>
                    </div>
                  )}
                  {application.rejectionReason && (
                    <div>
                      <dt>Rejection reason</dt>
                      <dd>{application.rejectionReason}</dd>
                    </div>
                  )}
                </dl>
                {application.status === 'PENDING' && (
                  <div className="button-row">
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => openReview(application, 'approve')}
                      disabled={busyId !== null}
                    >
                      Approve as owner
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger-outline"
                      onClick={() => openReview(application, 'reject')}
                      disabled={busyId !== null}
                    >
                      Reject
                    </button>
                  </div>
                )}
              </article>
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

      {review && (
        <Dialog
          title={
            review.action === 'approve'
              ? 'Approve this owner application?'
              : 'Reject this owner application?'
          }
          description={
            review.action === 'approve'
              ? `${review.application.businessName} — ${review.application.applicant.fullName} (${review.application.applicant.email}) will be upgraded to an OWNER account and can open the owner studio.`
              : `${review.application.businessName} — ${review.application.applicant.fullName} (${review.application.applicant.email}) will stay a PLAYER and can re-apply with updated details.`
          }
          busy={reviewBusy}
          onClose={() => {
            if (!reviewBusy) setReview(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn btn-secondary"
                data-autofocus={review.action === 'approve' ? true : undefined}
                onClick={() => setReview(null)}
                disabled={reviewBusy}
              >
                Cancel
              </button>
              <button
                type="button"
                className={review.action === 'approve' ? 'btn btn-primary' : 'btn btn-danger'}
                onClick={() => void submitReview()}
                disabled={reviewBusy}
              >
                {reviewBusy
                  ? review.action === 'approve'
                    ? 'Approving…'
                    : 'Rejecting…'
                  : review.action === 'approve'
                    ? 'Approve as owner'
                    : 'Reject application'}
              </button>
            </>
          }
        >
          {review.action === 'reject' && (
            <div className="field">
              <label htmlFor="admin-reject-reason">Rejection reason (required)</label>
              <textarea
                id="admin-reject-reason"
                rows={3}
                value={rejectReason}
                onChange={(event) => setRejectReason(event.target.value)}
                maxLength={500}
                required
                aria-describedby="admin-reject-hint"
              />
              <small id="admin-reject-hint" className="muted">
                {rejectReason.trim().length}/500 characters. The applicant sees this reason.
              </small>
            </div>
          )}
          {reviewError && <Alert variant="error">{reviewError}</Alert>}
        </Dialog>
      )}
    </section>
  );
}

function AuditLogSection() {
  const [actionDraft, setActionDraft] = useState('');
  const [entityDraft, setEntityDraft] = useState('');
  const [appliedAction, setAppliedAction] = useState('');
  const [appliedEntity, setAppliedEntity] = useState('');
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<AuditLogItemDto[]>([]);
  const [pagination, setPagination] = useState<PaginationDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAudit = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<AuditLogItemDto[]>(
        `/admin/audit-logs${buildQuery({
          action: appliedAction || undefined,
          entityType: appliedEntity || undefined,
          page,
          limit: 15,
        })}`,
      );
      setItems(result.data);
      setPagination(result.pagination ?? null);
    } catch (err) {
      setError(errorMessage(err, 'Could not load the audit log.'));
      setItems([]);
      setPagination(null);
    } finally {
      setLoading(false);
    }
  }, [appliedAction, appliedEntity, page]);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  function applyFilter(event: FormEvent) {
    event.preventDefault();
    setPage(1);
    setAppliedAction(actionDraft.trim());
    setAppliedEntity(entityDraft.trim());
  }

  function clearFilter() {
    setActionDraft('');
    setEntityDraft('');
    setAppliedAction('');
    setAppliedEntity('');
    setPage(1);
  }

  return (
    <section className="form-stack-lg">
      <h2 className="sr-only">Audit log</h2>
      <form className="filter-form panel" onSubmit={applyFilter}>
        <div className="field">
          <label htmlFor="audit-action">Action (exact)</label>
          <input
            id="audit-action"
            type="text"
            value={actionDraft}
            onChange={(event) => setActionDraft(event.target.value)}
            maxLength={100}
            placeholder="e.g. owner_application.approved"
          />
        </div>
        <div className="field">
          <label htmlFor="audit-entity">Entity type</label>
          <input
            id="audit-entity"
            type="text"
            value={entityDraft}
            onChange={(event) => setEntityDraft(event.target.value)}
            maxLength={100}
            placeholder="e.g. booking"
          />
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
            onClick={() => void loadAudit()}
            disabled={loading}
          >
            Refresh
          </button>
        </div>
      </form>

      {error && <Alert variant="error">{error}</Alert>}
      {loading && <Loading label="Loading audit log…" />}
      {!loading && !error && items.length === 0 && (
        <EmptyState title="No audit rows in this view">
          Try clearing the action or entity filters.
        </EmptyState>
      )}
      {!loading && !error && items.length > 0 && (
        <>
          <div className="panel table-panel">
            <TableWrap label="Audit log entries">
              <table className="data-table audit-table">
                <caption className="sr-only">Audit log entries</caption>
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Actor</th>
                    <th scope="col">Action</th>
                    <th scope="col">Entity</th>
                    <th scope="col">Metadata</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id}>
                      <td className="small nowrap">
                        {formatDateTime(item.createdAt, localTimeZone)}
                        {item.ipAddress && (
                          <div className="muted mono">{item.ipAddress}</div>
                        )}
                      </td>
                      <td>
                        <strong>
                          {item.actor?.fullName ?? item.actor?.email ?? 'System'}
                        </strong>
                        <div className="muted small">
                          {item.actor?.email && item.actor.fullName ? `${item.actor.email} · ` : ''}
                          {item.actorRole ? titleCase(item.actorRole) : 'No actor'}
                        </div>
                      </td>
                      <td>
                        <code className="action-code">{item.action}</code>
                      </td>
                      <td>
                        <span>{item.entityType}</span>
                        {item.entityId && (
                          <div className="muted mono small" title={item.entityId}>
                            {item.entityId.slice(0, 8)}…
                          </div>
                        )}
                      </td>
                      <td>
                        {item.metadata === null || item.metadata === undefined ? (
                          <span className="muted">—</span>
                        ) : (
                          <details className="metadata-details">
                            <summary>Inspect</summary>
                            <pre>{JSON.stringify(item.metadata, null, 2)}</pre>
                          </details>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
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
    </section>
  );
}

function ReconciliationSection() {
  const [statusFilter, setStatusFilter] = useState('OPEN');
  const [page, setPage] = useState(1);
  const [refreshTick, setRefreshTick] = useState(0);
  const [issues, setIssues] = useState<ReconciliationIssueDto[]>([]);
  const [pagination, setPagination] = useState<PaginationDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [run, setRun] = useState<ReconciliationRunDto | null>(null);
  const [startingRun, setStartingRun] = useState(false);

  const [resolving, setResolving] = useState<{
    issue: ReconciliationIssueDto;
    status: 'RESOLVED' | 'IGNORED';
  } | null>(null);
  const [note, setNote] = useState('');
  const [resolveBusy, setResolveBusy] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryTarget, setRetryTarget] = useState<ReconciliationIssueDto | null>(null);
  const resolveTriggerRef = useRef<HTMLButtonElement | null>(null);
  const wasResolvingRef = useRef(false);

  // The inline resolve/ignore form replaces the action buttons; focus its note
  // field when opened and return focus to the trigger when it closes.
  useEffect(() => {
    if (resolving) {
      wasResolvingRef.current = true;
      const field = document.getElementById(`recon-note-${resolving.issue.id}`);
      field?.focus();
    } else if (wasResolvingRef.current) {
      wasResolvingRef.current = false;
      const trigger = resolveTriggerRef.current;
      if (trigger && document.contains(trigger) && !trigger.disabled) trigger.focus();
      else document.getElementById('main-content')?.focus({ preventScroll: true });
    }
  }, [resolving]);

  const triggerRefresh = useCallback(() => {
    setRefreshTick((tick) => tick + 1);
  }, []);

  const loadIssues = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<ReconciliationIssueDto[]>(
        `/admin/reconciliation/issues${buildQuery({
          status: statusFilter || undefined,
          page,
          limit: RECON_ISSUE_PAGE_SIZE,
        })}`,
      );
      setIssues(result.data);
      setPagination(result.pagination ?? null);
    } catch (err) {
      setError(errorMessage(err, 'Could not load reconciliation issues.'));
      setIssues([]);
      setPagination(null);
    } finally {
      setLoading(false);
    }
  }, [statusFilter, page, refreshTick]);

  useEffect(() => {
    void loadIssues();
  }, [loadIssues]);

  // Poll a newly started run until the background worker finishes it (or the
  // polling budget runs out; the run keeps going server-side either way).
  useEffect(() => {
    if (!activeRunId) return;
    let cancelled = false;
    let timer: number | undefined;
    let attempts = 0;

    const poll = async () => {
      if (cancelled) return;
      attempts += 1;
      try {
        const result = await api<ReconciliationRunDto>(
          `/admin/reconciliation/runs/${activeRunId}`,
        );
        if (cancelled) return;
        const next = result.data;
        setRun(next);
        if (next.status === 'RUNNING') {
          if (attempts >= RECON_RUN_MAX_POLLS) {
            setActiveRunId(null);
            setNotice(
              'The reconciliation run is still running in the background. Use Refresh to check for new issues in a moment.',
            );
            return;
          }
          timer = window.setTimeout(() => {
            void poll();
          }, RECON_RUN_POLL_MS);
          return;
        }
        setActiveRunId(null);
        if (next.status === 'COMPLETED') {
          setNotice(
            `Reconciliation run completed: checked ${next.paymentsChecked} payment${
              next.paymentsChecked === 1 ? '' : 's'
            } and ${next.refundsChecked} refund${
              next.refundsChecked === 1 ? '' : 's'
            }; touched ${next.issuesFound} issue${next.issuesFound === 1 ? '' : 's'}.`,
          );
        } else {
          setActionError(
            `Reconciliation run failed${next.errorMessage ? `: ${next.errorMessage}` : '.'}`,
          );
        }
        triggerRefresh();
      } catch (err) {
        if (cancelled) return;
        setActiveRunId(null);
        setActionError(errorMessage(err, 'Could not load the reconciliation run status.'));
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeRunId, triggerRefresh]);

  async function startRun() {
    if (startingRun || activeRunId) return;
    setStartingRun(true);
    setNotice(null);
    setActionError(null);
    try {
      const result = await api<{ runId: string; status: string }>(
        '/admin/reconciliation/runs',
        { method: 'POST' },
      );
      setRun(null);
      setActiveRunId(result.data.runId);
    } catch (err) {
      setActionError(errorMessage(err, 'Could not start a reconciliation run.'));
    } finally {
      setStartingRun(false);
    }
  }

  function beginResolve(
    issue: ReconciliationIssueDto,
    status: 'RESOLVED' | 'IGNORED',
    trigger: HTMLButtonElement,
  ) {
    resolveTriggerRef.current = trigger;
    setResolving({ issue, status });
    setNote('');
    setResolveError(null);
    setNotice(null);
    setActionError(null);
  }

  async function submitResolve(event: FormEvent) {
    event.preventDefault();
    if (!resolving || resolveBusy) return;
    setResolveBusy(true);
    setResolveError(null);
    const trimmedNote = note.trim();
    try {
      const result = await api<ReconciliationIssueDto>(
        `/admin/reconciliation/issues/${resolving.issue.id}`,
        {
          method: 'PATCH',
          body: {
            status: resolving.status,
            ...(trimmedNote ? { note: trimmedNote } : {}),
          },
        },
      );
      setNotice(
        `Issue ${ISSUE_TYPE_LABEL[result.data.type] ?? titleCase(result.data.type)} marked ${titleCase(
          result.data.status,
        )}.`,
      );
      // The refreshed list may remove this issue's actions, so focus the main
      // landmark instead of the trigger button that is about to unmount.
      resolveTriggerRef.current = null;
      setResolving(null);
      setNote('');
      triggerRefresh();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ALREADY_PROCESSED') {
        resolveTriggerRef.current = null;
        setResolving(null);
        setActionError(errorMessage(err, 'This issue was already closed.'));
        triggerRefresh();
      } else {
        setResolveError(errorMessage(err, 'Could not update this issue.'));
      }
    } finally {
      setResolveBusy(false);
    }
  }

  function openRetry(issue: ReconciliationIssueDto) {
    if (!issue.refundId || retryingId) return;
    setRetryTarget(issue);
    setNotice(null);
    setActionError(null);
  }

  async function confirmRetry() {
    if (!retryTarget || !retryTarget.refundId || retryingId) return;
    setRetryingId(retryTarget.id);
    setNotice(null);
    setActionError(null);
    try {
      const result = await api<RefundDto>(`/admin/refunds/${retryTarget.refundId}/retry`, {
        method: 'POST',
      });
      setNotice(
        `Retry queued: new refund ${result.data.id.slice(0, 8)}… for ${formatMoney(
          result.data.amountMinor,
        )} is ${titleCase(result.data.status)}. The refund worker will submit it on its next tick; the original failed refund stays in history.`,
      );
      triggerRefresh();
    } catch (err) {
      setActionError(errorMessage(err, 'Could not retry the failed refund.'));
      triggerRefresh();
    } finally {
      setRetryingId(null);
      setRetryTarget(null);
    }
  }

  const runInFlight = startingRun || activeRunId !== null;
  const retryBusy = retryTarget !== null && retryingId === retryTarget.id;

  return (
    <section className="form-stack-lg" data-testid="reconciliation-section">
      <div className="panel form-section">
        <div className="recon-run-head">
          <div>
            <h2>Gateway reconciliation</h2>
            <p className="muted">
              Check recent gateway payments and refunds against local records. A run covers the
              configured rolling window plus every non-terminal local payment, refund, and webhook
              event; the gateway is Razorpay test mode or the simulated demo gateway depending on
              server configuration.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void startRun()}
            disabled={runInFlight}
            data-testid="start-reconciliation-run"
          >
            {runInFlight ? 'Reconciliation running…' : 'Run reconciliation now'}
          </button>
        </div>

        <Alert variant="info">
          The API queues the run and the background reconciliation worker executes it; this page
          polls the run status and then refreshes the issue list. Gateway issues become open issues
          for review and never flip payments or refunds directly.
        </Alert>

        {activeRunId && !run && (
          <p className="muted small" data-testid="reconciliation-run-waiting">
            Run started — waiting for the background worker to pick it up…
          </p>
        )}

        {run && (
          <div className="recon-run-summary" data-testid="reconciliation-run-summary">
            <div className="admin-card-head">
              <div>
                <p className="eyebrow">Latest run</p>
                <h3>
                  <span className="mono">{run.id.slice(0, 8)}…</span> · {run.provider}
                </h3>
              </div>
              <StatusBadge status={run.status} />
            </div>
            <dl className="readonly-facts recon-facts">
              <div>
                <dt>Payments checked</dt>
                <dd>{run.paymentsChecked}</dd>
              </div>
              <div>
                <dt>Refunds checked</dt>
                <dd>{run.refundsChecked}</dd>
              </div>
              <div>
                <dt>Issues touched</dt>
                <dd>{run.issuesFound}</dd>
              </div>
              <div>
                <dt>Started</dt>
                <dd>{formatDateTime(run.startedAt, localTimeZone)}</dd>
              </div>
              <div>
                <dt>Finished</dt>
                <dd>
                  {run.finishedAt
                    ? formatDateTime(run.finishedAt, localTimeZone)
                    : run.status === 'RUNNING'
                      ? 'In progress…'
                      : '—'}
                </dd>
              </div>
              <div>
                <dt>Window</dt>
                <dd>
                  {formatDateTime(run.windowStart, localTimeZone)} –{' '}
                  {formatDateTime(run.windowEnd, localTimeZone)}
                </dd>
              </div>
            </dl>
            {run.errorMessage && <Alert variant="error">{run.errorMessage}</Alert>}
          </div>
        )}
      </div>

      <div className="toolbar panel">
        <div className="field field-inline">
          <label htmlFor="recon-status">Issue status</label>
          <select
            id="recon-status"
            value={statusFilter}
            onChange={(event) => {
              setStatusFilter(event.target.value);
              setPage(1);
              setResolving(null);
              setResolveError(null);
            }}
          >
            <option value="OPEN">Open</option>
            <option value="RESOLVED">Resolved</option>
            <option value="IGNORED">Ignored</option>
            <option value="">All</option>
          </select>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={triggerRefresh}
          disabled={loading}
        >
          Refresh
        </button>
      </div>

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
      {loading && <Loading label="Loading reconciliation issues…" />}

      {!loading && !error && issues.length === 0 && (
        <EmptyState title="No reconciliation issues in this view">
          Try another status filter. Failed refunds, missing local records, status mismatches, and
          amount mismatches opened by webhooks, workers, or reconciliation runs appear here.
        </EmptyState>
      )}

      {!loading && !error && issues.length > 0 && (
        <>
          <div className="admin-list" data-testid="reconciliation-issues">
            {issues.map((issue) => {
              const isOpen = issue.status === 'OPEN';
              const isResolving = resolving?.issue.id === issue.id;
              return (
                <article
                  key={issue.id}
                  className="panel admin-card recon-card"
                  data-issue-id={issue.id}
                  data-issue-type={issue.type}
                  data-issue-status={issue.status}
                >
                  <div className="admin-card-head">
                    <div>
                      <p className="eyebrow">Reconciliation issue</p>
                      <h3>{ISSUE_TYPE_LABEL[issue.type] ?? titleCase(issue.type)}</h3>
                      <p className="muted small">
                        <code>{issue.type}</code> · Opened{' '}
                        {formatDateTime(issue.createdAt, localTimeZone)}
                      </p>
                    </div>
                    <StatusBadge status={issue.status} />
                  </div>

                  <dl className="detail-list compact">
                    <div>
                      <dt>Provider reference</dt>
                      <dd className="mono small">{issue.providerRef}</dd>
                    </div>
                    {issue.paymentId && (
                      <div>
                        <dt>Payment ID</dt>
                        <dd className="mono small">{issue.paymentId}</dd>
                      </div>
                    )}
                    {issue.refundId && (
                      <div>
                        <dt>Refund ID</dt>
                        <dd className="mono small">{issue.refundId}</dd>
                      </div>
                    )}
                    {issue.runId && (
                      <div>
                        <dt>Latest run</dt>
                        <dd className="mono small">{issue.runId}</dd>
                      </div>
                    )}
                    {issue.note && (
                      <div>
                        <dt>Resolution note</dt>
                        <dd>{issue.note}</dd>
                      </div>
                    )}
                    {issue.resolvedAt && (
                      <div>
                        <dt>Closed</dt>
                        <dd>
                          {formatDateTime(issue.resolvedAt, localTimeZone)}
                          {issue.resolvedByUserId && (
                            <span className="muted small">
                              {' '}
                              · by <span className="mono">{issue.resolvedByUserId.slice(0, 8)}…</span>
                            </span>
                          )}
                        </dd>
                      </div>
                    )}
                  </dl>

                  <details className="metadata-details recon-details">
                    <summary>Inspect details</summary>
                    <pre>{JSON.stringify(issue.details, null, 2)}</pre>
                  </details>

                  {isResolving && resolving && (
                    <form
                      className="confirm-box recon-resolve-form"
                      onSubmit={submitResolve}
                      role="group"
                      aria-labelledby={`recon-resolve-title-${issue.id}`}
                    >
                      <h3 id={`recon-resolve-title-${issue.id}`}>
                        {resolving.status === 'RESOLVED'
                          ? 'Resolve this issue'
                          : 'Ignore this issue'}
                      </h3>
                      <p className="muted small">
                        {resolving.status === 'RESOLVED'
                          ? 'Mark it resolved once the underlying payment or refund record has been fixed or confirmed in the gateway.'
                          : 'Ignore it when no action is needed, for example a known test-mode or demo artifact. It stays visible in the audit trail.'}
                      </p>
                      <div className="field">
                        <label htmlFor={`recon-note-${issue.id}`}>
                          Note (optional, max 1,000 characters)
                        </label>
                        <textarea
                          id={`recon-note-${issue.id}`}
                          rows={2}
                          value={note}
                          onChange={(event) => setNote(event.target.value)}
                          maxLength={1000}
                          placeholder="e.g. Retried refund; matched in gateway records"
                        />
                      </div>
                      {resolveError && <Alert variant="error">{resolveError}</Alert>}
                      <div className="button-row">
                        <button
                          type="submit"
                          className="btn btn-primary btn-small"
                          disabled={resolveBusy}
                          data-testid="confirm-resolve-issue"
                        >
                          {resolveBusy
                            ? 'Saving…'
                            : resolving.status === 'RESOLVED'
                              ? 'Confirm resolve'
                              : 'Confirm ignore'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => {
                            setResolving(null);
                            setNote('');
                            setResolveError(null);
                          }}
                          disabled={resolveBusy}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}

                  {isOpen && (
                    <div className="button-row recon-actions" hidden={isResolving}>
                      {issue.type === 'REFUND_FAILED' && issue.refundId && (
                        <button
                          type="button"
                          className="btn btn-primary btn-small"
                          onClick={() => openRetry(issue)}
                          disabled={retryingId !== null}
                          data-testid="retry-failed-refund"
                        >
                          {retryingId === issue.id
                            ? 'Queueing retry…'
                            : 'Retry failed refund'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        onClick={(event) =>
                          beginResolve(issue, 'RESOLVED', event.currentTarget)
                        }
                        disabled={resolveBusy}
                        data-testid="resolve-issue"
                      >
                        Resolve…
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-small"
                        onClick={(event) =>
                          beginResolve(issue, 'IGNORED', event.currentTarget)
                        }
                        disabled={resolveBusy}
                        data-testid="ignore-issue"
                      >
                        Ignore…
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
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

      {retryTarget && (
        <Dialog
          title="Retry this failed refund?"
          description={`A new PENDING refund is created for the same payment, amount, and reason. The refund worker submits it on its next tick; the original FAILED refund stays in history.`}
          busy={retryBusy}
          onClose={() => {
            if (!retryBusy) setRetryTarget(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn btn-secondary"
                data-autofocus
                onClick={() => setRetryTarget(null)}
                disabled={retryBusy}
              >
                Keep failed refund
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void confirmRetry()}
                disabled={retryBusy}
              >
                {retryBusy ? 'Queueing retry…' : 'Retry refund'}
              </button>
            </>
          }
        />
      )}
    </section>
  );
}

export function AdminPage() {
  useDocumentTitle('Admin console');
  const [tab, setTab] = useState<AdminTab>('applications');

  return (
    <div className="container page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Admin console</p>
          <h1>Approvals, reconciliation &amp; audit</h1>
          <p className="muted">
            Review owner applications, work through payment reconciliation issues (including
            failed refund retries), and inspect the append-only record of actions taken in
            TurfBook.
          </p>
        </div>
      </div>

      <TabList<AdminTab>
        tabs={ADMIN_TABS}
        active={tab}
        onChange={setTab}
        idPrefix="admin"
        ariaLabel="Admin sections"
        className="tabs tab-bar panel"
      />

      <TabPanel key={tab} idPrefix="admin" tabKey={tab}>
        {tab === 'applications' && <ApplicationsSection />}
        {tab === 'reconciliation' && <ReconciliationSection />}
        {tab === 'audit' && <AuditLogSection />}
      </TabPanel>
    </div>
  );
}
