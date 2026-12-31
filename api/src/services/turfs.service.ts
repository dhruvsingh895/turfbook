import type { Pool } from 'pg';
import { isPgError } from '../db/errors';
import { withTransaction, type Queryable } from '../db/pool';
import type {
  AuthUser,
  OwnerBlockDto,
  PeakPriceDto,
  TurfDto,
  TurfStatus,
} from '../domain/types';
import { AppError, validationError } from '../http/errors';
import type {
  CreateBlockInput,
  CreateTurfInput,
  ListBlocksQuery,
  OpeningWindowInput,
  PatchTurfInput,
} from '../http/turf-schemas';
import { writeAudit } from './audit';
import {
  loadScheduleRows,
  loadScheduleRowsForTurfs,
  toScheduleConfig,
  type OpeningHourRow,
  type PeakPriceRow,
  type TurfRow,
} from './schedule';
import { expireStaleHoldsForRangeStandalone } from './waitlist.service';
import { isCanonicalSlotRange, type OpeningWindowMinutes, type PeakRuleMinutes, type ScheduleConfig } from './slots';
import {
  addDays,
  hhmmToMinutes,
  localDateInZone,
  localDayRangeToUtc,
  localMinuteToInstant,
  minutesToHhmm,
} from './time';
import { toIso } from './users';

export interface BlockRow {
  id: string;
  turf_id: string;
  start_at: Date;
  end_at: Date;
  block_note: string | null;
  created_at: Date;
}

export interface ActionMeta {
  ipAddress: string | null;
  userAgent: string | null;
}

// --- Loaders and mappers (shared with availability and booking code) ---

function toPeakPriceDto(row: PeakPriceRow): PeakPriceDto {
  return {
    id: row.id,
    weekday: row.weekday,
    startsAt: minutesToHhmm(row.starts_at_minute),
    endsAt: minutesToHhmm(row.ends_at_minute),
    priceMinor: row.price_minor,
  };
}

function toTurfDto(turf: TurfRow, hours: OpeningHourRow[], peaks: PeakPriceRow[]): TurfDto {
  return {
    id: turf.id,
    ownerId: turf.owner_id,
    name: turf.name,
    description: turf.description,
    address: turf.address,
    city: turf.city,
    sports: turf.sports,
    timezone: turf.timezone,
    slotMinutes: turf.slot_minutes,
    currency: turf.currency,
    basePriceMinor: turf.base_price_minor,
    cancellationCutoffHours: turf.cancellation_cutoff_hours,
    status: turf.status,
    openingHours: hours
      .filter((hour) => hour.turf_id === turf.id)
      .map((hour) => ({
        weekday: hour.weekday,
        opensAt: minutesToHhmm(hour.opens_at_minute),
        closesAt: minutesToHhmm(hour.closes_at_minute),
      })),
    peakPrices: peaks.filter((peak) => peak.turf_id === turf.id).map(toPeakPriceDto),
    createdAt: toIso(turf.created_at),
    updatedAt: toIso(turf.updated_at),
  };
}

/** Loads hours and peak rules for the given turf rows and maps them to full DTOs in the same order. */
export async function loadFullTurfs(db: Queryable, turfs: TurfRow[]): Promise<TurfDto[]> {
  if (turfs.length === 0) return [];
  const { hours, peaks } = await loadScheduleRowsForTurfs(
    db,
    turfs.map((turf) => turf.id),
  );
  return turfs.map((turf) => toTurfDto(turf, hours, peaks));
}

export async function loadFullTurf(db: Queryable, turf: TurfRow): Promise<TurfDto> {
  const [dto] = await loadFullTurfs(db, [turf]);
  if (!dto) throw new Error('Turf DTO mapping returned no row');
  return dto;
}

function toWindowMinutes(windows: OpeningWindowInput[]): OpeningWindowMinutes[] {
  return windows.map((window) => ({
    weekday: window.weekday,
    opensAtMinute: hhmmToMinutes(window.opensAt),
    closesAtMinute: hhmmToMinutes(window.closesAt),
  }));
}

