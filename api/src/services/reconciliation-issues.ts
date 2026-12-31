import type { Queryable } from '../db/pool';

export type ReconciliationIssueType =
  | 'MISSING_LOCAL_PAYMENT'
  | 'PAYMENT_STATUS_MISMATCH'
  | 'MISSING_LOCAL_REFUND'
  | 'REFUND_STATUS_MISMATCH'
  | 'STALE_PENDING'
  | 'AMOUNT_MISMATCH'
  | 'REFUND_FAILED';

export interface OpenIssueInput {
  runId?: string | null;
  type: ReconciliationIssueType;
  providerRef: string;
  paymentId?: string | null;
  refundId?: string | null;
  details: Record<string, unknown>;
}

export interface OpenIssueResult {
  id: string;
  /** True when this call inserted a new OPEN issue rather than refreshing one. */
  inserted: boolean;
}

/**
 * Inserts an OPEN reconciliation issue, or refreshes the existing OPEN issue for
 * the same (type, provider_ref) thanks to the partial unique index. Safe to call
 * repeatedly from webhooks, workers, and reconciliation runs.
 */
export async function openReconciliationIssue(
  db: Queryable,
  input: OpenIssueInput,
): Promise<OpenIssueResult> {
  const result = await db.query<{ id: string; inserted: boolean }>(
    `INSERT INTO reconciliation_issues (run_id, type, provider_ref, payment_id, refund_id, details)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT (type, provider_ref) WHERE status = 'OPEN'
     DO UPDATE SET
       run_id = COALESCE(EXCLUDED.run_id, reconciliation_issues.run_id),
       payment_id = COALESCE(EXCLUDED.payment_id, reconciliation_issues.payment_id),
       refund_id = COALESCE(EXCLUDED.refund_id, reconciliation_issues.refund_id),
       details = EXCLUDED.details
     RETURNING id, (xmax = 0) AS inserted`,
    [
      input.runId ?? null,
      input.type,
      input.providerRef,
      input.paymentId ?? null,
      input.refundId ?? null,
      JSON.stringify(input.details),
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Reconciliation issue upsert returned no row');
  return { id: row.id, inserted: row.inserted };
}
