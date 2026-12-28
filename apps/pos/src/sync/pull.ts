/** Pull, snapshot and restore recovery (03 §4.2–4.3). */
import {
  isLedgerTable,
  isServerRestockCorrection,
  type LedgerTable,
  MASTER_TABLES,
  MAX_OPS_PER_TX,
  type MasterTable,
  newId,
  opRow,
  SYNC_IMPORT_ORDER,
} from '@bikri/core';
import type { BikriDb, OutboxEntry, SyncedRow } from '@bikri/db';
import type { Table } from 'dexie';
import { rebuildCaches } from '../data/caches.ts';
import { bumpDataRevision } from '../data/exportRevision.ts';
import { getKv, getRuntimeKv, setKv, setRuntimeKv } from '../data/kv.ts';
import { deviceInfo } from '../data/localTenant.ts';
import { clearFirstBusinessDayCache } from '../data/reportRange.ts';
import { scheduleReportCacheWarm } from '../data/reportWarm.ts';
import {
  clearCatalogueSearchCache,
  clearInvoiceSearchCache,
} from '../data/search.ts';
import { clearSoldCache, invalidateWarmCatalogue } from '../state/catalogue.ts';
import { SyncHttpError, tillAuth, tillRequest } from './client.ts';
import { withSyncLock } from './lock.ts';
import { mergeRows, mergeScope, type ServerRow } from './merge.ts';
import { notifyPullTables } from './pullEvents.ts';
import { recomputeSaleStatuses } from './push.ts';
import { applyStatus, type StatusPayload } from './status.ts';
import { PULLED_TABLES } from './tables.ts';

type PullResponse = {
  changes: {
    seq: number;
    tbl: string;
    op: 'upsert' | 'delete';
    row: SyncedRow;
  }[];
  next_since: number;
  has_more: boolean;
  server_time: number;
  restore_epoch: string;
  restore_point_at: number;
} & StatusPayload;

export type Progress = (done: number, total: number) => void;

export type SnapshotState = {
  seq: number;
  tables: { tbl: string; rows: number }[];
  index: number;
  after: string;
  done: number;
};

export type PullOutcome = {
  serverTime: number | null;
  /** The 200-page per-cycle cap was reached; run another pull cycle immediately. */
  hasMore: boolean;
};

/** Pulls up to 200 pages. `hasMore` tells the engine to continue in a follow-up cycle. */
export async function pullAll(
  db: BikriDb,
  onSnapshot?: Progress,
  onRows?: (count: number) => void,
  onRecovered?: () => void,
): Promise<PullOutcome> {
  return withSyncLock(db, () =>
    pullAllUnlocked(db, onSnapshot, onRows, onRecovered),
  );
}

async function pullAllUnlocked(
  db: BikriDb,
  onSnapshot?: Progress,
  onRows?: (count: number) => void,
  onRecovered?: () => void,
): Promise<PullOutcome> {
  let recovered = false;
  if (await getRuntimeKv<SnapshotState | null>(db, 'snapshot_state', null)) {
    if (await runSnapshotUnlocked(db, onSnapshot)) recovered = true;
  }
  let serverTime: number | null = null;
  let completed = false;
  let received = 0;
  let progressed = false;
  let snapshotRecoveries = 0;
  let epochRecoveries = 0;
  const pulledTables = new Set<string>();
  for (let page = 0; page < 200; page += 1) {
    const since = await getKv<number>(db, 'pull_cursor', 0);
    let res: PullResponse;
    try {
      res = await tillRequest<PullResponse>(
        db,
        `/sync/pull?since=${since}&limit=500`,
      );
    } catch (e) {
      if (e instanceof SyncHttpError && e.code === 'SNAPSHOT_REQUIRED') {
        if (snapshotRecoveries >= 1) {
          completed = true;
          break;
        }
        snapshotRecoveries += 1;
        if (await runSnapshotUnlocked(db, onSnapshot)) recovered = true;
        progressed = true;
        continue;
      }
      throw e;
    }
    serverTime = res.server_time;
    await applyStatus(db, res);
    const epoch = await getKv<string | null>(db, 'restore_epoch', null);
    if (epoch === null) {
      await setKv(db, 'restore_epoch', res.restore_epoch);
    } else if (epoch !== res.restore_epoch) {
      if (epochRecoveries >= 1) {
        completed = true;
        break;
      }
      epochRecoveries += 1;
      if (
        await restoreRecoveryUnlocked(
          db,
          res.restore_point_at,
          res.restore_epoch,
          onSnapshot,
        )
      )
        recovered = true;
      progressed = true;
      continue;
    }
    // An empty page with an unchanged cursor is already persisted; writing the same
    // pull_cursor in an `rw` transaction woke every `kv` live query on each idle poll.
    for (const change of res.changes) pulledTables.add(change.tbl);
    const cursorAdvanced = res.next_since > since;
    const advanced = res.has_more
      ? cursorAdvanced
      : res.changes.length > 0 || cursorAdvanced;
    if (res.changes.length > 0 || res.next_since !== since) {
      await applyPage(
        db,
        res.changes.map((c) => ({ tbl: c.tbl, row: c.row })),
        res.next_since,
      );
    }
    if (advanced) progressed = true;
    received += res.changes.length;
    onRows?.(res.changes.length);
    // Let input/paint run on a long catch-up; the merge transactions are otherwise a
    // continuous stream of IndexedDB work (H11).
    if (page % 4 === 3) await new Promise((resolve) => setTimeout(resolve, 0));
    if (!res.has_more) {
      completed = true;
      break;
    }
    if (!cursorAdvanced) {
      // A server page claiming more data without moving the cursor must not drive a
      // 200-page retry burst or an immediate zero-delay follow-up cycle.
      completed = true;
      break;
    }
  }
  // Home gets one signal per cycle with the accumulated tables, including when a
  // 200-page backlog stops at the cap and continues next cycle. `last_pull_at` only
  // advances for a completed pull so the "last pull" card does not claim a partial
  // catch-up finished.
  if (completed && received > 0)
    await setRuntimeKv(db, 'last_pull_at', Date.now());
  if (received > 0) notifyPullTables(expandPullTables(pulledTables, completed));
  if (await settleRecovery(db)) recovered = true;
  if (recovered) {
    onRecovered?.();
    notifyPullTables(null);
  }
  return { serverTime, hasMore: !completed && progressed };
}

/**
 * Raw pulled tables plus the derived stores and runtime keys whose changes they cause:
 * stock movements/voids update `stock_levels`, ledger/purchases update `party_balances`,
 * master rows may carry `sync_conflicts`, and a completed pull advances `last_pull_at`.
 */
export function expandPullTables(
  tables: ReadonlySet<string>,
  completed: boolean,
): Set<string> {
  const expanded = new Set(tables);
  if (tables.has('stock_movements') || tables.has('sale_voids'))
    expanded.add('stock_levels');
  if (tables.has('ledger_entries') || tables.has('purchases'))
    expanded.add('party_balances');
  for (const table of tables) {
    if ((MASTER_TABLES as readonly string[]).includes(table)) {
      expanded.add('sync_conflicts');
      break;
    }
  }
  if (completed) expanded.add('kv');
  return expanded;
}

