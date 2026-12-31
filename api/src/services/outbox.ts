import type { PoolClient } from 'pg';

export interface OutboxMessageInput {
  topic: string;
  recipientEmail: string;
  payload: Record<string, unknown>;
  /** Unique per notification; a second insert with the same key is ignored. */
  dedupeKey: string;
  /** When the email should be sent; defaults to now. */
  scheduledFor?: Date;
}

/**
 * Writes a notification intent in the same transaction as the business change.
 * A separate dispatcher later moves due rows to BullMQ; delivery is at-least-once.
 */
export async function enqueueOutbox(client: PoolClient, message: OutboxMessageInput): Promise<void> {
  await client.query(
    `INSERT INTO outbox_messages (topic, recipient_email, payload, dedupe_key, scheduled_for)
     VALUES ($1, $2, $3::jsonb, $4, COALESCE($5::timestamptz, now()))
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [
      message.topic,
      message.recipientEmail.trim().toLowerCase(),
      JSON.stringify(message.payload),
      message.dedupeKey,
      message.scheduledFor ?? null,
    ],
  );
}

/**
 * Cancels not-yet-sent reminder rows for a booking inside the cancellation
 * transaction. Rows already PROCESSING are left to the worker, which re-checks
 * that the booking is still CONFIRMED and in the future before sending.
 */
export async function cancelRemindersForBooking(client: PoolClient, bookingId: string): Promise<number> {
  const result = await client.query(
    `UPDATE outbox_messages
        SET status = 'CANCELLED',
            processing_started_at = NULL,
            last_error = 'Booking cancelled before the reminder was sent.'
      WHERE dedupe_key = ANY($1::text[])
        AND status IN ('PENDING', 'ENQUEUED')`,
    [[`reminder_24h:${bookingId}`, `reminder_2h:${bookingId}`]],
  );
  return result.rowCount ?? 0;
}