function hoursToWindows(hours: OpeningHourRow[]): OpeningWindowMinutes[] {
  return hours.map((hour) => ({
    weekday: hour.weekday,
    opensAtMinute: hour.opens_at_minute,
    closesAtMinute: hour.closes_at_minute,
  }));
}

function toPeakMinutes(peaks: PeakPriceRow[]): PeakRuleMinutes[] {
  return peaks.map((peak) => ({
    weekday: peak.weekday,
    startsAtMinute: peak.starts_at_minute,
    endsAtMinute: peak.ends_at_minute,
    priceMinor: peak.price_minor,
  }));
}

function ensureWindowsFitSlotMinutes(
  windows: Array<{ closesAtMinute: number; opensAtMinute: number }>,
  slotMinutes: number,
  field: string,
): void {
  const tooShort = windows.some((window) => window.closesAtMinute - window.opensAtMinute < slotMinutes);
  if (tooShort) {
    throw validationError(field, `Each opening window must be at least ${slotMinutes} minutes long.`);
  }
}

async function getOwnedTurfRow(
  db: Queryable,
  ownerId: string,
  turfId: string,
  forUpdate: boolean,
): Promise<TurfRow> {
  const result = await db.query<TurfRow>(
    `SELECT * FROM turfs WHERE id = $1 AND owner_id = $2${forUpdate ? ' FOR UPDATE' : ''}`,
    [turfId, ownerId],
  );
  const row = result.rows[0];
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Turf not found.');
  return row;
}

async function insertOpeningHours(db: Queryable, turfId: string, windows: OpeningWindowMinutes[]): Promise<void> {
  for (const window of windows) {
    await db.query(
      `INSERT INTO turf_opening_hours (turf_id, weekday, opens_at_minute, closes_at_minute)
       VALUES ($1, $2, $3, $4)`,
      [turfId, window.weekday, window.opensAtMinute, window.closesAtMinute],
    );
  }
}

function toBlockDto(row: BlockRow, timezone: string): OwnerBlockDto {
  return {
    id: row.id,
    turfId: row.turf_id,
    startDate: localDateInZone(row.start_at, timezone),
    endDate: localDateInZone(new Date(row.end_at.getTime() - 1), timezone),
    startAt: toIso(row.start_at),
    endAt: toIso(row.end_at),
    note: row.block_note,
    createdAt: toIso(row.created_at),
  };
}

// --- Owner: turf CRUD and publishing ---

