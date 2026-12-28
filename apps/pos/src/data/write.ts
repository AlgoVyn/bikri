import {
  type LedgerTable,
  MAX_OPS_PER_TX,
  type MasterTable,
  newId,
  type OpRow,
  opRow,
} from '@bikri/core';
import type {
  BikriDb,
  DexieTableName,
  MasterRow,
  OutboxEntry,
  PartyBalance,
  SyncedRow,
} from '@bikri/db';
import type { Table, Transaction } from 'dexie';
import {
  applyLedgerEntries,
  applyLedgerEntry,
  applyStockMovement,
  applyStockMovements,
} from './caches.ts';
import { bumpDataRevision } from './exportRevision.ts';
import { invalidateReportDates, reportDateForRow } from './reportCacheKeys.ts';

export class TooManyOpsError extends Error {
  readonly count: number;
  constructor(count: number) {
    super(
      `one action may write at most ${MAX_OPS_PER_TX} ops (tried ${count})`,
    );
    this.name = 'TooManyOpsError';
    this.count = count;
  }
}

/** The shop is read-only (T-027, 13 §7.2): no new local writes. */
export class ReadOnlyError extends Error {
  constructor() {
    super('This shop is read-only');
    this.name = 'ReadOnlyError';
  }
}

type WriteListener = (
  opCount: number,
  tables: readonly DexieTableName[],
) => void;
const listeners = new Set<WriteListener>();