/** A pulled row can change what search and the 30-day "best sellers" cache return. */
const SOLD_SOURCE_TABLES = new Set([
  'sales',
  'sale_lines',
  'refunds',
  'refund_lines',
  'sale_voids',
]);
const SEARCH_CATALOGUE_TABLES = new Set([
  'products',
  'product_barcodes',
  'customers',
]);
const WARM_TABLES = new Set([
  'products',
  'product_barcodes',
  'bundle_items',
  'categories',
  'stock_movements',
  'shop',
]);
const SEARCH_INVOICE_TABLES = new Set(['sales', 'refunds', 'sale_voids']);
const FIRST_DAY_TABLES = new Set([
  'sales',
  'payments',
  'refunds',
  'expenses',
  'day_closes',
  'stock_movements',
  'purchases',
  'supplier_returns',
  'quotations',
  'audit_log',
]);
function clearReaderCaches(tables: Iterable<string>): void {
  let sold = false;
  let catalogue = false;
  let warm = false;
  let invoice = false;
  let firstDay = false;
  for (const table of tables) {
    if (SOLD_SOURCE_TABLES.has(table)) sold = true;
    if (SEARCH_CATALOGUE_TABLES.has(table)) catalogue = true;
    if (WARM_TABLES.has(table) || SOLD_SOURCE_TABLES.has(table)) warm = true;
    if (SEARCH_INVOICE_TABLES.has(table)) invoice = true;
    if (FIRST_DAY_TABLES.has(table)) firstDay = true;
  }
  if (sold) clearSoldCache();
  if (warm) invalidateWarmCatalogue();
  if (catalogue) clearCatalogueSearchCache();
  if (invoice) clearInvoiceSearchCache();
  if (firstDay) clearFirstBusinessDayCache();
}

/** Pulled rows that advance the derived caches (`stock_levels`, `party_balances`). */
const CACHE_TABLES = new Set([
  'stock_movements',
  'ledger_entries',
  'purchases',
  'sale_voids',
]);

/** Only a row-shaped error is quarantined; storage/abort errors must keep the cursor. */
function isRowError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'DataError' ||
      error.name === 'SchemaError' ||
      error.name === 'ZodError' ||
      error.name === 'ConstraintError' ||
      error.name === 'BulkError' ||
      error.name === 'PullRowError')
  );
}

/**
 * A pulled `sale_voids` row collides with a local void for the same sale on the unique
 * `sale_id`: two tills voided the bill offline and the other till won on the server.
 * Drop the losing reversal and its outbox ops so the winning payout, credit and
 * restock are counted once. Keep the replacement sale failed for owner review.
 *
 * Returns true when a losing local transaction was removed; the caller can retry the
 * write and must rebuild the derived caches.
 */
async function dropLosingSaleVoid(
  db: BikriDb,
  row: SyncedRow,
): Promise<boolean> {
  const saleId = typeof row.sale_id === 'string' ? row.sale_id : '';
  if (saleId === '' || typeof row.id !== 'string' || row.id === '')
    return false;
  return db.transaction('rw', db.tables, async (tx) => {
    const local = await db.sale_voids.where('sale_id').equals(saleId).first();
    if (!local || local.id === row.id) return false;
    // Re-read claims under the same write lock as the cleanup. A concurrent
    // owner discard must never be undone by putting stale failed ops back.
    const outbox = db.outbox;
    const claims = await outbox
      .where('[tbl+row_id]')
      .equals(['sale_voids', local.id])
      .toArray();
    if (!claims.length) return false;
    const txIds = new Set(
      claims.map((entry) => entry.tx_id).filter((id) => typeof id === 'string'),
    );
    const losers = txIds.size
      ? await outbox
          .where('tx_id')
          .anyOf([...txIds])
          .toArray()
      : [];
    if (claims.some((entry) => typeof entry.tx_id !== 'string')) {
      // A pre-V14 claim has no indexed tx_id. Reconstruct just its document
      // from its references, never group all unindexed transactions together.
      const legacy = await outbox
        .filter(
          (entry) => typeof entry.tx_id !== 'string' && entry.kind === 'insert',
        )
        .toArray();
      const rows: RecoveredOp[] = [];
      for (const entry of legacy) {
        if (!isLedgerTable(entry.tbl)) continue;
        const stored = await tx
          .table<SyncedRow, string>(entry.tbl)
          .get(entry.row_id);
        if (stored) rows.push({ tbl: entry.tbl, row: stored });
      }
      const group = recoveryGroups(rows).find((items) =>
        items.some(
          (item) => item.tbl === 'sale_voids' && item.row.id === local.id,
        ),
      );
      if (!group) return false;
      const keys = new Set(group.map((item) => `${item.tbl}:${item.row.id}`));
      const txId = newId();
      for (const entry of legacy)
        if (keys.has(`${entry.tbl}:${entry.row_id}`))
          losers.push({ ...entry, tx_id: txId });
    }
    const hasReplacementSale = losers.some((entry) => entry.tbl === 'sales');
    const retained: OutboxEntry[] = [];
    const remove: number[] = [];
    for (const entry of losers) {
      // writeVoidRows and the replacement share one transaction. Only the
      // local reversal duplicates the winning server document. Never leave
      // those rows in the active ledger or requeue them on Retry.
      const item = hasReplacementSale
        ? ((await tx.table<SyncedRow, string>(entry.tbl).get(entry.row_id)) ??
          entry.row)
        : undefined;
      const reversal =
        (entry.tbl === 'sale_voids' && entry.row_id === local.id) ||
        (entry.tbl === 'payments' &&
          item?.purpose === 'void' &&
          item.sale_id === saleId) ||
        (entry.tbl === 'ledger_entries' &&
          item?.source_type === 'void' &&
          item.source_id === local.id) ||
        (entry.tbl === 'stock_movements' &&
          item?.reason_code === 'void_return' &&
          item.ref_id === local.id) ||
        (entry.tbl === 'audit_log' &&
          item?.entity === 'sale_voids' &&
          item.entity_id === local.id);
      if (hasReplacementSale && !reversal) {
        retained.push({
          ...entry,
          status: 'failed',
          last_error: 'SALE_VOID_CONFLICT',
          sending_at: undefined,
          claim_token: undefined,
        });
        continue;
      }
      await tx.table(entry.tbl).delete(entry.row_id);
      await tx.table('pull_shadow').delete([entry.tbl, entry.row_id]);
      if (entry.seq !== undefined) remove.push(entry.seq);
    }
    if (remove.length) await outbox.bulkDelete(remove);
    if (retained.length) await outbox.bulkPut(retained);
    await bumpDataRevision(tx);
    return true;
  });
}

/** True when the server row lost its write race with a local void of the same sale. */
function isSaleVoidCollision(tbl: string, error: unknown): boolean {
  return (
    tbl === 'sale_voids' &&
    error instanceof Error &&
    (error.name === 'ConstraintError' ||
      (error.name === 'BulkError' && /Unique|constraint/iu.test(error.message)))
  );
}

/**
 * Merge a page and recover row by row. A malformed row is quarantined under
 * `kv.pull_errors`, the cursor still advances, and a `sale_voids` unique collision drops
 * the losing local void transaction before retrying the server row.
 */
