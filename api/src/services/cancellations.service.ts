import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool';
import type { AuthUser, BookingDto, RefundDto, ReservationStatus } from '../domain/types';
import { AppError } from '../http/errors';
import type { OwnerCancelInput } from '../http/payment-schemas';
import type { RequestMeta } from '../http/request-meta';
import { writeAudit } from './audit';
import { loadBookingDtoById } from './bookings.service';
import { beginIdempotent, completeIdempotent, hashRequestBody } from './idempotency';
import { cancelRemindersForBooking, enqueueOutbox } from './outbox';
import {
  createRefundObligationInTx,
  refundDtoPublic,
  REFUND_SELECT_COLUMNS,
  type PaymentRow,
  type RefundRow,
} from './refunds.service';
import { releaseSlotAndOfferNextInTx } from './waitlist.service';
import { toIso } from './users';

export interface CancelPlayerResult {
  status: number;
  body: {
    data: {
      booking: BookingDto;
      refundEligible: boolean;
      refund: RefundDto | null;
    };
  };
  replayed: boolean;
}

export interface CancelOwnerResult {
  status: number;
  body: {
    data: {
      booking: BookingDto;
      refund: RefundDto | null;
    };
  };
  replayed: boolean;
}

interface LockedReservationRow {
  id: string;
  turf_id: string;
  kind: 'BOOKING' | 'OWNER_BLOCK';
  status: ReservationStatus;
  player_id: string | null;
  start_at: Date;
  end_at: Date;
  hold_expires_at: Date | null;
}

interface LockedTurfRow {
  id: string;
  owner_id: string;
  name: string;
  city: string;
  timezone: string;
  status: string;
  cancellation_cutoff_hours: number;
}

interface CancellationEmailContext {
  player_email: string;
  player_name: string;
}