/** Called after every committed write that queued ops; the sync engine debounces a push. */
export function onLocalWrite(fn: WriteListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export class RowNotFoundError extends Error {
  readonly tbl: string;
  readonly id: string;
  constructor(tbl: string, id: string) {
    super(`${tbl} ${id} not found`);
    this.name = 'RowNotFoundError';
    this.tbl = tbl;
    this.id = id;
  }
}

export type NewMasterRow = OpRow & { id?: string };

/** Writes available inside one user action. Everything lands in one Dexie transaction. */
export interface Writer {
  readonly db: BikriDb;
  readonly txId: string;
  readonly now: number;
  /** New ops queued so far in this action (coalesced edits do not count). */
  readonly opCount: number;
  /**
   * A table bound to this action's transaction. Read through this (not `db.x`) inside the
   * action: after a native `await` Dexie may lose its zone, and `db.x` would then run
   * outside the transaction.
   */
  table<T = SyncedRow, K = string>(name: DexieTableName): Table<T, K>;
  /** Ledger row: stored, queued as an insert op, caches updated. */
  insert(
    tbl: LedgerTable,
    row: SyncedRow,
    options?: { balance?: PartyBalance | null },
  ): Promise<SyncedRow>;
  /**
   * Many ledger rows of one table in one `bulkAdd` + one outbox `bulkAdd`. Stock
   * movements update `stock_levels` in one batched pass instead of two requests per row.
   */
  insertMany(
    tbl: LedgerTable,
    rows: readonly SyncedRow[],
  ): Promise<SyncedRow[]>;
  /** New master row (base_rev 0, changed_fields []). */
  create(tbl: MasterTable, row: NewMasterRow): Promise<MasterRow>;
  /** Many new master rows in one `bulkAdd` + one outbox `bulkAdd` (`H11`). */
  createMany(
    tbl: MasterTable,
    rows: readonly NewMasterRow[],
  ): Promise<MasterRow[]>;
  /** Edit a master row; only fields that really change are sent as changed_fields. */
  update(
    tbl: MasterTable,
    id: string,
    patch: OpRow,
    options?: { force?: boolean; changedFields?: readonly string[] },
  ): Promise<MasterRow>;
  /** Edit many master rows of one table in preloaded batches (`H11`). */
  updateMany(
    tbl: MasterTable,
    updates: readonly {
      id: string;
      patch: OpRow;
      options?: { force?: boolean; changedFields?: readonly string[] };
    }[],
  ): Promise<MasterRow[]>;
  /** Soft delete (deleted_at) of a master row. */
  remove(tbl: MasterTable, id: string): Promise<void>;
  /**
   * Mark a direct write that did not go through queue/create/update/remove (for example
   * recovering existing failed outbox entries) as a local mutation, so the data revision
   * and sync listeners see it.
   */
  markMutated(): void;
}

export type AuditLogInput = {
  action: string;
  entity: string;
  entity_id: string;
  before_json: string | null;
  after_json: string | null;
  device_id?: string | null;
  staff_id?: string | null;
  created_at?: number;
};

/** Inserts one `audit_log` row with the action's device/staff/time defaults. */
export function auditLog(w: Writer, input: AuditLogInput): Promise<SyncedRow> {
  const at = input.created_at ?? w.now;
  return w.insert('audit_log', {
    id: newId(at),
    action: input.action,
    entity: input.entity,
    entity_id: input.entity_id,
    before_json: input.before_json,
    after_json: input.after_json,
    device_id: input.device_id === undefined ? '' : input.device_id,
    staff_id: input.staff_id === undefined ? '' : input.staff_id,
    created_at: at,
  });
}

/** Inserts many `audit_log` rows in one batched write (`H11`). */
export function auditLogMany(
  w: Writer,
  inputs: readonly AuditLogInput[],
): Promise<SyncedRow[]> {
  if (inputs.length === 0) return Promise.resolve([]);
  return w.insertMany(
    'audit_log',
    inputs.map((input) => {
      const at = input.created_at ?? w.now;
      return {
        id: newId(at),
        action: input.action,
        entity: input.entity,
        entity_id: input.entity_id,
        before_json: input.before_json,
        after_json: input.after_json,
        device_id: input.device_id === undefined ? '' : input.device_id,
        staff_id: input.staff_id === undefined ? '' : input.staff_id,
        created_at: at,
      };
    }),
  );
}

export type WriteOptions = {
  now?: number;
  actor?: string | null;
  /**
   * Stores the action may touch. Narrowing this is a performance choice, not a safety
   * one: IndexedDB locks every store in the scope for the transaction, so a sale should
   * not lock unrelated stores for the whole commit.
   */
  tables?: readonly DexieTableName[];
  /**
   * Stores this action actually wrote, for `onLocalWrite` listeners. Defaults to
   * `tables`; pass a narrower list when the scope also contains read-only stores
   * (e.g. a sale reads `products` but never writes it).
   */
  changedTables?: readonly DexieTableName[];
};

/** Stores every writeAction needs, whatever the business action touches. */
export const WRITE_SCOPE_BASE = ['outbox', 'pull_shadow', 'kv'] as const;

/** A narrow writeAction scope: the bookkeeping stores plus the action's own tables. */
export function writeScope(
  ...tables: readonly DexieTableName[]
): DexieTableName[] {
  return [...WRITE_SCOPE_BASE, ...tables];
}

const SYSTEM_FIELDS = new Set([
  'id',
  'created_at',
  'updated_at',
  'updated_by',
  'rev',
  'deleted_at',
]);

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Runs one user action (03 §3): every row it writes and every op it queues are committed
 * together or not at all, and all ops share one tx_id. Pending edits of the same master row
 * are coalesced into the older op. More than MAX_OPS_PER_TX new ops aborts the action.
 */
export async function writeAction<T>(
  db: BikriDb,
  fn: (w: Writer) => Promise<T>,
  options: WriteOptions = {},
): Promise<T> {
  const now = options.now ?? Date.now();
  const actor = options.actor ?? null;
  const txId = newId(now);
  let opCount = 0;
  /** A coalesced edit changed an already-queued op without adding a new one. */
  let mutated = false;
  const reportDates = new Set<string>();
  const markReportDate = (tbl: string, row: unknown) => {
    if (row === null || typeof row !== 'object') return;
    const date = reportDateForRow(tbl, row as Record<string, unknown>);
    if (date !== undefined) reportDates.add(date);
  };

  const run = async (tx: Transaction): Promise<T> => {
    const outbox = tx.table('outbox') as Table<OutboxEntry, number>;
    // A revision-zero row may have been created by a different offline action.
    // Only a create queued in this action can omit its changed field list.
    const createdHere = new Set<string>();
    const mergedFields = (pending: OutboxEntry, changed: string[]) =>
      createdHere.has(`${pending.tbl}:${pending.row_id}`)
        ? []
        : [...new Set([...(pending.changed_fields ?? []), ...changed])];
    const queue = async (
      entry: Omit<
        OutboxEntry,
        'op_id' | 'tx_id' | 'created_at' | 'status' | 'attempts'
      >,
    ) => {
      opCount += 1;
      if (opCount > MAX_OPS_PER_TX) throw new TooManyOpsError(opCount);
      await outbox.add({
        ...entry,
        op_id: newId(now),
        tx_id: txId,
        created_at: now,
        status: 'pending',
        attempts: 0,
      });
    };

    const pendingUpsert = async (tbl: MasterTable, id: string) => {
      const entries = await outbox
        .where('[tbl+row_id]')
        .equals([tbl, id])
        .toArray();
      const last = entries.at(-1);
      // Never coalesce into an op that has already been sent, and never coalesce across
      // transactions or actors: a delivery/purchase can carry the same product update
      // with companion rows in a different transaction, and the Worker validates the
      // cost source and permission on the whole op (POS-H2). Same-transaction edits are
      // one atomic action and stay coalesced.
      return last &&
        last.kind === 'upsert' &&
        last.status === 'pending' &&
        last.sent_at === undefined &&
        last.tx_id === txId &&
        last.row?.updated_by === actor
        ? last
        : undefined;
    };

    const master = (tbl: MasterTable) =>
      tx.table(tbl) as Table<MasterRow, string>;
    const shadows = tx.table('pull_shadow') as Table<
      { tbl: string; id: string; row: SyncedRow; source?: 'local' | 'server' },
      [string, string]
    >;
    // Keep the pre-edit copy until the server answers. A rejected action is discarded by
    // restoring this row, so local-only changes such as a delivery's avg/last cost never
    // survive a server refusal. A `rev = 0` row can still exist on the server when the
    // response to its create was lost, so keep the restore point for it too: Discard must
    // never delete a row the server has. `discardFailed` deletes a rev-0 restore point
    // only when no create op for the row remains in the outbox.
    const rememberBeforeEdit = async (
      tbl: MasterTable,
      row: MasterRow,
    ): Promise<void> => {
      if (await shadows.get([tbl, row.id])) return;
      await shadows.put({ tbl, id: row.id, row, source: 'local' });
    };

    const writer: Writer = {
      db,
      txId,
      now,
      get opCount() {
        return opCount;
      },
      table<R = SyncedRow, K = string>(name: DexieTableName) {
        return tx.table(name) as Table<R, K>;
      },
      async insert(tbl, row, options) {
        await tx.table(tbl).add(row);
        await queue({
          tbl,
          kind: 'insert',
          row_id: row.id,
          row: opRow(tbl, row),
        });
        if (tbl === 'stock_movements') await applyStockMovement(tx, row);
        if (tbl === 'ledger_entries')
          await applyLedgerEntry(
            tx,
            row,
            options !== undefined && 'balance' in options
              ? options.balance
              : undefined,
          );
        markReportDate(tbl, row);
        return row;
      },
      async insertMany(tbl, rows) {
        if (rows.length === 0) return [];
        opCount += rows.length;
        if (opCount > MAX_OPS_PER_TX) throw new TooManyOpsError(opCount);
        await tx.table(tbl).bulkAdd(rows as SyncedRow[]);
        await outbox.bulkAdd(
          rows.map((row) => ({
            tbl,
            kind: 'insert' as const,
            row_id: row.id,
            row: opRow(tbl, row),
            op_id: newId(now),
            tx_id: txId,
            created_at: now,
            status: 'pending' as const,
            attempts: 0,
          })),
        );
        if (tbl === 'stock_movements') await applyStockMovements(tx, rows);
        if (tbl === 'ledger_entries') await applyLedgerEntries(tx, rows);
        for (const row of rows) markReportDate(tbl, row);
        return [...rows];
      },
      async create(tbl, input) {
        const row: MasterRow = {
          ...input,
          id: input.id ?? newId(now),
          created_at: now,
          updated_at: now,
          updated_by: actor,
          deleted_at: null,
          rev: 0,
        };
        await master(tbl).add(row);
        createdHere.add(`${tbl}:${row.id}`);
        await queue({
          tbl,
          kind: 'upsert',
          row_id: row.id,
          row: opRow(tbl, row),
          base_rev: 0,
          changed_fields: [],
        });
        markReportDate(tbl, row);
        return row;
      },
      async createMany(tbl, inputs) {
        if (inputs.length === 0) return [];
        opCount += inputs.length;
        if (opCount > MAX_OPS_PER_TX) throw new TooManyOpsError(opCount);
        const rows: MasterRow[] = inputs.map((input) => ({
          ...input,
          id: input.id ?? newId(now),
          created_at: now,
          updated_at: now,
          updated_by: actor,
          deleted_at: null,
          rev: 0,
        }));
        await master(tbl).bulkAdd(rows);
        for (const row of rows) createdHere.add(`${tbl}:${row.id}`);
        await outbox.bulkAdd(
          rows.map((row) => ({
            tbl,
            kind: 'upsert' as const,
            row_id: row.id,
            row: opRow(tbl, row),
            base_rev: 0,
            changed_fields: [],
            op_id: newId(now),
            tx_id: txId,
            created_at: now,
            status: 'pending' as const,
            attempts: 0,
          })),
        );
        for (const row of rows) markReportDate(tbl, row);
        return rows;
      },
      async updateMany(tbl, updates) {
        if (updates.length === 0) return [];
        const ids = updates.map((u) => u.id);
        const [existingList, shadowList, existingOutbox] = await Promise.all([
          master(tbl).bulkGet(ids),
          shadows.bulkGet(ids.map((id) => [tbl, id] as [string, string])),
          outbox
            .where('[tbl+row_id]')
            .anyOf(ids.map((id) => [tbl, id] as [string, string]))
            .toArray(),
        ]);
        const latestPending = new Map<string, OutboxEntry>();
        for (const entry of existingOutbox) {
          if (
            entry.kind === 'upsert' &&
            entry.status === 'pending' &&
            entry.sent_at === undefined &&
            entry.tx_id === txId &&
            entry.row?.updated_by === actor
          ) {
            latestPending.set(entry.row_id, entry);
          } else if (latestPending.has(entry.row_id)) {
            latestPending.delete(entry.row_id);
          }
        }
        const shadowKnown = new Set<string>();
        for (let i = 0; i < ids.length; i += 1) {
          if (shadowList[i] !== undefined) shadowKnown.add(ids[i] as string);
        }
        const localCurrent = new Map<string, MasterRow>();
        const results: MasterRow[] = [];
        const putRows: MasterRow[] = [];
        const newShadows: {
          tbl: string;
          id: string;
          row: SyncedRow;
          source: 'local';
        }[] = [];
        const queuedOps: OutboxEntry[] = [];
        const coalescedUpdates: {
          seq: number;
          row: OpRow;
          changed_fields: string[];
        }[] = [];

        for (let i = 0; i < updates.length; i += 1) {
          const {
            id,
            patch,
            options: uOpts,
          } = updates[i] as (typeof updates)[number];
          const existing = localCurrent.get(id) ?? existingList[i];
          if (!existing) throw new RowNotFoundError(tbl, id);
          const changed = Object.keys(patch).filter(
            (k) => !SYSTEM_FIELDS.has(k) && !sameValue(existing[k], patch[k]),
          );
          for (const field of uOpts?.changedFields ?? []) {
            if (field in patch && !changed.includes(field)) changed.push(field);
          }
          if (changed.length === 0 && uOpts?.force !== true) {
            results.push(existing);
            continue;
          }
          const pending = latestPending.get(id);
          if (!pending && !shadowKnown.has(id)) {
            shadowKnown.add(id);
            newShadows.push({ tbl, id, row: existing, source: 'local' });
          }
          const row: MasterRow = {
            ...existing,
            ...patch,
            id,
            updated_at: now,
            updated_by: actor,
          };
          for (const k of SYSTEM_FIELDS)
            if (k !== 'updated_at' && k !== 'updated_by') row[k] = existing[k];
          localCurrent.set(id, row);
          putRows.push(row);
          results.push(row);
          if (pending) {
            // A duplicate id in this call still lives in queuedOps until bulkAdd.
            const fields = mergedFields(pending, changed);
            const wireRow = opRow(tbl, row);
            if (pending.seq !== undefined) {
              coalescedUpdates.push({
                seq: pending.seq,
                row: wireRow,
                changed_fields: fields,
              });
              mutated = true;
            }
            pending.row = wireRow;
            pending.changed_fields = fields;
          } else {
            const wireRow = opRow(tbl, row);
            const entry: OutboxEntry = {
              tbl,
              kind: 'upsert',
              row_id: id,
              row: wireRow,
              base_rev: existing.rev,
              changed_fields: changed,
              op_id: newId(now),
              tx_id: txId,
              created_at: now,
              status: 'pending',
              attempts: 0,
            };
            queuedOps.push(entry);
            latestPending.set(id, entry);
          }
        }
        if (queuedOps.length > 0) {
          opCount += queuedOps.length;
          if (opCount > MAX_OPS_PER_TX) throw new TooManyOpsError(opCount);
        }
        if (newShadows.length > 0) await shadows.bulkPut(newShadows);
        if (putRows.length > 0) await master(tbl).bulkPut(putRows);
        if (queuedOps.length > 0) await outbox.bulkAdd(queuedOps);
        if (coalescedUpdates.length > 0) {
          await Promise.all(
            coalescedUpdates.map((u) =>
              outbox.update(u.seq, {
                row: u.row,
                changed_fields: u.changed_fields,
              }),
            ),
          );
        }
        for (const existing of existingList) {
          if (existing) {
            markReportDate(tbl, existing);
            const current = localCurrent.get(existing.id);
            if (current) markReportDate(tbl, current);
          }
        }
        return results;
      },
      async update(
        tbl,
        id,
        patch,
        options?: { force?: boolean; changedFields?: readonly string[] },
      ) {
        const existing = await master(tbl).get(id);
        if (!existing) throw new RowNotFoundError(tbl, id);
        const changed = Object.keys(patch).filter(
          (k) => !SYSTEM_FIELDS.has(k) && !sameValue(existing[k], patch[k]),
        );
        // Some fields must travel even when the local row already has the value: a
        // conversion racing an offline cancel has to clear the server's cancelled_*
        // columns explicitly (API-H3).
        for (const field of options?.changedFields ?? []) {
          if (field in patch && !changed.includes(field)) changed.push(field);
        }
        if (changed.length === 0 && options?.force !== true) return existing;
        const pending = await pendingUpsert(tbl, id);
        if (!pending) await rememberBeforeEdit(tbl, existing);
        const row: MasterRow = {
          ...existing,
          ...patch,
          id,
          updated_at: now,
          updated_by: actor,
        };
        for (const k of SYSTEM_FIELDS)
          if (k !== 'updated_at' && k !== 'updated_by') row[k] = existing[k];
        await master(tbl).put(row);
        if (pending?.seq !== undefined) {
          const fields = mergedFields(pending, changed);
          await outbox.update(pending.seq, {
            row: opRow(tbl, row),
            changed_fields: fields,
          });
          mutated = true;
        } else {
          await queue({
            tbl,
            kind: 'upsert',
            row_id: id,
            row: opRow(tbl, row),
            base_rev: existing.rev,
            changed_fields: changed,
          });
        }
        markReportDate(tbl, existing);
        markReportDate(tbl, row);
        return row;
      },
      async remove(tbl, id) {
        const existing = await master(tbl).get(id);
        if (!existing) throw new RowNotFoundError(tbl, id);
        if (existing.deleted_at) return;
        await rememberBeforeEdit(tbl, existing);
        await master(tbl).put({
          ...existing,
          deleted_at: now,
          updated_at: now,
          updated_by: actor,
        });
        await queue({
          tbl,
          kind: 'delete',
          row_id: id,
          base_rev: existing.rev,
          updated_by: actor,
        });
        markReportDate(tbl, existing);
      },
      markMutated() {
        mutated = true;
      },
    };

    const [status, kind] = (await tx
      .table('kv')
      .bulkGet(['tenant_status', 'device_kind'])) as Array<
      { value?: { status?: string } | string } | undefined
    >;
    const statusValue = status?.value as { status?: string } | undefined;
    if (statusValue?.status === 'read_only') throw new ReadOnlyError();
    // Support devices are always view-only (13 §7.5).
    if (kind?.value === 'support') throw new ReadOnlyError();
    const result = await fn(writer);
    if (reportDates.size > 0) {
      await invalidateReportDates(
        { table: (name) => tx.table(name) },
        reportDates,
      );
    }
    const changedTablesForRevision =
      options.changedTables ??
      options.tables ??
      (db.tables.map((table) => table.name) as DexieTableName[]);
    if (opCount > 0 || mutated)
      await bumpDataRevision(tx, changedTablesForRevision);
    return result;
  };

  let result: T;
  try {
    result = await db.transaction(
      'rw',
      options.tables === undefined ? db.tables : [...options.tables],
      run,
    );
  } catch (e) {
    // Dexie wraps errors thrown inside a transaction; callers match on our classes.
    const inner = (e as { inner?: unknown }).inner;
    throw inner instanceof ReadOnlyError ? inner : e;
  }
  if (opCount > 0 || mutated) {
    // A coalesced edit has opCount 0 but still changed a queued row: search caches and
    // the debounced push must hear about it exactly like a fresh op (SYNC-M2).
    const touched =
      options.changedTables ??
      options.tables ??
      (db.tables.map((table) => table.name) as DexieTableName[]);
    for (const fn of listeners) fn(opCount, touched);
  }
  return result;
}