async function mergePage<T>(
  db: BikriDb,
  rows: ServerRow[],
  options: {
    caches: boolean;
    progressKey: 'pull_cursor' | 'snapshot_state';
    progress: T;
    rebuildOnCollision: boolean;
    snapshot?: boolean;
    progressTable?: 'kv' | 'kv_runtime';
  },
): Promise<void> {
  const tbls = new Set(rows.map((row) => row.tbl));
  const progressTable = options.progressTable ?? 'kv';
  const scope = mergeScope(tbls, options.caches);
  if (progressTable === 'kv_runtime') scope.push('kv_runtime');
  try {
    await db.transaction('rw', scope, async (tx) => {
      await mergeRows(tx, rows, {
        caches: options.caches,
        snapshot: options.snapshot,
      });
      await tx.table(progressTable).put({
        key: options.progressKey,
        value: options.progress,
      });
    });
    clearReaderCaches(tbls);
    return;
  } catch (error) {
    if (!isRowError(error)) throw error;
  }
  const errors: { tbl: string; id: string; message: string; at: number }[] = [];
  for (const row of rows) {
    const rowCaches = options.caches && CACHE_TABLES.has(row.tbl);
    try {
      await db.transaction(
        'rw',
        mergeScope([row.tbl], rowCaches),
        async (tx) => {
          await mergeRows(tx, [row], { caches: rowCaches });
        },
      );
    } catch (error) {
      if (!isRowError(error)) throw error;
      if (
        isSaleVoidCollision(row.tbl, error) &&
        (await dropLosingSaleVoid(db, row.row))
      ) {
        if (options.rebuildOnCollision) await rebuildCaches(db);
        try {
          await db.transaction(
            'rw',
            mergeScope([row.tbl], rowCaches),
            async (tx) => {
              await mergeRows(tx, [row], { caches: rowCaches });
            },
          );
          continue;
        } catch (retryError) {
          if (!isRowError(retryError)) throw retryError;
        }
      }
      errors.push({
        tbl: row.tbl,
        id: String(row.row.id ?? ''),
        message: error instanceof Error ? error.message : String(error),
        at: Date.now(),
      });
    }
  }
  await db.transaction(
    'rw',
    [...new Set(['kv', progressTable])],
    async (tx) => {
      const stored = (await tx.table('kv').get('pull_errors')) as
        | { value?: typeof errors }
        | undefined;
      await tx.table('kv').put({
        key: 'pull_errors',
        value: [...(stored?.value ?? []), ...errors].slice(-50),
      });
      await tx.table(progressTable).put({
        key: options.progressKey,
        value: options.progress,
      });
    },
  );
  clearReaderCaches(tbls);
}

/**
 * Applies one pull page. If one malformed row aborts the page, retry row-by-row, quarantine the
 * bad rows under kv.pull_errors and advance the cursor so sync can continue.
 */
async function applyPage(
  db: BikriDb,
  rows: ServerRow[],
  nextSince: number,
): Promise<void> {
  // Movements/ledger rows update the stock/party caches and a purchase updates the
  // supplier last-delivery cache; a master-data page must not lock the cache stores
  // for nothing.
  const caches = rows.some((row) => CACHE_TABLES.has(row.tbl));
  await mergePage(db, rows, {
    caches,
    progressKey: 'pull_cursor',
    progress: nextSince,
    rebuildOnCollision: true,
  });
}

/**
 * Merge one snapshot page. A bad row is quarantined like a pull row and the page still
 * advances, so a single unique collision can never wedge initial sync forever. A
 * `sale_voids` collision means another till already voided the same sale: the server's
 * void is the winner, so the whole losing local void transaction is dropped first (see
 * `dropLosingSaleVoid`), then the server row is written.
 *
 * Caches stay untouched while a snapshot downloads: `runSnapshotUnlocked` rebuilds
 * `stock_levels` and `party_balances` from the full local tables once at the end.
 * Updating them on every page only to have that rebuild clear and rescan them was most
 * of the write traffic of a large enrolment.
 */
async function mergeSnapshotPage(
  db: BikriDb,
  tbl: string,
  rows: SyncedRow[],
  next: SnapshotState,
): Promise<void> {
  await mergePage(
    db,
    rows.map((row) => ({ tbl, row })),
    {
      caches: false,
      progressKey: 'snapshot_state',
      progress: next,
      rebuildOnCollision: false,
      snapshot: true,
      progressTable: 'kv_runtime',
    },
  );
}

/**
 * Resumable snapshot (kv_runtime.snapshot_state). Rows go through the same merge as a pull, so pending
 * local edits survive; caches are rebuilt at the end; then the pull continues from snapshot_seq.
 */
export async function runSnapshot(
  db: BikriDb,
  onProgress?: Progress,
): Promise<void> {
  await withSyncLock(db, () => runSnapshotUnlocked(db, onProgress));
}