async function loadPlayerEmail(client: PoolClient, playerId: string): Promise<CancellationEmailContext> {
  const result = await client.query<CancellationEmailContext>(
    'SELECT email AS player_email, full_name AS player_name FROM users WHERE id = $1',
    [playerId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Player ${playerId} not found for cancellation email`);
  return row;
}

async function getDbNow(client: PoolClient): Promise<Date> {
  const result = await client.query<{ db_now: Date }>('SELECT now() AS db_now');
  const now = result.rows[0]?.db_now;
  if (!now) throw new Error('Database did not return now()');
  return now;
}

async function loadLatestRefundForPayment(client: PoolClient, paymentId: string): Promise<RefundRow | null> {
  const result = await client.query<RefundRow>(
    `SELECT ${REFUND_SELECT_COLUMNS} FROM refunds
      WHERE payment_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [paymentId],
  );
  return result.rows[0] ?? null;
}

function cancellationStateError(params: {
  bookingId: string;
  status: ReservationStatus;
  startAt: Date;
  holdExpiresAt: Date | null;
  now: Date;
}): AppError {
  const { bookingId, status, startAt, holdExpiresAt, now } = params;
  if (startAt.getTime() <= now.getTime()) {
    return new AppError(409, 'BOOKING_STARTED', 'This booking has already started and cannot be cancelled.');
  }
  const cancellable =
    status === 'CONFIRMED' ||
    (status === 'HELD' && holdExpiresAt !== null && holdExpiresAt.getTime() > now.getTime());
  if (!cancellable) {
    return new AppError(409, 'BOOKING_NOT_CANCELLABLE', 'This booking cannot be cancelled in its current state.', {
      details: { bookingId, status },
    });
  }
  throw new Error('cancellationStateError called for a cancellable booking');
}

interface CancellationOutcome {
  booking: BookingDto;
  refund: RefundDto | null;
  refundEligible: boolean | null;
}

interface CancelInTxInput {
  bookingId: string;
  turfId: string;
  actor: AuthUser;
  actorKind: 'PLAYER' | 'OWNER';
  ownerReason?: string;
  meta: RequestMeta;
  includePlayer: boolean;
}

/**
 * Cancels a HELD or future CONFIRMED booking inside the caller's transaction.
 * Lock order: turf -> reservation -> payment. The slot is released and the
 * next waitlist entry offered in the same transaction.
 */
async function cancelBookingInTx(client: PoolClient, input: CancelInTxInput): Promise<CancellationOutcome> {
  const { bookingId, turfId, actor, actorKind, meta, includePlayer } = input;

  // Lock order: turf -> reservation -> payment.
  const turfResult = await client.query<LockedTurfRow>(
    `SELECT id, owner_id, name, city, timezone, status, cancellation_cutoff_hours
       FROM turfs WHERE id = $1 FOR UPDATE`,
    [turfId],
  );
  const turf = turfResult.rows[0];
  if (!turf) throw new AppError(404, 'NOT_FOUND', 'Booking not found.');

  const reservationResult = await client.query<LockedReservationRow>(
    `SELECT id, turf_id, kind, status, player_id, start_at, end_at, hold_expires_at
       FROM reservations
      WHERE id = $1 AND kind = 'BOOKING'
      FOR UPDATE`,
    [bookingId],
  );
  const reservation = reservationResult.rows[0];
  if (!reservation || reservation.turf_id !== turf.id) {
    throw new AppError(404, 'NOT_FOUND', 'Booking not found.');
  }
  if (actorKind === 'PLAYER' && reservation.player_id !== actor.id) {
    throw new AppError(404, 'NOT_FOUND', 'Booking not found.');
  }
  if (actorKind === 'OWNER' && turf.owner_id !== actor.id) {
    throw new AppError(404, 'NOT_FOUND', 'Booking not found.');
  }

  const paymentResult = await client.query<PaymentRow>('SELECT * FROM payments WHERE reservation_id = $1 FOR UPDATE', [
    reservation.id,
  ]);
  const payment = paymentResult.rows[0];
  if (!payment) throw new Error(`Payment row missing for booking ${reservation.id}`);

  if (reservation.status === 'CANCELLED') {
    // Idempotent cancellation: return the stored state and never create a
    // second refund or another waitlist offer.
    const existingRefund = await loadLatestRefundForPayment(client, payment.id);
    const booking = await loadBookingDtoById(client, reservation.id, includePlayer);
    return {
      booking,
      refund: existingRefund ? refundDtoPublic(existingRefund) : null,
      refundEligible: existingRefund !== null,
    };
  }

  const dbNow = await getDbNow(client);
  if (reservation.start_at.getTime() <= dbNow.getTime()) {
    throw new AppError(409, 'BOOKING_STARTED', 'This booking has already started and cannot be cancelled.');
  }
  const cancellable =
    reservation.status === 'CONFIRMED' ||
    (reservation.status === 'HELD' &&
      reservation.hold_expires_at !== null &&
      reservation.hold_expires_at.getTime() > dbNow.getTime());
  if (!cancellable) {
    throw cancellationStateError({
      bookingId: reservation.id,
      status: reservation.status,
      startAt: reservation.start_at,
      holdExpiresAt: reservation.hold_expires_at,
      now: dbNow,
    });
  }

  const previousStatus = reservation.status;
  let cancellationReason: string;
  let refundReason: 'PLAYER_CANCELLED' | 'OWNER_CANCELLED' | null = null;
  let refundEligible = false;

  if (actorKind === 'OWNER') {
    cancellationReason = 'OWNER_CANCELLED';
    if (payment.status === 'PAID') {
      refundReason = 'OWNER_CANCELLED';
      refundEligible = true;
    }
  } else if (reservation.status === 'HELD') {
    cancellationReason = 'PLAYER_CANCELLED';
  } else {
    // Confirmed player booking: refund only when cancelled at or before the
    // cutoff instant. Using the cutoff read under the turf lock freezes policy.
    const cutoffAt = new Date(
      reservation.start_at.getTime() - turf.cancellation_cutoff_hours * 60 * 60 * 1000,
    );
    if (payment.status === 'PAID' && dbNow.getTime() <= cutoffAt.getTime()) {
      cancellationReason = 'PLAYER_CANCELLED';
      refundReason = 'PLAYER_CANCELLED';
      refundEligible = true;
    } else {
      cancellationReason = 'PLAYER_CANCELLED_NO_REFUND';
      refundEligible = false;
    }
  }

  await client.query(
    `UPDATE reservations
        SET status = 'CANCELLED',
            hold_expires_at = NULL,
            cancelled_at = now(),
            cancelled_by_user_id = $2,
            cancellation_reason = $3
      WHERE id = $1`,
    [reservation.id, actor.id, cancellationReason],
  );

  if (payment.status === 'CREATED' || payment.status === 'PENDING') {
    await client.query(
      `UPDATE payments
          SET status = 'CLOSED', closed_at = now()
        WHERE id = $1 AND status IN ('CREATED', 'PENDING')`,
      [payment.id],
    );
  }

  let refundRow: RefundRow | null = null;
  let refundCreated = false;
  if (refundReason && payment.status === 'PAID') {
    const refundKey =
      actorKind === 'OWNER'
        ? `owner_cancel_${reservation.id}`
        : `player_cancel_${reservation.id}`;
    const created = await createRefundObligationInTx(client, {
      payment,
      amountMinor: payment.amount_minor,
      reason: refundReason,
      idempotencyKey: refundKey,
      note:
        actorKind === 'OWNER'
          ? `Owner cancelled booking: ${input.ownerReason ?? ''}`.trim()
          : 'Player cancelled booking before the cancellation cutoff.',
      requestedByUserId: actor.id,
    });
    refundRow = created.refund;
    refundCreated = created.created;
  }

  const refundDto = refundRow ? refundDtoPublic(refundRow) : null;
  const context = await loadPlayerEmail(client, reservation.player_id!);

  await cancelRemindersForBooking(client, reservation.id);

  await enqueueOutbox(client, {
    topic: 'booking_cancelled',
    recipientEmail: context.player_email,
    dedupeKey: `booking_cancelled:${reservation.id}`,
    payload: {
      bookingId: reservation.id,
      turfId: turf.id,
      turfName: turf.name,
      turfCity: turf.city,
      timezone: turf.timezone,
      playerName: context.player_name,
      startAt: toIso(reservation.start_at),
      endAt: toIso(reservation.end_at),
      cancelledBy: actorKind,
      cancellationReason,
      ownerReason: input.ownerReason ?? null,
      refundEligible,
      refund: refundRow
        ? {
            id: refundRow.id,
            amountMinor: refundRow.amount_minor,
            currency: refundRow.currency,
            status: refundRow.status,
            reason: refundRow.reason,
          }
        : null,
    },
  });

  await writeAudit(client, {
    actorUserId: actor.id,
    actorRole: actor.role,
    action: 'booking.cancelled',
    entityType: 'booking',
    entityId: reservation.id,
    metadata: {
      bookingId: reservation.id,
      turfId: turf.id,
      previousStatus,
      cancellationReason,
      ownerReason: input.ownerReason ?? null,
      refundEligible,
      refundId: refundRow?.id ?? null,
      refundAmountMinor: refundRow?.amount_minor ?? null,
      paymentId: payment.id,
      paymentStatusAfter: payment.status === 'PAID' ? 'PAID' : 'CLOSED',
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });

  if (refundRow && refundCreated) {
    await writeAudit(client, {
      actorUserId: actor.id,
      actorRole: actor.role,
      action: 'refund.created',
      entityType: 'refund',
      entityId: refundRow.id,
      metadata: {
        paymentId: payment.id,
        bookingId: reservation.id,
        amountMinor: refundRow.amount_minor,
        reason: refundRow.reason,
        status: refundRow.status,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  }

  // Release the slot and offer it to the next waiting player in the same
  // transaction so no direct booking can slip in between.
  await releaseSlotAndOfferNextInTx(client, {
    turfId: reservation.turf_id,
    startAt: reservation.start_at,
    endAt: reservation.end_at,
  });

  const booking = await loadBookingDtoById(client, reservation.id, includePlayer);
  return { booking, refund: refundDto, refundEligible };
}

export async function cancelBookingByPlayer(
  pool: Pool,
  params: {
    user: AuthUser;
    bookingId: string;
    idempotencyKey: string;
    meta: RequestMeta;
  },
): Promise<CancelPlayerResult> {
  const { user, bookingId, idempotencyKey, meta } = params;
  const scope = `POST /api/v1/bookings/${bookingId}/cancel`;
  const requestHash = hashRequestBody({});

  return withTransaction(pool, async (client) => {
    const started = await beginIdempotent(client, {
      userId: user.id,
      scope,
      key: idempotencyKey,
      requestHash,
    });
    if (started.kind === 'replay' && started.response) {
      return {
        status: started.response.status,
        body: started.response.body as CancelPlayerResult['body'],
        replayed: true,
      };
    }

    const lookup = await client.query<{ turf_id: string; player_id: string | null }>(
      `SELECT turf_id, player_id FROM reservations WHERE id = $1 AND kind = 'BOOKING'`,
      [bookingId],
    );
    const row = lookup.rows[0];
    if (!row || row.player_id !== user.id) {
      throw new AppError(404, 'NOT_FOUND', 'Booking not found.');
    }

    const outcome = await cancelBookingInTx(client, {
      bookingId,
      turfId: row.turf_id,
      actor: user,
      actorKind: 'PLAYER',
      meta,
      includePlayer: false,
    });

    const body: CancelPlayerResult['body'] = {
      data: {
        booking: outcome.booking,
        refundEligible: outcome.refundEligible === true,
        refund: outcome.refund,
      },
    };
    await completeIdempotent(client, {
      userId: user.id,
      scope,
      key: idempotencyKey,
      status: 200,
      body,
    });
    return { status: 200, body, replayed: false };
  });
}

export async function cancelBookingByOwner(
  pool: Pool,
  params: {
    owner: AuthUser;
    bookingId: string;
    input: OwnerCancelInput;
    idempotencyKey: string;
    meta: RequestMeta;
  },
): Promise<CancelOwnerResult> {
  const { owner, bookingId, input, idempotencyKey, meta } = params;
  const scope = `POST /api/v1/owner/bookings/${bookingId}/cancel`;
  const requestHash = hashRequestBody(input);

  return withTransaction(pool, async (client) => {
    const started = await beginIdempotent(client, {
      userId: owner.id,
      scope,
      key: idempotencyKey,
      requestHash,
    });
    if (started.kind === 'replay' && started.response) {
      return {
        status: started.response.status,
        body: started.response.body as CancelOwnerResult['body'],
        replayed: true,
      };
    }

    const lookup = await client.query<{ turf_id: string; owner_id: string }>(
      `SELECT r.turf_id, t.owner_id
         FROM reservations r
         JOIN turfs t ON t.id = r.turf_id
        WHERE r.id = $1 AND r.kind = 'BOOKING'`,
      [bookingId],
    );
    const row = lookup.rows[0];
    if (!row || row.owner_id !== owner.id) {
      throw new AppError(404, 'NOT_FOUND', 'Booking not found.');
    }

    const outcome = await cancelBookingInTx(client, {
      bookingId,
      turfId: row.turf_id,
      actor: owner,
      actorKind: 'OWNER',
      ownerReason: input.reason,
      meta,
      includePlayer: true,
    });

    const body: CancelOwnerResult['body'] = {
      data: {
        booking: outcome.booking,
        refund: outcome.refund,
      },
    };
    await completeIdempotent(client, {
      userId: owner.id,
      scope,
      key: idempotencyKey,
      status: 200,
      body,
    });
    return { status: 200, body, replayed: false };
  });
}
