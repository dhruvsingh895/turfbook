import type { OwnerApplicationDto, OwnerApplicationStatus } from '../domain/types';
import { toIso } from './users';

export interface OwnerApplicationRow {
  id: string;
  user_id: string;
  business_name: string;
  contact_phone: string;
  note: string | null;
  status: OwnerApplicationStatus;
  reviewed_by_user_id: string | null;
  reviewed_at: Date | null;
  rejection_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export function toOwnerApplicationDto(row: OwnerApplicationRow): OwnerApplicationDto {
  return {
    id: row.id,
    userId: row.user_id,
    businessName: row.business_name,
    contactPhone: row.contact_phone,
    note: row.note,
    status: row.status,
    rejectionReason: row.rejection_reason,
    reviewedByUserId: row.reviewed_by_user_id,
    createdAt: toIso(row.created_at),
    reviewedAt: row.reviewed_at ? toIso(row.reviewed_at) : null,
    updatedAt: toIso(row.updated_at),
  };
}