export async function createTurf(
  pool: Pool,
  params: { owner: AuthUser; input: CreateTurfInput; meta: ActionMeta },
): Promise<TurfDto> {
  const { owner, input, meta } = params;
  const windows = toWindowMinutes(input.openingHours);
  ensureWindowsFitSlotMinutes(windows, input.slotMinutes, 'openingHours');

  return withTransaction(pool, async (client) => {
    const inserted = await client.query<TurfRow>(
      `INSERT INTO turfs (owner_id, name, description, address, city, sports, timezone, slot_minutes, base_price_minor, cancellation_cutoff_hours)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        owner.id,
        input.name,
        input.description ?? null,
        input.address,
        input.city,
        input.sports,
        input.timezone,
        input.slotMinutes,
        input.basePriceMinor,
        input.cancellationCutoffHours,
      ],
    );
    const turf = inserted.rows[0];
    if (!turf) throw new Error('Turf insert returned no row');

    await insertOpeningHours(client, turf.id, windows);
    for (const rule of input.peakPrices) {
      await client.query(
        `INSERT INTO turf_peak_prices (turf_id, weekday, starts_at_minute, ends_at_minute, price_minor)
         VALUES ($1, $2, $3, $4, $5)`,
        [turf.id, rule.weekday, hhmmToMinutes(rule.startsAt), hhmmToMinutes(rule.endsAt), rule.priceMinor],
      );
    }

    await writeAudit(client, {
      actorUserId: owner.id,
      actorRole: owner.role,
      action: 'turf.created',
      entityType: 'turf',
      entityId: turf.id,
      metadata: { name: turf.name, city: turf.city },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    return loadFullTurf(client, turf);
  });
}

export async function listOwnTurfs(pool: Pool, ownerId: string): Promise<TurfDto[]> {
  const result = await pool.query<TurfRow>(
    'SELECT * FROM turfs WHERE owner_id = $1 ORDER BY created_at DESC, id DESC',
    [ownerId],
  );
  return loadFullTurfs(pool, result.rows);
}

export async function getOwnTurf(pool: Pool, ownerId: string, turfId: string): Promise<TurfDto> {
  const turf = await getOwnedTurfRow(pool, ownerId, turfId, false);
  return loadFullTurf(pool, turf);
}

function sameSports(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export async function updateTurf(
  pool: Pool,
  params: { owner: AuthUser; turfId: string; input: PatchTurfInput; meta: ActionMeta },
): Promise<TurfDto> {
  const { owner, turfId, input, meta } = params;

  return withTransaction(pool, async (client) => {
    const turf = await getOwnedTurfRow(client, owner.id, turfId, true);
    const { hours, peaks } = await loadScheduleRows(client, turf.id);

    const changedFields: string[] = [];
    const assignments: string[] = [];
    const values: unknown[] = [turf.id];
    const addUpdate = (column: string, value: unknown, field: string): void => {
      values.push(value);
      assignments.push(`${column} = $${values.length}`);
      changedFields.push(field);
    };

    if (input.name !== undefined && input.name !== turf.name) addUpdate('name', input.name, 'name');
    if (input.description !== undefined && input.description !== turf.description) {
      addUpdate('description', input.description, 'description');
    }
    if (input.address !== undefined && input.address !== turf.address) addUpdate('address', input.address, 'address');
    if (input.city !== undefined && input.city !== turf.city) addUpdate('city', input.city, 'city');
    if (input.sports !== undefined && !sameSports(input.sports, turf.sports)) {
      addUpdate('sports', input.sports, 'sports');
    }
    if (input.timezone !== undefined && input.timezone !== turf.timezone) {
      if (turf.status !== 'DRAFT') {
        throw new AppError(409, 'INVALID_TURF_STATE', 'The timezone can only be changed while the turf is a draft.');
      }
      addUpdate('timezone', input.timezone, 'timezone');
    }

    let nextSlotMinutes = turf.slot_minutes;
    let nextCutoff = turf.cancellation_cutoff_hours;
    if (input.slotMinutes !== undefined && input.slotMinutes !== turf.slot_minutes) {
      ensureWindowsFitSlotMinutes(hoursToWindows(hours), input.slotMinutes, 'slotMinutes');
      nextSlotMinutes = input.slotMinutes;
      addUpdate('slot_minutes', input.slotMinutes, 'slotMinutes');
    }
    if (input.basePriceMinor !== undefined && input.basePriceMinor !== turf.base_price_minor) {
      addUpdate('base_price_minor', input.basePriceMinor, 'basePriceMinor');
    }
    if (
      input.cancellationCutoffHours !== undefined &&
      input.cancellationCutoffHours !== turf.cancellation_cutoff_hours
    ) {
      nextCutoff = input.cancellationCutoffHours;
      addUpdate('cancellation_cutoff_hours', input.cancellationCutoffHours, 'cancellationCutoffHours');
    }

    let statusChange: { from: TurfStatus; to: TurfStatus } | null = null;
    if (input.status !== undefined && input.status !== turf.status) {
      const allowed =
        (turf.status === 'DRAFT' && input.status === 'ACTIVE') ||
        (turf.status === 'ACTIVE' && input.status === 'INACTIVE') ||
        (turf.status === 'INACTIVE' && input.status === 'ACTIVE');
      if (!allowed) {
        throw new AppError(
          409,
          'INVALID_TURF_STATE',
          `A turf cannot move from ${turf.status} to ${input.status}.`,
        );
      }
      if (input.status === 'ACTIVE') {
        if (hours.length === 0) {
          throw new AppError(409, 'INVALID_TURF_STATE', 'Add opening hours before publishing the turf.');
        }
        ensureWindowsFitSlotMinutes(hoursToWindows(hours), nextSlotMinutes, 'slotMinutes');
      }
      statusChange = { from: turf.status, to: input.status };
    }

    const scheduleChanged =
      nextSlotMinutes !== turf.slot_minutes || nextCutoff !== turf.cancellation_cutoff_hours;
    if (scheduleChanged) {
      const conflict = await client.query(
        `SELECT 1 FROM reservations
          WHERE turf_id = $1 AND kind = 'BOOKING' AND status IN ('HELD', 'CONFIRMED') AND start_at > now()
         UNION ALL
         SELECT 1 FROM waitlist_entries
          WHERE turf_id = $1 AND status IN ('WAITING', 'OFFERED') AND start_at > now()
         LIMIT 1`,
        [turf.id],
      );
      if ((conflict.rowCount ?? 0) > 0) {
        throw new AppError(
          409,
          'TURF_HAS_ACTIVE_BOOKINGS',
          'This turf has future holds/bookings or open waitlist entries; slot length and cancellation cutoff cannot change.',
        );
      }
    }

    if (assignments.length > 0) {
      await client.query(`UPDATE turfs SET ${assignments.join(', ')} WHERE id = $1`, values);
    }
    if (statusChange) {
      await client.query('UPDATE turfs SET status = $2 WHERE id = $1', [turf.id, statusChange.to]);
    }

    if (assignments.length > 0) {
      await writeAudit(client, {
        actorUserId: owner.id,
        actorRole: owner.role,
        action: 'turf.updated',
        entityType: 'turf',
        entityId: turf.id,
        metadata: { changedFields },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
    }
    if (statusChange) {
      await writeAudit(client, {
        actorUserId: owner.id,
        actorRole: owner.role,
        action: 'turf.status_changed',
        entityType: 'turf',
        entityId: turf.id,
        metadata: { from: statusChange.from, to: statusChange.to },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
    }

    const refreshed = await client.query<TurfRow>('SELECT * FROM turfs WHERE id = $1', [turf.id]);
    const row = refreshed.rows[0];
    if (!row) throw new Error('Turf reload returned no row');
    return loadFullTurf(client, row);
  });
}

// --- Owner: opening hours and peak prices ---

export async function replaceOpeningHours(
  pool: Pool,
  params: { owner: AuthUser; turfId: string; windows: OpeningWindowInput[]; meta: ActionMeta },
): Promise<TurfDto> {
  const { owner, turfId, windows, meta } = params;
  const minutes = toWindowMinutes(windows);

  return withTransaction(pool, async (client) => {
    const turf = await getOwnedTurfRow(client, owner.id, turfId, true);
    minutes.forEach((window, index) => {
      if (window.closesAtMinute - window.opensAtMinute < turf.slot_minutes) {
        throw validationError(
          `windows.${index}.closesAt`,
          `Each opening window must be at least ${turf.slot_minutes} minutes long (slotMinutes).`,
        );
      }
    });

    const { peaks } = await loadScheduleRows(client, turf.id);
    const nextSchedule: ScheduleConfig = {
      timezone: turf.timezone,
      slotMinutes: turf.slot_minutes,
      basePriceMinor: turf.base_price_minor,
      openingHours: minutes,
      peakPrices: toPeakMinutes(peaks),
    };

    // WAITING entries whose slot disappears with the new schedule are cancelled.
    // OFFERED entries are backed by active holds and stay valid.
    const waiting = await client.query<{ id: string; start_at: Date; end_at: Date }>(
      `SELECT id, start_at, end_at FROM waitlist_entries
        WHERE turf_id = $1 AND status = 'WAITING'
        FOR UPDATE`,
      [turf.id],
    );
    const cancelledIds = waiting.rows
      .filter((entry) => !isCanonicalSlotRange(nextSchedule, entry.start_at, entry.end_at))
      .map((entry) => entry.id);
    if (cancelledIds.length > 0) {
      await client.query(
        `UPDATE waitlist_entries SET status = 'CANCELLED'
          WHERE id = ANY($1::uuid[]) AND status = 'WAITING'`,
        [cancelledIds],
      );
    }

    await client.query('DELETE FROM turf_opening_hours WHERE turf_id = $1', [turf.id]);
    await insertOpeningHours(client, turf.id, minutes);
    await client.query('UPDATE turfs SET updated_at = now() WHERE id = $1', [turf.id]);

    await writeAudit(client, {
      actorUserId: owner.id,
      actorRole: owner.role,
      action: 'opening_hours.replaced',
      entityType: 'turf',
      entityId: turf.id,
      metadata: { windowCount: minutes.length, cancelledWaitlistEntries: cancelledIds.length },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    const refreshed = await client.query<TurfRow>('SELECT * FROM turfs WHERE id = $1', [turf.id]);
    const row = refreshed.rows[0];
    if (!row) throw new Error('Turf reload returned no row');
    return loadFullTurf(client, row);
  });
}

export async function replacePeakPrices(
  pool: Pool,
  params: { owner: AuthUser; turfId: string; rules: Array<{ weekday: number; startsAt: string; endsAt: string; priceMinor: number }>; meta: ActionMeta },
): Promise<TurfDto> {
  const { owner, turfId, rules, meta } = params;

  return withTransaction(pool, async (client) => {
    const turf = await getOwnedTurfRow(client, owner.id, turfId, true);
    await client.query('DELETE FROM turf_peak_prices WHERE turf_id = $1', [turf.id]);
    for (const rule of rules) {
      await client.query(
        `INSERT INTO turf_peak_prices (turf_id, weekday, starts_at_minute, ends_at_minute, price_minor)
         VALUES ($1, $2, $3, $4, $5)`,
        [turf.id, rule.weekday, hhmmToMinutes(rule.startsAt), hhmmToMinutes(rule.endsAt), rule.priceMinor],
      );
    }
    await client.query('UPDATE turfs SET updated_at = now() WHERE id = $1', [turf.id]);
    await writeAudit(client, {
      actorUserId: owner.id,
      actorRole: owner.role,
      action: 'peak_prices.replaced',
      entityType: 'turf',
      entityId: turf.id,
      metadata: { ruleCount: rules.length },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });

    const refreshed = await client.query<TurfRow>('SELECT * FROM turfs WHERE id = $1', [turf.id]);
    const row = refreshed.rows[0];
    if (!row) throw new Error('Turf reload returned no row');
    return loadFullTurf(client, row);
  });
}

// --- Owner: blocks ---

export async function createBlock(
  pool: Pool,
  params: { owner: AuthUser; turfId: string; input: CreateBlockInput; meta: ActionMeta },
): Promise<OwnerBlockDto> {
  const { owner, turfId, input, meta } = params;

  // Stale-hold expiry happens in its own committed transaction because it can
  // create a waitlist offer hold. If that offer (or any active claim) conflicts
  // with this block, the block insert rolls back to 409 BLOCK_CONFLICT while
  // the committed expiry and waitlist offer remain. Ownership is checked again
  // under lock inside the main transaction.
  const previewResult = await pool.query<TurfRow>('SELECT * FROM turfs WHERE id = $1', [turfId]);
  const previewTurf = previewResult.rows[0];
  if (previewTurf && previewTurf.owner_id === owner.id) {
    const previewRange = localDayRangeToUtc(input.startDate, input.endDate, previewTurf.timezone);
    await expireStaleHoldsForRangeStandalone(pool, {
      turfId: previewTurf.id,
      startAt: previewRange.start,
      endAt: previewRange.end,
    });
  }

  try {
    return await withTransaction(pool, async (client) => {
      // FOR UPDATE serializes with hold creation (which takes FOR SHARE on the turf row)
      // and with schedule edits; the exclusion constraint remains the final authority.
      const turf = await getOwnedTurfRow(client, owner.id, turfId, true);
      const range = localDayRangeToUtc(input.startDate, input.endDate, turf.timezone);
      const note = input.note ?? null;

      const inserted = await client.query<BlockRow>(
        `INSERT INTO reservations
           (turf_id, kind, status, player_id, created_by_user_id, start_at, end_at, amount_minor, price_breakdown, block_note)
         VALUES ($1, 'OWNER_BLOCK', 'BLOCKED', NULL, $2, $3, $4, 0, '[]'::jsonb, $5)
         RETURNING id, turf_id, start_at, end_at, block_note, created_at`,
        [turf.id, owner.id, range.start, range.end, note],
      );
      const block = inserted.rows[0];
      if (!block) throw new Error('Owner block insert returned no row');

      // Waiting entries inside the blocked range can never be offered and are closed.
      await client.query(
        `UPDATE waitlist_entries SET status = 'CANCELLED'
          WHERE turf_id = $1 AND status = 'WAITING' AND start_at < $3 AND end_at > $2`,
        [turf.id, range.start, range.end],
      );

      await writeAudit(client, {
        actorUserId: owner.id,
        actorRole: owner.role,
        action: 'owner_block.created',
        entityType: 'owner_block',
        entityId: block.id,
        metadata: {
          turfId: turf.id,
          startDate: input.startDate,
          endDate: input.endDate,
          ...(note ? { note } : {}),
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });

      return toBlockDto(block, turf.timezone);
    });
  } catch (error) {
    if (isPgError(error, '23P01', 'reservations_no_overlap')) {
      throw new AppError(409, 'BLOCK_CONFLICT', 'The block overlaps an existing hold, booking, or block.');
    }
    throw error;
  }
}

export async function listBlocks(
  pool: Pool,
  params: { ownerId: string; turfId: string; query: ListBlocksQuery },
): Promise<OwnerBlockDto[]> {
  const { ownerId, turfId, query } = params;
  const turf = await getOwnedTurfRow(pool, ownerId, turfId, false);

  const conditions = [`turf_id = $1`, `kind = 'OWNER_BLOCK'`, `status = 'BLOCKED'`];
  const values: unknown[] = [turf.id];
  if (query.from !== undefined) {
    values.push(localMinuteToInstant(query.from, 0, turf.timezone));
    conditions.push(`end_at > $${values.length}`);
  }
  if (query.to !== undefined) {
    values.push(localMinuteToInstant(addDays(query.to, 1), 0, turf.timezone));
    conditions.push(`start_at < $${values.length}`);
  }
  const result = await pool.query<BlockRow>(
    `SELECT id, turf_id, start_at, end_at, block_note, created_at
       FROM reservations
      WHERE ${conditions.join(' AND ')}
      ORDER BY start_at, id`,
    values,
  );
  return result.rows.map((row) => toBlockDto(row, turf.timezone));
}

export async function deleteBlock(
  pool: Pool,
  params: { owner: AuthUser; blockId: string; meta: ActionMeta },
): Promise<void> {
  const { owner, blockId, meta } = params;
  await withTransaction(pool, async (client) => {
    const result = await client.query<BlockRow & { timezone: string; owner_id: string }>(
      `SELECT r.id, r.turf_id, r.start_at, r.end_at, r.block_note, r.created_at, t.timezone, t.owner_id
         FROM reservations r
         JOIN turfs t ON t.id = r.turf_id
        WHERE r.id = $1 AND r.kind = 'OWNER_BLOCK' AND r.status = 'BLOCKED'
        FOR UPDATE OF r`,
      [blockId],
    );
    const block = result.rows[0];
    if (!block || block.owner_id !== owner.id) {
      throw new AppError(404, 'NOT_FOUND', 'Block not found.');
    }

    await client.query('DELETE FROM reservations WHERE id = $1', [block.id]);
    const dto = toBlockDto(block, block.timezone);
    await writeAudit(client, {
      actorUserId: owner.id,
      actorRole: owner.role,
      action: 'owner_block.deleted',
      entityType: 'owner_block',
      entityId: block.id,
      metadata: { turfId: block.turf_id, startDate: dto.startDate, endDate: dto.endDate },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  });
}
