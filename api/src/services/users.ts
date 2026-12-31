import type { UserDto, UserRole } from '../domain/types';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  full_name: string;
  phone: string | null;
  role: UserRole;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toUserDto(
  row: Pick<UserRow, 'id' | 'email' | 'full_name' | 'phone' | 'role' | 'is_active' | 'created_at'>,
): UserDto {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    role: row.role,
    isActive: row.is_active,
    createdAt: toIso(row.created_at),
  };
}
