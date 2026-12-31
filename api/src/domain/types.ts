export type UserRole = 'PLAYER' | 'OWNER' | 'ADMIN';

export interface UserDto {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  role: UserRole;
  isActive: boolean;
  createdAt: string;
}

/** Shape attached to req.user by the auth middleware. */
export type AuthUser = UserDto;

export type OwnerApplicationStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface OwnerApplicationDto {
  id: string;
  userId: string;
  businessName: string;
  contactPhone: string;
  note: string | null;
  status: OwnerApplicationStatus;
  rejectionReason: string | null;
  reviewedByUserId: string | null;
  createdAt: string;
  reviewedAt: string | null;
  updatedAt: string;
}

export interface PaginationDto {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

// --- Turfs and scheduling ---

export type TurfStatus = 'DRAFT' | 'ACTIVE' | 'INACTIVE';

export interface OpeningHoursDto {
  weekday: number;
  opensAt: string;
  closesAt: string;
}

export interface PeakPriceDto {
  id: string;
  weekday: number;
  startsAt: string;
  endsAt: string;
  priceMinor: number;
}

/** Full turf configuration (owner endpoints and public detail). */
export interface TurfDto {
  id: string;
  ownerId: string;
  name: string;
  description: string | null;
  address: string;
  city: string;
  sports: string[];
  timezone: string;
  slotMinutes: number;
  currency: 'INR';
  basePriceMinor: number;
  cancellationCutoffHours: number;
  status: TurfStatus;
  openingHours: OpeningHoursDto[];
  peakPrices: PeakPriceDto[];
  createdAt: string;
  updatedAt: string;
}

export interface PublicTurfListItemDto {
  id: string;
  name: string;
  city: string;
  sports: string[];
  timezone: string;
  slotMinutes: number;
  basePriceMinor: number;
  currency: 'INR';
  cancellationCutoffHours: number;
}

export type SlotStatus = 'AVAILABLE' | 'HELD' | 'BOOKED' | 'BLOCKED' | 'PAST';

export interface AvailabilitySlotDto {
  startAt: string;
  endAt: string;
  localStart: string;
  localEnd: string;
  priceMinor: number;
  isPeak: boolean;
  status: SlotStatus;
  canJoinWaitlist: boolean;
}

export interface AvailabilityDayDto {
  date: string;
  weekday: number;
  slots: AvailabilitySlotDto[];
}

export interface AvailabilityDto {
  turfId: string;
  timezone: string;
  from: string;
  to: string;
  days: AvailabilityDayDto[];
}

export interface OwnerBlockDto {
  id: string;
  turfId: string;
  startDate: string;
  endDate: string;
  startAt: string;
  endAt: string;
  note: string | null;
  createdAt: string;
}

// --- Bookings ---

export type ReservationStatus = 'HELD' | 'CONFIRMED' | 'BLOCKED' | 'EXPIRED' | 'CANCELLED';
export type PaymentStatus = 'CREATED' | 'PENDING' | 'PAID' | 'UNALLOCATED' | 'CLOSED';
export type RefundStatus = 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED';

export interface PriceBreakdownItemDto {
  peak: boolean;
  priceMinor: number;
}

export interface RefundDto {
  id: string;
  amountMinor: number;
  status: RefundStatus;
  reason: string;
  processedAt: string | null;
  createdAt: string;
}

export interface BookingPaymentDto {
  id: string;
  status: PaymentStatus;
  amountMinor: number;
  currency: 'INR';
  paidAt: string | null;
}

export interface BookingDto {
  id: string;
  turfId: string;
  turf: { id: string; name: string; city: string; timezone: string };
  playerId: string;
  status: Exclude<ReservationStatus, 'BLOCKED'>;
  startAt: string;
  endAt: string;
  holdExpiresAt: string | null;
  currency: 'INR';
  amountMinor: number;
  priceBreakdown: PriceBreakdownItemDto[];
  payment: BookingPaymentDto;
  refunds: RefundDto[];
  cancelledAt: string | null;
  cancellationReason: string | null;
  createdAt: string;
  updatedAt: string;
  /** Present when the caller is the turf owner or an admin. */
  player?: { id: string; fullName: string; email: string };
}

// --- Waitlist ---

export type WaitlistStatus = 'WAITING' | 'OFFERED' | 'FULFILLED' | 'EXPIRED' | 'DECLINED' | 'CANCELLED';

// --- Reconciliation and operations ---

export type WebhookStatus = 'RECEIVED' | 'PROCESSING' | 'PROCESSED' | 'IGNORED' | 'FAILED';
export type ReconciliationRunStatus = 'RUNNING' | 'COMPLETED' | 'FAILED';
export type ReconciliationIssueStatus = 'OPEN' | 'RESOLVED' | 'IGNORED';
export type ReconciliationIssueTypeValue =
  | 'MISSING_LOCAL_PAYMENT'
  | 'PAYMENT_STATUS_MISMATCH'
  | 'MISSING_LOCAL_REFUND'
  | 'REFUND_STATUS_MISMATCH'
  | 'STALE_PENDING'
  | 'AMOUNT_MISMATCH'
  | 'REFUND_FAILED';

export interface ReconciliationIssueDto {
  id: string;
  runId: string | null;
  type: ReconciliationIssueTypeValue;
  providerRef: string;
  paymentId: string | null;
  refundId: string | null;
  status: ReconciliationIssueStatus;
  details: Record<string, unknown>;
  note: string | null;
  resolvedByUserId: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReconciliationRunDto {
  id: string;
  provider: string;
  status: ReconciliationRunStatus;
  windowStart: string;
  windowEnd: string;
  paymentsChecked: number;
  refundsChecked: number;
  issuesFound: number;
  startedAt: string;
  finishedAt: string | null;
  errorMessage: string | null;
}
