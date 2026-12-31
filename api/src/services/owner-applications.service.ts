import type { Pool } from 'pg';
import type { AuthUser, OwnerApplicationDto, PaginationDto, UserRole } from '../domain/types';
import { isPgError } from '../db/errors';
import { withTransaction } from '../db/pool';
import { AppError } from '../http/errors';
import type { ListOwnerApplicationsQuery, OwnerApplicationInput } from '../http/schemas';
import { writeAudit } from './audit';
import { enqueueOutbox } from './outbox';
import { toOwnerApplicationDto, type OwnerApplicationRow } from './owner-application-dto';
import type { UserRow } from './users';

export interface AdminOwnerApplicationDto extends OwnerApplicationDto {
  applicant: { id: string; email: string; fullName: string };
  reviewedBy: { id: string; email: string; fullName: string } | null;
}

interface AdminApplicationRow extends OwnerApplicationRow {
  applicant_email: string;
  applicant_full_name: string;
  reviewer_email: string | null;
  reviewer_full_name: string | null;
}

function toAdminApplicationDto(row: AdminApplicationRow): AdminOwnerApplicationDto {
  return {
    ...toOwnerApplicationDto(row),
    applicant: { id: row.user_id, email: row.applicant_email, fullName: row.applicant_full_name },
    reviewedBy:
      row.reviewed_by_user_id && row.reviewer_email !== null
        ? { id: row.reviewed_by_user_id, email: row.reviewer_email, fullName: row.reviewer_full_name ?? '' }
        : null,
  };
}

export interface SubmitApplicationParams {
  userId: string;
  input: OwnerApplicationInput;
  ipAddress: string | null;
  userAgent: string | null;
}