async function runSnapshotUnlocked(
  db: BikriDb,
  onProgress?: Progress,
): Promise<boolean> {
  let state = await getRuntimeKv<SnapshotState | null>(
    db,
    'snapshot_state',
    null,
  );
  let statusApplied = false;
  if (!state) {
    const start = await tillRequest<
      {
        snapshot_seq: number;
        tables: { tbl: string; rows: number }[];
      } & StatusPayload
    >(db, '/sync/snapshot');
    await applyStatus(db, start);
    statusApplied = true;
    state = {
      seq: start.snapshot_seq,
      tables: start.tables,
      index: 0,
      after: '',
      done: 0,
    };
    await db.transaction('rw', [db.kv, db.kv_runtime], async (tx) => {
      await tx.table('kv_runtime').put({
        key: 'snapshot_state',
        value: state,
      });
      await bumpDataRevision(tx);
    });
  }
  const total = state.tables.reduce((s, t) => s + t.rows, 0);
  onProgress?.(state.done, total);
  type SnapshotPage = {
    rows: SyncedRow[];
    next_after: string;
    has_more: boolean;
  } & StatusPayload;
  // The token and pending header do not change between pages; reusing them keeps two
  // kv/outbox reads off every one of the ~2,500 pages and lets the prefetch start at once.
  const auth = await tillAuth(db);
  const fetchPage = (current: SnapshotState): Promise<SnapshotPage> => {
    const tbl = current.tables[current.index]?.tbl ?? '';
    return tillRequest<SnapshotPage>(
      db,
      `/sync/snapshot?tbl=${encodeURIComponent(tbl)}&after=${encodeURIComponent(current.after)}&limit=500`,
      auth ? { auth } : {},
    );
  };
  let pending: Promise<SnapshotPage> | null = null;
  let pages = 0;
  while (state.index < state.tables.length) {
    const tbl = state.tables[state.index]?.tbl ?? '';
    const page = pending === null ? await fetchPage(state) : await pending;
    pending = null;
    // The start response already applied the status; refresh it once per run (a resumed
    // snapshot has no start response) instead of running three kv reads per page.
    if (!statusApplied) {
      await applyStatus(db, page);
      statusApplied = true;
    }
    const next: SnapshotState = page.has_more
      ? {
          ...state,
          after: page.next_after,
          done: state.done + page.rows.length,
        }
      : {
          ...state,
          index: state.index + 1,
          after: '',
          done: state.done + page.rows.length,
        };
    // Fetch page N+1 while page N is written to IndexedDB.
    if (next.index < state.tables.length) {
      pending = fetchPage(next);
      void pending.catch(() => undefined);
    }
    try {
      await mergeSnapshotPage(db, tbl, page.rows, next);
    } catch (error) {
      if (pending !== null) void pending.catch(() => undefined);
      throw error;
    }
    state = next;
    onProgress?.(state.done, total);
    pages += 1;
    if (pages % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  // A pending restore replays the recovered outbox and rebuilds the caches itself;
  // doing it here as well scanned every movement and ledger row twice.
  const recovering = await getKv<boolean>(db, RECOVERY_KEY, false);
  if (!recovering) {
    await rebuildCaches(db);
    scheduleReportCacheWarm(db);
  }
  await db.transaction('rw', [db.kv, db.kv_runtime], async (tx) => {
    await tx.table('kv').put({ key: 'pull_cursor', value: state.seq });
    await tx.table('kv_runtime').put({
      key: 'last_pull_at',
      value: Date.now(),
    });
    await tx.table('kv_runtime').delete('snapshot_state');
    await bumpDataRevision(tx);
  });
  await fixInvoiceSeq(db);
  await fixQuoteSeq(db);
  const settled = await settleRecovery(db);
  notifyPullTables(null);
  return settled;
}

async function fixSeq(
  db: BikriDb,
  table: 'sales' | 'quotations',
  index: '[device_id+invoice_seq]' | '[device_id+quote_seq]',
  seqField: 'invoice_seq' | 'quote_seq',
  kvKey: 'invoice_seq' | 'quote_seq',
  serverField: 'last_invoice_seq' | 'last_quote_seq',
): Promise<void> {
  const device = await deviceInfo(db);
  if (!device) return;
  const own = await (db[table] as Table<SyncedRow, string>)
    .where(index)
    .between([device.id, 0], [device.id, Number.MAX_SAFE_INTEGER])
    .last();
  const server = Number((await db.devices.get(device.id))?.[serverField] ?? 0);
  const current = await getKv<number>(db, kvKey, 0);
  const next = Math.max(current, Number(own?.[seqField] ?? 0), server);
  if (next !== current) await setKv(db, kvKey, next);
}

/** Never lower the invoice counter (03 §4.2 step 3). */
export function fixInvoiceSeq(db: BikriDb): Promise<void> {
  return fixSeq(
    db,
    'sales',
    '[device_id+invoice_seq]',
    'invoice_seq',
    'invoice_seq',
    'last_invoice_seq',
  );
}

/** Never lower the quote counter when a restore or a fresh snapshot replaces local rows. */
export function fixQuoteSeq(db: BikriDb): Promise<void> {
  return fixSeq(
    db,
    'quotations',
    '[device_id+quote_seq]',
    'quote_seq',
    'quote_seq',
    'last_quote_seq',
  );
}

/**
 * Restore recovery (03 §4.2): re-send own ledger rows created since the restore point as fresh
 * inserts, clear synced tables and caches (outbox kept), snapshot again.
 */
type RecoveredOp = { tbl: LedgerTable; row: SyncedRow };

const RECOVERY_KEY = 'recovery_pending';
const SYSTEM_FIELDS = new Set([
  'id',
  'created_at',
  'updated_at',
  'deleted_at',
  'updated_by',
  'rev',
]);

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Restore recovery queued rows before clearing the local tables. Once the restored
 * snapshot is down, narrow each recovered master upsert to the fields that actually
 * differ from the restored server row, so this till cannot overwrite a field another
 * till changed after the restore point.
 */
export async function reconcileRecoveredMasterFields(
  db: BikriDb,
): Promise<void> {
  await db.transaction('rw', db.tables, async () => {
    const entries = await db.outbox.toArray();
    // A recovered quotation line must stay in a transaction with its header; the
    // Worker's line check requires the parent op (POS-C1). Keep a no-op header op
    // even when its own fields already match the restored row.
    const quoteLineTxs = new Set(
      entries
        .filter(
          (entry) => entry.recovery === true && entry.tbl === 'quotation_lines',
        )
        .map((entry) => entry.tx_id),
    );
    for (const entry of entries) {
      const pending = entry.status === 'pending' || entry.status === 'sending';
      if (
        (entry.recovery !== true && !pending) ||
        entry.kind === 'insert' ||
        isLedgerTable(entry.tbl)
      )
        continue;
      const local = (await db.table(entry.tbl).get(entry.row_id)) as
        | Record<string, unknown>
        | undefined;
      // The pre-restore shadow is cleared with the local tables. Rebuild it from the
      // restored snapshot row for every pending edit/delete (and recovered edit), so a
      // later rejection can be discarded back to the restored row.
      if (local && !(await db.pull_shadow.get([entry.tbl, entry.row_id])))
        await db.pull_shadow.put({
          tbl: entry.tbl,
          id: entry.row_id,
          row: local,
          source: 'local',
        });
      if (entry.recovery !== true) continue;
      if (entry.kind !== 'upsert' || !entry.row) {
        // A recovered delete is valid only when the restored row still exists and is
        // not already deleted. The restore snapshot may not contain a row created
        // after the restore point (POS-H3); sending its delete would fail the whole
        // quotation transaction with CONSTRAINT_FAILED.
        if (
          entry.kind === 'delete' &&
          (!local ||
            (local.deleted_at !== null && local.deleted_at !== undefined))
        ) {
          if (entry.seq !== undefined) await db.outbox.delete(entry.seq);
          await db.pull_shadow.delete([entry.tbl, entry.row_id]);
        }
        continue;
      }
      // A row created after the restore point has no server copy: keep the full upsert.
      if (!local) continue;
      const localUpdatedAt = Number(local.updated_at ?? 0);
      const entryUpdatedAt = Number(
        entry.row.updated_at ?? entry.created_at ?? 0,
      );
      // If the restored row is newer than this till's local copy, another till has
      // changed it since the restore point. Do not send the old local values back.
      const changed =
        localUpdatedAt > entryUpdatedAt
          ? []
          : Object.keys(entry.row).filter(
              (key) =>
                !SYSTEM_FIELDS.has(key) &&
                !sameValue(entry.row?.[key], local[key]),
            );
      if (changed.length === 0) {
        if (entry.tbl === 'quotations' && quoteLineTxs.has(entry.tx_id)) {
          if (entry.seq !== undefined)
            await db.outbox.update(entry.seq, {
              changed_fields: [],
              row: {
                id: entry.row.id,
                ...(local.updated_at !== undefined
                  ? { updated_at: local.updated_at }
                  : {}),
                ...(local.updated_by !== undefined
                  ? { updated_by: local.updated_by }
                  : {}),
              },
              base_rev: Number(local.rev ?? 0),
            });
          continue;
        }
        // The restored row already matches this till's copy; keeping a no-op op with
        // its stale base_rev caused a spurious merge or a permanent rejection (POS-H5).
        if (entry.seq !== undefined) await db.outbox.delete(entry.seq);
        await db.pull_shadow.delete([entry.tbl, entry.row_id]);
        continue;
      }
      const narrowed: Record<string, unknown> = { id: entry.row.id };
      for (const key of changed) narrowed[key] = entry.row[key];
      if ('updated_at' in entry.row) narrowed.updated_at = entry.row.updated_at;
      if ('updated_by' in entry.row) narrowed.updated_by = entry.row.updated_by;
      if (entry.seq !== undefined)
        await db.outbox.update(entry.seq, {
          changed_fields: changed,
          row: narrowed,
          base_rev: Number(local.rev ?? 0),
        });
    }
  });
}

/**
 * Make the recovered rows visible again immediately. The snapshot only contains the
 * restored point; rows queued after it live in the outbox. This is also safe for any
 * other pending local edits: their payloads are the local state that was cleared.
 */
export async function replayOutboxLocally(db: BikriDb): Promise<void> {
  await db.transaction('rw', db.tables, async (tx) => {
    // Failed ops are not part of the restored state: their local rows were rejected
    // and should stay hidden until the user retries or discards them.
    const entries = (await db.outbox.orderBy('seq').toArray()).filter(
      (entry) => entry.status === 'pending' || entry.status === 'sending',
    );
    const saleIds = new Set<string>();
    for (const entry of entries) {
      const table = db.table(entry.tbl);
      if (!entry.row) {
        if (entry.kind !== 'delete' || isLedgerTable(entry.tbl)) continue;
        const current = (await table.get(entry.row_id)) as
          | Record<string, unknown>
          | undefined;
        if (current && !current.deleted_at) {
          await table.update(entry.row_id, {
            deleted_at: entry.created_at,
            updated_at: entry.created_at,
            updated_by: entry.updated_by ?? null,
          });
        }
        continue;
      }
      if (
        (entry.tbl === 'refunds' || entry.tbl === 'sale_voids') &&
        typeof entry.row.sale_id === 'string'
      )
        saleIds.add(entry.row.sale_id);
      if (isLedgerTable(entry.tbl)) {
        if (entry.tbl === 'refund_lines') {
          // The outbox row was stripped of the till-only business_date, product_id
          // and bundle_id (Dexie V10/V23); restore them from the local refund and
          // original sale line so recovered refunds stay in date/product indexes.
          const line = entry.row as Record<string, unknown>;
          const [refund, saleLine] = await Promise.all([
            db.refunds.get(String(line.refund_id)),
            db.sale_lines.get(String(line.sale_line_id)),
          ]);
          const restored: Record<string, unknown> = { ...line };
          if (refund?.business_date !== undefined)
            restored.business_date = refund.business_date;
          if (saleLine) {
            restored.product_id = saleLine.product_id ?? null;
            restored.bundle_id = saleLine.bundle_id ?? null;
          }
          await table.put(restored as never);
          continue;
        }
        await table.put(entry.row);
        continue;
      }
      const current = (await table.get(entry.row_id)) as
        | Record<string, unknown>
        | undefined;
      await table.put({
        ...(current ?? {}),
        ...entry.row,
        rev: current?.rev ?? 0,
      });
    }
    if (saleIds.size > 0) await recomputeSaleStatuses(tx, saleIds);
    if (entries.length > 0) await bumpDataRevision(tx);
  });
  await rebuildCaches(db);
  scheduleReportCacheWarm(db);
}

export async function settleRecovery(db: BikriDb): Promise<boolean> {
  if (!(await getKv<boolean>(db, RECOVERY_KEY, false))) return false;
  await reconcileRecoveredMasterFields(db);
  await replayOutboxLocally(db);
  // Recovered sales are replayed after the snapshot's counter fix; include them before
  // the till allocates another invoice number.
  await fixInvoiceSeq(db);
  await fixQuoteSeq(db);
  await db.kv.delete(RECOVERY_KEY);
  return true;
}

const text = (value: unknown): string =>
  typeof value === 'string' ? value : '';

/** Rebuild coherent documents so a recovered transaction stays under the server's op cap. */
function recoveryGroups(rows: RecoveredOp[]): RecoveredOp[][] {
  // A void & reissue is one document for the Worker: `checks/refunds.ts` requires the
  // `sale_voids` row with a replacement and the replacement `sales` row in the same
  // push group. Group the void, its reversal rows and the replacement bill (with its
  // own lines/payments/ledger/movements) under the replacement sale, so a 200-op chunk
  // boundary can never split a reissue into two rejected transactions.
  const voidGroupById = new Map<string, string>();
  const voidGroupBySale = new Map<string, string>();
  for (const { tbl, row } of rows) {
    if (tbl !== 'sale_voids') continue;
    const id = String(row.id);
    const saleId = text(row.sale_id);
    const replacement = text(row.replacement_sale_id);
    const group = replacement !== '' ? `sale:${replacement}` : `void:${id}`;
    voidGroupById.set(id, group);
    if (saleId !== '') voidGroupBySale.set(saleId, group);
  }
  const voidGroup = (id: string): string =>
    voidGroupById.get(id) ?? `void:${id}`;

  const paymentGroup = new Map<string, string>();
  for (const { tbl, row } of rows) {
    if (tbl !== 'payments') continue;
    const sale = text(row.sale_id);
    const refund = text(row.refund_id);
    const purchase = text(row.purchase_id);
    const sret = text(row.supplier_return_id);
    let key = `pay:${String(row.id)}`;
    // A refund payment carries BOTH sale_id and refund_id; the refund document owns it.
    // Grouping it under the sale would split it from the refund it pays for and make both
    // transactions fail server-side after a restore (the sale group cannot see the refund
    // header, and the refund group has no payment).
    if (sale && row.purpose === 'void')
      key = voidGroupBySale.get(sale) ?? `void:${sale}`;
    else if (refund) key = `refund:${refund}`;
    else if (sret) key = `sret:${sret}`;
    else if (purchase) key = `purchase:${purchase}`;
    else if (sale) key = `sale:${sale}`;
    paymentGroup.set(String(row.id), key);
  }

  const groupOf = ({ tbl, row }: RecoveredOp): string => {
    switch (tbl) {
      case 'sales':
        return `sale:${String(row.id)}`;
      case 'sale_lines':
        return `sale:${text(row.sale_id)}`;
      case 'refunds':
        return `refund:${String(row.id)}`;
      case 'refund_lines':
        return `refund:${text(row.refund_id)}`;
      case 'purchases':
        return `purchase:${String(row.id)}`;
      case 'purchase_lines':
        return `purchase:${text(row.purchase_id)}`;
      case 'supplier_returns':
        return `sret:${String(row.id)}`;
      case 'supplier_return_lines':
        return `sret:${text(row.return_id)}`;
      case 'sale_voids':
        return voidGroup(String(row.id));
      case 'payments':
        return paymentGroup.get(String(row.id)) ?? `pay:${String(row.id)}`;
      case 'expenses':
        return `expense:${String(row.id)}`;
      case 'audit_log': {
        const entity = text(row.entity);
        const id = text(row.entity_id);
        if (entity === 'sale_voids') return voidGroup(id);
        if (entity === 'refunds') return `refund:${id}`;
        if (entity === 'sales') return `sale:${id}`;
        if (entity === 'expenses') return `expense:${id}`;
        return `audit:${String(row.id)}`;
      }
      case 'ledger_entries': {
        const source = text(row.source_type);
        const id = text(row.source_id);
        if (source === 'sale') return `sale:${id}`;
        if (source === 'refund') return `refund:${id}`;
        if (source === 'void') return voidGroup(id);
        if (source === 'payment') return paymentGroup.get(id) ?? `pay:${id}`;
        if (source === 'purchase') return `purchase:${id}`;
        if (source === 'supplier_return') return `sret:${id}`;
        return `ledger:${String(row.id)}`;
      }
      case 'stock_movements': {
        const reason = text(row.reason_code);
        const id = text(row.ref_id);
        if (reason === 'sale') return `sale:${id}`;
        if (reason === 'refund_return') return `refund:${id}`;
        if (reason === 'void_return') return voidGroup(id);
        if (reason === 'purchase') return `purchase:${id}`;
        if (reason === 'supplier_return') return `sret:${id}`;
        return `movement:${String(row.id)}`;
      }
      default:
        return `row:${tbl}:${String(row.id)}`;
    }
  };

  const groups = new Map<string, RecoveredOp[]>();
  for (const item of rows) {
    const key = groupOf(item);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return [...groups.values()];
}

type RecoveredMaster = { tbl: MasterTable; row: SyncedRow; deleted: boolean };
type OutboxDraft = {
  tbl: MasterTable | LedgerTable;
  kind: 'insert' | 'upsert' | 'delete';
  row_id: string;
  row?: Record<string, unknown>;
  base_rev?: number;
  changed_fields?: string[];
  updated_by?: string | null;
  created_at: number;
};

const MASTER_SET = new Set<string>(MASTER_TABLES);

function masterDraft(item: RecoveredMaster, now: number): OutboxDraft {
  const row = opRow(item.tbl, item.row);
  const baseRev = Number(item.row.rev ?? 0);
  if (item.deleted) {
    return {
      tbl: item.tbl,
      kind: 'delete',
      row_id: item.row.id,
      base_rev: baseRev,
      updated_by:
        typeof item.row.updated_by === 'string' ? item.row.updated_by : null,
      created_at: Number(item.row.updated_at ?? item.row.created_at ?? now),
    };
  }
  return {
    tbl: item.tbl,
    kind: 'upsert',
    row_id: item.row.id,
    row,
    base_rev: baseRev,
    changed_fields: Object.keys(row).filter((key) => key !== 'id'),
    updated_by:
      typeof item.row.updated_by === 'string' ? item.row.updated_by : null,
    created_at: Number(item.row.updated_at ?? item.row.created_at ?? now),
  };
}

function ledgerDraft(
  row: SyncedRow,
  tbl: LedgerTable,
  now: number,
): OutboxDraft {
  return {
    tbl,
    kind: 'insert',
    row_id: row.id,
    row: opRow(tbl, row),
    created_at: Number(row.created_at ?? now),
  };
}

/** Staff rows that must be present in a transaction for its rows to pass the server checks. */
function staffRefs(row: SyncedRow | undefined): string[] {
  if (!row) return [];
  const out: string[] = [];
  for (const field of ['staff_id', 'updated_by']) {
    const value = row[field];
    if (typeof value === 'string') out.push(value);
  }
  return out;
}

/**
 * Restore recovery (03 §4.2): re-send own ledger rows created since the restore point as fresh
 * inserts, clear synced tables and caches (outbox kept), snapshot again. The snapshot state is
 * saved before clearing so a dropped connection resumes the download instead of leaving an
 * empty till. Recovered rows are grouped into document-sized transactions (≤ 200 ops).
 *
 * Master rows created/updated after the restore point are recovered too. The restored server
 * copy only contains rows that existed at the restore point; discarding a new customer,
 * product or staff member would make the recovered ledger rows fail their FKs or permissions.
 */
export async function restoreRecovery(
  db: BikriDb,
  restorePointAt: number,
  restoreEpoch: string,
  onProgress?: Progress,
): Promise<void> {
  await withSyncLock(db, () =>
    restoreRecoveryUnlocked(db, restorePointAt, restoreEpoch, onProgress),
  );
}

async function restoreRecoveryUnlocked(
  db: BikriDb,
  restorePointAt: number,
  restoreEpoch: string,
  onProgress?: Progress,
): Promise<boolean> {
  const device = await deviceInfo(db);
  const startingEpoch = await getKv<string | null>(db, 'restore_epoch', null);
  const now = Date.now();
  if (device) {
    const start = await tillRequest<
      {
        snapshot_seq: number;
        tables: { tbl: string; rows: number }[];
      } & StatusPayload
    >(db, '/sync/snapshot');
    await applyStatus(db, start);
    await db.transaction('rw', [db.kv, db.kv_runtime], async (tx) => {
      await tx.table('kv_runtime').put({
        key: 'snapshot_state',
        value: {
          seq: start.snapshot_seq,
          tables: start.tables,
          index: 0,
          after: '',
          done: 0,
        } satisfies SnapshotState,
      });
      await bumpDataRevision(tx);
    });
  }
  try {
    await db.transaction('rw', db.tables, async (tx) => {
      // Another tab may have completed a recovery while this one waited for the pull
      // lock (or on a browser without Web Locks). Do not clear its fresh snapshot.
      const storedEpoch = (await db.kv.get('restore_epoch'))?.value ?? null;
      if (storedEpoch !== startingEpoch) return;
      const recoveredRows: RecoveredOp[] = [];
      // Stream the outbox instead of materialising every queued payload while the
      // full-database restore-recovery lock is held.
      const queued = new Set<string>();
      const failedTx = new Set<string>();
      await db.outbox.each((entry) => {
        if (entry.status === 'pending' || entry.status === 'sending')
          queued.add(`${entry.tbl}:${entry.row_id}`);
        else if (entry.status === 'failed') failedTx.add(entry.tx_id);
      });
      // A failed transaction was rejected and must not be re-sent automatically, but its
      // local rows must survive the clear below: the user still has to Retry or Discard it
      // (Settings → Sync). A partially-failed transaction has pending siblings sharing the
      // failed tx_id; keep every sibling (document plus lines), not only failed rows.
      const failedKeys = new Set<string>();
      if (failedTx.size > 0) {
        const siblings = await db.outbox
          .where('tx_id')
          .anyOf([...failedTx])
          .toArray();
        for (const entry of siblings)
          failedKeys.add(`${entry.tbl}:${entry.row_id}`);
      }
      if (device) {
        const recovered = new Map<string, Set<string>>();
        const lineParents: Record<string, { table: string; field: string }> = {
          sale_lines: { table: 'sales', field: 'sale_id' },
          refund_lines: { table: 'refunds', field: 'refund_id' },
          purchase_lines: { table: 'purchases', field: 'purchase_id' },
          supplier_return_lines: {
            table: 'supplier_returns',
            field: 'return_id',
          },
        };
        // Parent documents only: bounded by the restore point via the local
        // `created_at` index instead of loading every sale/refund/purchase ever.
        for (const tbl of PULLED_TABLES) {
          if (!isLedgerTable(tbl) || lineParents[tbl]) continue;
          const rows = (await db
            .table(tbl)
            .where('created_at')
            .aboveOrEqual(restorePointAt)
            .toArray()) as SyncedRow[];
          for (const row of rows) {
            if (
              row.device_id !== device.id ||
              // The Worker alone can author this receipt. Replaying it as a
              // client audit would reject the sale it is grouped with.
              (tbl === 'audit_log' && row.action === 'sale_recovered') ||
              // A generated over-restock correction is recomputed by the Worker when the
              // refund/void it offsets is replayed; replaying the stale correction would
              // double-apply the offset. Manual entry_fix adjustments use
              // ref_type='adjustment' and stay recoverable.
              (tbl === 'stock_movements' &&
                isServerRestockCorrection(
                  row as unknown as Record<string, unknown>,
                )) ||
              queued.has(`${tbl}:${row.id}`) ||
              failedKeys.has(`${tbl}:${row.id}`)
            )
              continue;
            const set = recovered.get(tbl) ?? new Set<string>();
            set.add(String(row.id));
            recovered.set(tbl, set);
            recoveredRows.push({ tbl: tbl as LedgerTable, row });
          }
        }
        // Child lines only for the parents recovered above (100 ids per index range).
        for (const [tbl, parent] of Object.entries(lineParents)) {
          if (!isLedgerTable(tbl)) continue;
          const ids = [...(recovered.get(parent.table) ?? [])];
          for (let at = 0; at < ids.length; at += 100) {
            const chunk = ids.slice(at, at + 100);
            const rows = (await db
              .table(tbl)
              .where(parent.field)
              .anyOf(chunk)
              .toArray()) as SyncedRow[];
            for (const row of rows) {
              if (
                queued.has(`${tbl}:${row.id}`) ||
                failedKeys.has(`${tbl}:${row.id}`)
              )
                continue;
              recoveredRows.push({ tbl: tbl as LedgerTable, row });
            }
          }
        }
      }
      // Master rows created or updated after the restore point are not in the restored
      // server copy. Re-send them first so recovered sales/payments/expenses have their
      // customer, product, category and staff references.
      const masterRows: RecoveredMaster[] = [];
      for (const tbl of SYNC_IMPORT_ORDER) {
        if (!MASTER_SET.has(tbl)) continue;
        // Stream master rows instead of materialising the whole table under the
        // restore-recovery lock; only rows touched after the restore point are kept.
        await db.table(tbl as MasterTable).each((candidate) => {
          const row = candidate as SyncedRow;
          const created = Number(row.created_at ?? 0);
          const updated = Number(row.updated_at ?? 0);
          const deleted = row.deleted_at ? Number(row.deleted_at) : 0;
          if (Math.max(created, updated, deleted) < restorePointAt) return;
          // Staff rows are included even when an outbox entry exists so a new cashier can
          // be placed in the same transaction as the rows they created. Other rows already
          // queued keep their original transaction.
          if (failedKeys.has(`${tbl}:${row.id}`)) return;
          if (tbl !== 'staff' && queued.has(`${tbl}:${row.id}`)) return;
          masterRows.push({
            tbl: tbl as MasterTable,
            row,
            deleted: row.deleted_at != null,
          });
        });
      }

      const masterByKey = new Map<string, RecoveredMaster>();
      for (const item of masterRows) {
        masterByKey.set(`${item.tbl}:${item.row.id}`, item);
      }

      // A tracked product's last_cost will be recomputed by the recovered costed
      // movement; sending the old value in a separate transaction would need the
      // delivery in the same group and could be rejected (POS-H5).
      const costedProducts = new Set<string>();
      for (const { tbl, row } of recoveredRows) {
        if (tbl === 'stock_movements' && row.unit_cost != null)
          costedProducts.add(String(row.product_id ?? ''));
      }
      for (let index = 0; index < masterRows.length; index += 1) {
        const item = masterRows[index];
        if (
          item?.tbl !== 'products' ||
          Number(item.row.track_stock ?? 0) !== 1 ||
          !costedProducts.has(String(item.row.id))
        )
          continue;
        const row = { ...item.row };
        delete row.last_cost;
        const updated = { ...item, row };
        masterRows[index] = updated;
        masterByKey.set(`${updated.tbl}:${updated.row.id}`, updated);
      }

      const openingRows = recoveredRows.filter(
        ({ row }) => row.source_type === 'opening',
      );
      const openingKeys = new Set<string>();
      const missingParties: { table: 'customers' | 'suppliers'; id: string }[] =
        [];
      for (const { row } of openingRows) {
        const partyTable =
          row.party_type === 'customer' ? 'customers' : 'suppliers';
        const partyId = String(row.party_id);
        openingKeys.add(`${partyTable}:${partyId}`);
        if (!masterByKey.has(`${partyTable}:${partyId}`)) {
          missingParties.push({ table: partyTable, id: partyId });
        }
      }
      if (missingParties.length > 0) {
        const custIds = [
          ...new Set(
            missingParties
              .filter((p) => p.table === 'customers')
              .map((p) => p.id),
          ),
        ];
        const supIds = [
          ...new Set(
            missingParties
              .filter((p) => p.table === 'suppliers')
              .map((p) => p.id),
          ),
        ];
        const [custRows, supRows] = await Promise.all([
          custIds.length > 0
            ? (db.customers.bulkGet(custIds) as Promise<
                (SyncedRow | undefined)[]
              >)
            : Promise.resolve([]),
          supIds.length > 0
            ? (db.suppliers.bulkGet(supIds) as Promise<
                (SyncedRow | undefined)[]
              >)
            : Promise.resolve([]),
        ]);
        for (const party of custRows) {
          if (!party) continue;
          const item: RecoveredMaster = {
            tbl: 'customers',
            row: party,
            deleted: party.deleted_at != null,
          };
          masterRows.push(item);
          masterByKey.set(`customers:${party.id}`, item);
        }
        for (const party of supRows) {
          if (!party) continue;
          const item: RecoveredMaster = {
            tbl: 'suppliers',
            row: party,
            deleted: party.deleted_at != null,
          };
          masterRows.push(item);
          masterByKey.set(`suppliers:${party.id}`, item);
        }
      }

      const newStaff = new Map(
        masterRows
          .filter((item) => item.tbl === 'staff')
          .map((item) => [item.row.id, item] as const),
      );
      // A transaction is built from whole units. A unit is one document (sale + lines +
      // payment + ledger, an opening balance with its party, …) or one master row, so the
      // Worker's in-group checks keep seeing the rows together. Units are packed up to the
      // op limit; a new staff row is copied into every transaction whose rows reference it
      // because the Worker plans the whole push against the state before the push.
      const units: { drafts: OutboxDraft[]; staff: Set<string> }[] = [];
      const referencedStaff = new Set<string>();
      const addUnit = (
        drafts: OutboxDraft[],
        rows: (SyncedRow | undefined)[],
      ) => {
        const staff = new Set<string>();
        for (const row of rows) {
          for (const id of staffRefs(row)) {
            if (!newStaff.has(id)) continue;
            staff.add(id);
            referencedStaff.add(id);
          }
        }
        units.push({ drafts, staff });
      };

      // An opening balance needs its party row in the same transaction: the Worker's
      // opening check accepts only a party in the same op group.
      for (const { row } of openingRows) {
        const partyTable =
          row.party_type === 'customer' ? 'customers' : 'suppliers';
        const party = masterByKey.get(`${partyTable}:${row.party_id}`);
        const drafts = party ? [masterDraft(party, now)] : [];
        drafts.push(ledgerDraft(row, 'ledger_entries', now));
        addUnit(drafts, [party?.row, row]);
      }

      const recipeByBundle = new Map<string, RecoveredMaster[]>();
      for (const item of masterRows) {
        if (item.tbl !== 'bundle_items') continue;
        const bundleId = String(item.row.bundle_id ?? '');
        let list = recipeByBundle.get(bundleId);
        if (!list) {
          list = [];
          recipeByBundle.set(bundleId, list);
        }
        list.push(item);
      }
      const usedRecipe = new Set<string>();
      for (const item of masterRows) {
        if (
          item.tbl === 'staff' ||
          item.tbl === 'bundle_items' ||
          item.tbl === 'quotations' ||
          item.tbl === 'quotation_lines'
        )
          continue;
        if (openingKeys.has(`${item.tbl}:${item.row.id}`)) continue;
        const drafts = [masterDraft(item, now)];
        const rows: SyncedRow[] = [item.row];
        if (item.tbl === 'products' && String(item.row.kind) === 'bundle') {
          for (const recipe of recipeByBundle.get(String(item.row.id)) ?? []) {
            drafts.push(masterDraft(recipe, now));
            rows.push(recipe.row);
            usedRecipe.add(String(recipe.row.id));
          }
        }
        addUnit(drafts, rows);
      }
      // A recipe row whose bundle product is not being re-sent (it already exists on
      // the restored server) still needs its own unit.
      for (const item of masterRows) {
        if (item.tbl !== 'bundle_items') continue;
        if (usedRecipe.has(String(item.row.id))) continue;
        addUnit([masterDraft(item, now)], [item.row]);
      }

      // Quotations are one document, like a sale: the header and every line must travel
      // in the same transaction. A new quote may need to be created open first, then
      // transitioned after its converted sale; a terminal quote whose conversion predates
      // the restore point is already on the server and needs no recovery (POS-C1).
      const quoteItems = masterRows.filter((item) => item.tbl === 'quotations');
      const quoteLineItems = masterRows.filter(
        (item) => item.tbl === 'quotation_lines',
      );
      const quoteLinesByQuote = new Map<string, RecoveredMaster[]>();
      for (const item of quoteLineItems) {
        const qid = String(item.row.quote_id ?? '');
        let list = quoteLinesByQuote.get(qid);
        if (!list) {
          list = [];
          quoteLinesByQuote.set(qid, list);
        }
        list.push(item);
      }
      // Quote overrides are part of the quote document: the Worker's header check reads
      // them from the same transaction. Pull them out of the generic audit group and
      // attach them to the quote unit (POS-H3).
      const quoteAuditByQuote = new Map<string, RecoveredOp[]>();
      const otherLedger = recoveredRows.filter(({ tbl, row }) => {
        if (row.source_type === 'opening') return false;
        if (
          tbl === 'audit_log' &&
          row.action === 'override' &&
          row.entity === 'quotations' &&
          typeof row.entity_id === 'string'
        ) {
          const list = quoteAuditByQuote.get(row.entity_id) ?? [];
          list.push({ tbl, row });
          quoteAuditByQuote.set(row.entity_id, list);
          return false;
        }
        return true;
      });
      const recoveredQuotes = new Set(
        quoteItems.map((item) => String(item.row.id)),
      );
      const orphanQuoteIds = [
        ...new Set(
          quoteLineItems
            .map((item) => String(item.row.quote_id ?? ''))
            .filter(
              (id) =>
                id !== '' &&
                !recoveredQuotes.has(id) &&
                !queued.has(`quotations:${id}`) &&
                !failedKeys.has(`quotations:${id}`),
            ),
        ),
      ];
      const orphanHeaders =
        orphanQuoteIds.length > 0
          ? ((await db.quotations.bulkGet(orphanQuoteIds)) as (
              | SyncedRow
              | undefined
            )[])
          : [];
      const activeLinesByQuote = new Map<string, SyncedRow[]>();
      const allQuoteIdsToLoad = [
        ...quoteItems.map((item) => String(item.row.id)),
        ...orphanHeaders
          .filter((h): h is SyncedRow => h !== undefined)
          .map((h) => String(h.id)),
      ];
      for (let at = 0; at < allQuoteIdsToLoad.length; at += 100) {
        const chunk = allQuoteIdsToLoad.slice(at, at + 100);
        const rows = (await db.quotation_lines
          .where('quote_id')
          .anyOf(chunk)
          .toArray()) as SyncedRow[];
        for (const line of rows) {
          if (line.deleted_at !== null && line.deleted_at !== undefined)
            continue;
          const qid = String(line.quote_id ?? '');
          let list = activeLinesByQuote.get(qid);
          if (!list) {
            list = [];
            activeLinesByQuote.set(qid, list);
          }
          list.push(line);
        }
      }
      const quoteTransitions: RecoveredMaster[] = [];
      const addQuoteDocument = (
        quote: SyncedRow,
        transition: RecoveredMaster | null,
      ) => {
        const quoteId = String(quote.id);
        const status = String(quote.status ?? 'open');
        const terminalAt =
          status === 'converted'
            ? Number(quote.converted_at ?? 0)
            : status === 'cancelled'
              ? Number(quote.cancelled_at ?? 0)
              : 0;
        if (status !== 'open' && terminalAt > 0 && terminalAt <= restorePointAt)
          return;
        const created = Number(quote.created_at ?? 0);
        const isNew = created >= restorePointAt;
        // A quote created on another till is that till's document to recover; this till
        // cannot satisfy the server's creator-device rule for a new quote. Drop its
        // override audits too: the server will not have the quote to attach them to.
        if (isNew && String(quote.device_id ?? '') !== device?.id) {
          quoteAuditByQuote.delete(quoteId);
          return;
        }
        const activeLines = activeLinesByQuote.get(quoteId) ?? [];
        const deletedLines = (quoteLinesByQuote.get(quoteId) ?? []).filter(
          (line) =>
            line.deleted &&
            // A line created after the restore point does not exist in the restored
            // snapshot. Re-sending its delete rejects the quote (POS-H3).
            !isNew &&
            Number(line.row.created_at ?? 0) < restorePointAt,
        );
        const auditRows = quoteAuditByQuote.get(quoteId) ?? [];
        quoteAuditByQuote.delete(quoteId);
        const openRow: SyncedRow =
          status === 'open'
            ? quote
            : {
                ...quote,
                status: 'open',
                converted_sale_id: null,
                converted_at: null,
                cancelled_reason: '',
                cancelled_at: null,
              };
        const drafts = [
          masterDraft({ tbl: 'quotations', row: openRow, deleted: false }, now),
          ...activeLines.map((line) =>
            masterDraft(
              { tbl: 'quotation_lines', row: line, deleted: false },
              now,
            ),
          ),
          ...deletedLines.map((line) => masterDraft(line, now)),
          ...auditRows.map(({ row }) => ledgerDraft(row, 'audit_log', now)),
        ];
        addUnit(drafts, [
          openRow,
          ...activeLines,
          ...deletedLines.map((line) => line.row),
          ...auditRows.map(({ row }) => row),
        ]);
        if (status !== 'open' && transition) quoteTransitions.push(transition);
      };
      for (const item of quoteItems) addQuoteDocument(item.row, item);
      // A line can be newer than its parent quote (a line-only edit from an older
      // client). Recover it with the local header instead of dropping the line.
      for (const header of orphanHeaders) {
        if (!header) continue;
        addQuoteDocument(header, {
          tbl: 'quotations',
          row: header,
          deleted: false,
        });
      }

      // An override audit row whose quote had no recoverable header (for example the
      // quote was already open on the server) still has to reach the server.
      for (const rows of quoteAuditByQuote.values()) {
        addUnit(
          rows.map(({ row }) => ledgerDraft(row, 'audit_log', now)),
          rows.map(({ row }) => row),
        );
      }
      for (const group of recoveryGroups(otherLedger)) {
        addUnit(
          group.map(({ tbl, row }) => ledgerDraft(row, tbl, now)),
          group.map(({ row }) => row),
        );
      }
      // A converted quote's transition must see its sale in D1; cancelled quotes only
      // need the open document above. Both run after the ledger units.
      for (const item of quoteTransitions)
        addUnit([masterDraft(item, now)], [item.row]);

      // A new staff member with no rows of their own still has to be restored.
      for (const item of newStaff.values()) {
        if (referencedStaff.has(item.row.id)) continue;
        addUnit([masterDraft(item, now)], [item.row]);
      }

      await db.kv.put({ key: RECOVERY_KEY, value: true });
      for (const unit of units) {
        // One transaction per document/unit: a rejected unit cannot quarantine the
        // other recovered rows, and a bundle product stays with its recipe (POS-H5).
        const txId = newId(now);
        const drafts: OutboxDraft[] = [];
        for (const id of unit.staff) {
          const staff = newStaff.get(id);
          if (staff) drafts.push(masterDraft(staff, now));
        }
        drafts.push(...unit.drafts);
        if (drafts.length > MAX_OPS_PER_TX)
          throw new Error('restore recovery unit exceeds the op limit');
        const entries = drafts.map((draft) => ({
          op_id: newId(now),
          tx_id: txId,
          ...draft,
          status: 'pending' as const,
          attempts: 0,
          recovery: true,
        }));
        if (entries.length > 0) await db.outbox.bulkAdd(entries);
      }
      // Capture the failed transactions' local rows and restore points before the clear.
      const pulled = new Set<string>(PULLED_TABLES);
      const preserved: { tbl: string; row: SyncedRow }[] = [];
      for (const key of failedKeys) {
        const at = key.indexOf(':');
        const tbl = key.slice(0, at);
        const id = key.slice(at + 1);
        if (at < 0 || id === '' || !pulled.has(tbl)) continue;
        const row = (await db.table(tbl).get(id)) as SyncedRow | undefined;
        if (row) preserved.push({ tbl, row });
      }
      const preservedShadows: {
        tbl: string;
        id: string;
        row: SyncedRow;
        source?: 'local' | 'server';
      }[] = [];
      for (const key of failedKeys) {
        const at = key.indexOf(':');
        if (at < 0) continue;
        const tbl = key.slice(0, at);
        const id = key.slice(at + 1);
        if (!pulled.has(tbl) || id === '') continue;
        const shadow = await db.pull_shadow.get([tbl, id]);
        // `pull_shadow` rows are raw op payloads; snapshots only preserve shadows
        // that already have an id (every synced row does).
        if (shadow && typeof (shadow.row as { id?: unknown }).id === 'string')
          preservedShadows.push({
            tbl: shadow.tbl,
            id: shadow.id,
            row: shadow.row as SyncedRow,
            ...(shadow.source === undefined ? {} : { source: shadow.source }),
          });
      }
      await Promise.all([
        ...PULLED_TABLES.map((tbl) => db.table(tbl).clear()),
        db.stock_levels.clear(),
        db.party_balances.clear(),
        db.pull_shadow.clear(),
      ]);
      // A failed action stays visible and discardable after the restore, instead of being
      // silently deleted from the till while its outbox entry survives.
      if (preserved.length > 0) {
        await Promise.all(
          preserved.map(({ tbl, row }) => db.table(tbl).put(row)),
        );
      }
      if (preservedShadows.length > 0)
        await db.pull_shadow.bulkPut(preservedShadows);
      await db.kv.put({ key: 'pull_cursor', value: 0 });
      await db.kv.put({ key: 'restore_epoch', value: restoreEpoch });
      await bumpDataRevision(tx);
    });
  } catch (error) {
    // Keep the snapshot checkpoint while recovery is pending so the next pull resumes it.
    if (!(await getKv<boolean>(db, RECOVERY_KEY, false)))
      await db.kv_runtime.delete('snapshot_state');
    throw error;
  }
  // Resumes the snapshot state saved before the clear, even if the previous attempt failed.
  return runSnapshotUnlocked(db, onProgress);
}