export async function submitOwnerApplication(
  pool: Pool,
  params: SubmitApplicationParams,
): Promise<OwnerApplicationDto> {
  const { userId, input, ipAddress, userAgent } = params;
  try {
    return await withTransaction(pool, async (client) => {
      // Lock the user row: serializes concurrent submissions and races with admin approval.
      const userResult = await client.query<{ id: string; role: UserRole }>(
        'SELECT id, role FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const user = userResult.rows[0];
      if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
      if (user.role !== 'PLAYER') {
        throw new AppError(409, 'ROLE_NOT_ELIGIBLE', 'Only player accounts can apply to become an owner.');
      }

      const pending = await client.query(
        `SELECT 1 FROM owner_applications WHERE user_id = $1 AND status = 'PENDING'`,
        [userId],
      );
      if ((pending.rowCount ?? 0) > 0) {
        throw new AppError(409, 'APPLICATION_PENDING', 'You already have a pending owner application.');
      }

      const note = input.note && input.note.length > 0 ? input.note : null;
      const inserted = await client.query<OwnerApplicationRow>(
        `INSERT INTO owner_applications (user_id, business_name, contact_phone, note)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [userId, input.businessName, input.contactPhone, note],
      );
      const row = inserted.rows[0];
      if (!row) throw new Error('Owner application insert returned no row');

      await writeAudit(client, {
        actorUserId: userId,
        actorRole: user.role,
        action: 'owner_application.submitted',
        entityType: 'owner_application',
        entityId: row.id,
        metadata: { businessName: row.business_name },
        ipAddress,
        userAgent,
      });
      return toOwnerApplicationDto(row);
    });
  } catch (error) {
    if (isPgError(error, '23505', 'owner_applications_one_pending_per_user')) {
      throw new AppError(409, 'APPLICATION_PENDING', 'You already have a pending owner application.');
    }
    throw error;
  }
}

export async function listOwnApplications(pool: Pool, userId: string): Promise<OwnerApplicationDto[]> {
  const result = await pool.query<OwnerApplicationRow>(
    `SELECT * FROM owner_applications
      WHERE user_id = $1
      ORDER BY created_at DESC, id DESC`,
    [userId],
  );
  return result.rows.map(toOwnerApplicationDto);
}

export async function listApplicationsForAdmin(
  pool: Pool,
  query: ListOwnerApplicationsQuery,
): Promise<{ items: AdminOwnerApplicationDto[]; pagination: PaginationDto }> {
  const { status, page, limit } = query;
  const offset = (page - 1) * limit;

  const where = status ? 'WHERE oa.status = $1::owner_application_status' : '';
  const countParams = status ? [status] : [];
  const countResult = await pool.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM owner_applications oa ${where}`,
    countParams,
  );
  const total = Number(countResult.rows[0]?.total ?? 0);

  const limitPlaceholder = status ? '$2' : '$1';
  const offsetPlaceholder = status ? '$3' : '$2';
  const listParams = status ? [status, limit, offset] : [limit, offset];
  const listResult = await pool.query<AdminApplicationRow>(
    `SELECT oa.*,
            u.email AS applicant_email,
            u.full_name AS applicant_full_name,
            r.email AS reviewer_email,
            r.full_name AS reviewer_full_name
       FROM owner_applications oa
       JOIN users u ON u.id = oa.user_id
       LEFT JOIN users r ON r.id = oa.reviewed_by_user_id
       ${where}
      ORDER BY oa.created_at DESC, oa.id DESC
      LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
    listParams,
  );

  return {
    items: listResult.rows.map(toAdminApplicationDto),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

export interface DecideApplicationParams {
  applicationId: string;
  decision: 'APPROVED' | 'REJECTED';
  note?: string;
  reason?: string;
  actor: AuthUser;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface DecideApplicationResult {
  application: AdminOwnerApplicationDto;
  user: { id: string; email: string; role: UserRole };
}

export async function decideApplication(
  pool: Pool,
  params: DecideApplicationParams,
): Promise<DecideApplicationResult> {
  const { applicationId, decision, actor, ipAddress, userAgent } = params;
  const reason = params.reason?.trim() ?? '';
  if (decision === 'REJECTED' && reason.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed.', {
      details: { fields: [{ path: 'reason', message: 'Rejection reason is required.' }] },
    });
  }
  const note = params.note?.trim();

  return withTransaction(pool, async (client) => {
    // Lock order: application row, then user row. Submissions lock the user row first
    // but never lock an existing application row, so this order cannot deadlock.
    const appResult = await client.query<OwnerApplicationRow>(
      'SELECT * FROM owner_applications WHERE id = $1 FOR UPDATE',
      [applicationId],
    );
    const application = appResult.rows[0];
    if (!application) throw new AppError(404, 'NOT_FOUND', 'Owner application not found.');
    if (application.status !== 'PENDING') {
      throw new AppError(409, 'ALREADY_PROCESSED', 'This owner application has already been reviewed.');
    }

    const userResult = await client.query<UserRow>('SELECT * FROM users WHERE id = $1 FOR UPDATE', [
      application.user_id,
    ]);
    const applicant = userResult.rows[0];
    if (!applicant) throw new AppError(404, 'NOT_FOUND', 'Applicant not found.');

    const auditBase = {
      actorUserId: actor.id,
      actorRole: actor.role,
      entityType: 'owner_application',
      entityId: application.id,
      ipAddress,
      userAgent,
    };

    let updatedUser: { id: string; email: string; role: UserRole };

    if (decision === 'APPROVED') {
      if (applicant.role !== 'PLAYER') {
        throw new AppError(409, 'ALREADY_OWNER', 'The applicant already has an owner or admin role.');
      }

      await client.query(
        `UPDATE owner_applications
            SET status = 'APPROVED', reviewed_by_user_id = $2, reviewed_at = now(), rejection_reason = NULL
          WHERE id = $1`,
        [application.id, actor.id],
      );
      const promoted = await client.query<UserRow>(
        `UPDATE users SET role = 'OWNER' WHERE id = $1 RETURNING *`,
        [applicant.id],
      );
      const promotedRow = promoted.rows[0];
      if (!promotedRow) throw new Error('User update returned no row');
      updatedUser = { id: promotedRow.id, email: promotedRow.email, role: promotedRow.role };

      await writeAudit(client, {
        ...auditBase,
        action: 'owner_application.approved',
        metadata: {
          applicantUserId: applicant.id,
          businessName: application.business_name,
          ...(note ? { note } : {}),
        },
      });
      await writeAudit(client, {
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'user.role_changed',
        entityType: 'user',
        entityId: applicant.id,
        metadata: { from: applicant.role, to: 'OWNER', applicationId: application.id },
        ipAddress,
        userAgent,
      });
      await enqueueOutbox(client, {
        topic: 'owner_application_approved',
        recipientEmail: promotedRow.email,
        payload: { recipientName: promotedRow.full_name, businessName: application.business_name },
        dedupeKey: `owner_application_approved:${application.id}`,
      });
    } else {
      await client.query(
        `UPDATE owner_applications
            SET status = 'REJECTED', reviewed_by_user_id = $2, reviewed_at = now(), rejection_reason = $3
          WHERE id = $1`,
        [application.id, actor.id, reason],
      );
      updatedUser = { id: applicant.id, email: applicant.email, role: applicant.role };

      await writeAudit(client, {
        ...auditBase,
        action: 'owner_application.rejected',
        metadata: { applicantUserId: applicant.id, businessName: application.business_name, reason },
      });
      await enqueueOutbox(client, {
        topic: 'owner_application_rejected',
        recipientEmail: applicant.email,
        payload: { recipientName: applicant.full_name, businessName: application.business_name, reason },
        dedupeKey: `owner_application_rejected:${application.id}`,
      });
    }

    const refreshed = await client.query<AdminApplicationRow>(
      `SELECT oa.*,
              u.email AS applicant_email,
              u.full_name AS applicant_full_name,
              r.email AS reviewer_email,
              r.full_name AS reviewer_full_name
         FROM owner_applications oa
         JOIN users u ON u.id = oa.user_id
         LEFT JOIN users r ON r.id = oa.reviewed_by_user_id
        WHERE oa.id = $1`,
      [application.id],
    );
    const refreshedRow = refreshed.rows[0];
    if (!refreshedRow) throw new Error('Owner application reload returned no row');

    return { application: toAdminApplicationDto(refreshedRow), user: updatedUser };
  });
}
