/**
 * Applies server rows to the till (03 §4.2): a row with a pending local op stays local and is kept
 * in pull_shadow; ledger rows new to this till update the stock / balance caches.
 */
import { isLedgerTable } from '@bikri/core';
import type { SyncedRow } from '@bikri/db';
import type { Table, Transaction } from 'dexie';
import {
  applyLedgerEntries,
  applyPurchaseDates,
  applyStockMovements,
  recomputeLastSoldDates,
} from '../data/caches.ts';
import { bumpDataRevision } from '../data/exportRevision.ts';
import {
  invalidateReportDates,
  reportDateForRow,
} from '../data/reportCacheKeys.ts';
import { SALE_STATUS_RANK } from '../lib/saleStatus.ts';
import { isPulledTable } from './tables.ts';

export type ServerRow = { tbl: string; row: SyncedRow };

/** A pulled row that cannot be stored (03 §4.2): quarantined, not retried forever. */
export class PullRowError extends Error {
  readonly tbl: string;
  readonly id: string;
  constructor(message: string, tbl: string, id: string) {
    super(message);
    this.name = 'PullRowError';
    this.tbl = tbl;
    this.id = id;
  }
}

/** The shared row shape: scalar columns only, safe integers, bounded strings and a ULID id. */
function assertServerRow(tbl: string, row: SyncedRow): void {
  if (
    row === null ||
    typeof row !== 'object' ||
    typeof row.id !== 'string' ||
    row.id === ''
  )
    throw new PullRowError('missing id', tbl, '');
  for (const [column, value] of Object.entries(row)) {
    if (value === null) continue;
    if (typeof value === 'string') {
      if (value.length > 4_000)
        throw new PullRowError(`column ${column} is too long`, tbl, row.id);
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value))
        throw new PullRowError(
          `column ${column} is not an integer`,
          tbl,
          row.id,
        );
      continue;
    }
    if (typeof value === 'boolean') continue;
    throw new PullRowError(`column ${column} is not a scalar`, tbl, row.id);
  }
}

/**
 * A local refund or void updates `sales.status` without an outbox op (the server derives it),
 * so a pull can deliver the server's older status while the refund is still unsynced. Keep the
 * local status when it is further along; the server's newer status wins once it catches up.
 */
function keepLocalSaleStatus(
  server: SyncedRow,
  local: SyncedRow | undefined,
): SyncedRow {
  if (local === undefined) return server;
  const serverStatus = String(server.status ?? '');
  const localStatus = String(local.status ?? '');
  return (SALE_STATUS_RANK[localStatus] ?? 0) >
    (SALE_STATUS_RANK[serverStatus] ?? 0)
    ? { ...server, status: localStatus }
    : server;
}

/**
 * The server does not store `refund_lines.business_date`, `product_id` or
 * `bundle_id` (till-only columns, Dexie V10/V23), so derive them from the refund
 * and the original sale line before the row is stored or parked in `pull_shadow`.
 */
async function withRefundDates(
  tx: Transaction,
  rows: ServerRow[],
): Promise<ServerRow[]> {
  const lineRows = rows.filter((entry) => entry.tbl === 'refund_lines');
  if (lineRows.length === 0) return rows;
  const refundIds = [
    ...new Set(lineRows.map((entry) => String(entry.row.refund_id))),
  ];
  const saleLineIds = [
    ...new Set(
      lineRows.map((entry) => String(entry.row.sale_line_id)).filter(Boolean),
    ),
  ];
  const dates = new Map<string, string>();
  // The refund header and its lines normally arrive on the same pull page, before
  // either is written. Read the incoming refunds first; the table lookup alone used
  // to miss them and store every line without its business_date.
  for (const entry of rows) {
    if (entry.tbl !== 'refunds') continue;
    const id = entry.row.id;
    const date = entry.row.business_date;
    if (typeof id === 'string' && typeof date === 'string' && date !== '')
      dates.set(id, date);
  }
  const missingRefunds = refundIds.filter((id) => !dates.has(id));
  const saleLines = new Map<string, SyncedRow>();
  for (const entry of rows) {
    if (entry.tbl !== 'sale_lines') continue;
    const id = entry.row.id;
    if (typeof id === 'string') saleLines.set(id, entry.row as SyncedRow);
  }
  const missingLines = saleLineIds.filter((id) => !saleLines.has(id));
  const [missingRefundRows, missingLineRows] = await Promise.all([
    missingRefunds.length > 0
      ? (tx.table('refunds') as Table<SyncedRow, string>).bulkGet(
          missingRefunds,
        )
      : Promise.resolve([]),
    missingLines.length > 0
      ? (tx.table('sale_lines') as Table<SyncedRow, string>).bulkGet(
          missingLines,
        )
      : Promise.resolve([]),
  ]);
  for (const refund of missingRefundRows)
    if (refund) dates.set(String(refund.id), String(refund.business_date));
  for (const line of missingLineRows)
    if (line) saleLines.set(String(line.id), line);
  if (dates.size === 0 && saleLines.size === 0) return rows;
  return rows.map((entry) => {
    if (entry.tbl !== 'refund_lines') return entry;
    const row = entry.row;
    let next = row;
    const date = dates.get(String(row.refund_id));
    if (date !== undefined && row.business_date !== date)
      next = { ...next, business_date: date };
    const saleLine = saleLines.get(String(row.sale_line_id));
    if (saleLine) {
      const productId = saleLine.product_id ?? null;
      const bundleId = saleLine.bundle_id ?? null;
      if (next.product_id !== productId || next.bundle_id !== bundleId)
        next = { ...next, product_id: productId, bundle_id: bundleId };
    }
    return next === row ? entry : { tbl: entry.tbl, row: next };
  });
}

/** Must run inside a rw transaction over the touched tables, outbox, pull_shadow and caches. */
export async function mergeRows(
  tx: Transaction,
  incoming: ServerRow[],
  opts: { caches: boolean; snapshot?: boolean },
): Promise<number> {
  if (incoming.length === 0) return 0;
  const rows = await withRefundDates(tx, incoming);
  const outbox = tx.table('outbox') as Table<
    { tbl: string; row_id: string; status?: string },
    number
  >;
  const ids = rows.map((r) => [r.tbl, r.row.id] as [string, string]);
  let pending: { tbl: string; row_id: string; status?: string }[];
  if (ids.length <= 200) {
    // A normal pull page touches a few rows; check pending+sending via the `status` index
    // rather than `outbox.count()` so retained `failed` rows don't force 200 `anyOf`
    // probes on every pull page (`H12`).
    const [pendingCount, sendingCount] = await Promise.all([
      outbox.where('status').equals('pending').count(),
      outbox.where('status').equals('sending').count(),
    ]);
    pending =
      pendingCount + sendingCount === 0
        ? []
        : await outbox.where('[tbl+row_id]').anyOf(ids).toArray();
  } else {
    // A page is up to 500 rows; one probe per row is the wrong shape (one index range
    // per key). A small outbox is cheaper to scan once. If the outbox is itself a large
    // offline backlog, keep the keyed probe: reading thousands of full op payloads for
    // every page would be worse.
    // Two native counts/reads, not `anyOf('pending','sending')`: Dexie's anyOf falls
    // back to one cursor request per row on a duplicate-heavy status index (D-228).
    const [pendingCount, sendingCount] = await Promise.all([
      outbox.where('status').equals('pending').count(),
      outbox.where('status').equals('sending').count(),
    ]);
    const total = pendingCount + sendingCount;
    if (total === 0) {
      // Initial enrolment merges thousands of pages against an empty outbox; do not
      // load two empty arrays for each one.
      pending = [];
    } else if (total <= 2_000) {
      const [pendingRows, sendingRows] = await Promise.all([
        outbox.where('status').equals('pending').toArray(),
        outbox.where('status').equals('sending').toArray(),
      ]);
      pending = [...pendingRows, ...sendingRows];
    } else {
      pending = await outbox.where('[tbl+row_id]').anyOf(ids).toArray();
    }
  }
  const pendingKeys = new Set<string>();
  for (const p of pending) {
    // A failed op will not be pushed until the user retries it, so it must not hide
    // every later server change for the same row.
    if (p.status !== 'pending' && p.status !== 'sending') continue;
    pendingKeys.add(`${p.tbl}\u0000${p.row_id}`);
  }

  const applied: ServerRow[] = [];
  const shadows: {
    tbl: string;
    id: string;
    row: SyncedRow;
    source: 'server';
  }[] = [];
  for (const { tbl, row } of rows) {
    if (!isPulledTable(tbl)) continue;
    assertServerRow(tbl, row);
    if (pendingKeys.has(`${tbl}\u0000${row.id}`)) {
      shadows.push({ tbl, id: row.id, row, source: 'server' });
      continue;
    }
    applied.push({ tbl, row });
  }
  if (shadows.length > 0) {
    const shadowTable = tx.table('pull_shadow') as Table<
      { tbl: string; id: string; row: SyncedRow; source?: 'local' | 'server' },
      [string, string]
    >;
    if (shadows.length === 1)
      await shadowTable.put(shadows[0] as (typeof shadows)[number]);
    else await shadowTable.bulkPut(shadows);
  }

  const byTable = new Map<string, SyncedRow[]>();
  for (const { tbl, row } of applied) {
    const list = byTable.get(tbl) ?? [];
    list.push(row);
    byTable.set(tbl, list);
  }

  const storedPurchases: SyncedRow[] = [];
  const voidedSaleIds: string[] = [];
  for (const [tbl, list] of byTable) {
    const table = tx.table(tbl) as Table<SyncedRow, string>;
    // A single row uses put() so the row-by-row quarantine path still sees the real
    // ConstraintError (bulkPut wraps it in a BulkError, which hides a sale_voids
    // sale_id collision from the recovery logic).
    const write = async (rows: SyncedRow[]) => {
      if (rows.length === 1) await table.put(rows[0] as SyncedRow);
      else await table.bulkPut(rows);
    };
    let had: boolean[] | null = null;
    if (
      opts.caches &&
      (tbl === 'stock_movements' || tbl === 'ledger_entries')
    ) {
      const existing = await table.bulkGet(list.map((row) => row.id));
      had = existing.map((row) => row !== undefined);
    }
    if (tbl === 'sales') {
      // A sale is fetched even during a snapshot because its status is derived locally.
      // On a snapshot page, prove the page's primary-key range is disjoint from local
      // sales with one key lookup before skipping the per-row status read. If any local
      // key overlaps, keep the existing status-preserving path.
      let disjointSnapshot = false;
      if (opts.snapshot === true && list.length > 0) {
        let minId = String(list[0]?.id ?? '');
        let maxId = minId;
        for (const row of list) {
          const id = String(row.id);
          if (id < minId) minId = id;
          if (id > maxId) maxId = id;
        }
        const overlap = await table
          .where(':id')
          .between(minId, maxId, true, true)
          .limit(1)
          .firstKey();
        disjointSnapshot = overlap === undefined;
      }
      if (disjointSnapshot) {
        await write(list);
      } else if ((await table.count()) === 0) {
        await write(list);
      } else {
        const locals = await table.bulkGet(list.map((row) => row.id));
        await write(
          list.map((row, index) => keepLocalSaleStatus(row, locals[index])),
        );
      }
    } else {
      await write(list);
    }
    // The server row is now live; a pre-edit restore point would roll it back if the
    // owner later discards a failed op (POS-H4).
    const shadowTable = tx.table('pull_shadow') as Table<
      { tbl: string; id: string },
      [string, string]
    >;
    // Ledger rows are never edited locally, so they never populate pull_shadow; deleting
    // a key per applied row was pure write traffic on every pull page (H11).
    if (!isLedgerTable(tbl) && (await shadowTable.count()) > 0) {
      await shadowTable.bulkDelete(
        list.map((row) => [tbl, row.id] as [string, string]),
      );
    }

    // A device moved to another branch (or renamed) keeps its local identity; the
    // next invoice must use the new code, not the one stored at enrolment.
    if (tbl === 'devices') {
      const stored = (await tx.table('kv').get('device')) as
        | { value?: { id?: string } }
        | undefined;
      const local = stored?.value?.id
        ? list.find((row) => row.id === stored.value?.id)
        : undefined;
      if (stored?.value?.id && local) {
        await tx.table('kv').put({
          key: 'device',
          value: {
            ...stored.value,
            name: local.name,
            code: local.device_code,
            branch_id: local.branch_id,
            is_admin: local.is_admin === 1,
          },
        });
      }
    }

    if (opts.caches && tbl === 'stock_movements') {
      // Only newly stored movements move the cache; a replayed row must not double-count.
      const fresh = list.filter((_, index) => !had?.[index]);
      await applyStockMovements({ table: (name) => tx.table(name) }, fresh);
    }
    if (opts.caches && tbl === 'sale_voids') {
      // Defer the recompute until every table on this page has been stored: a void can
      // arrive before a replacement sale's `sale_lines` in first-seen table order.
      for (const row of list) voidedSaleIds.push(String(row.sale_id));
    }
    if (opts.caches && tbl === 'ledger_entries') {
      const fresh = list.filter((_, index) => !had?.[index]);
      // Chronological order lets the cache take the incremental path for new debits.
      const ordered = [...fresh].sort(
        (a, b) =>
          Number(a.created_at ?? 0) - Number(b.created_at ?? 0) ||
          String(a.id).localeCompare(String(b.id)),
      );
      await applyLedgerEntries({ table: (name) => tx.table(name) }, ordered);
    }
    if (opts.caches && tbl === 'purchases') storedPurchases.push(...list);
  }
  if (opts.caches && voidedSaleIds.length > 0) {
    // A pulled void can make the product's latest sale invalid; the slow-mover cache
    // must not keep the voided date (H7). Read after the byTable loop so same-page
    // replacement lines are visible.
    const ids = [...new Set(voidedSaleIds)];
    const lines = (await tx
      .table('sale_lines')
      .where('sale_id')
      .anyOf(ids)
      .toArray()) as SyncedRow[];
    await recomputeLastSoldDates(
      { table: (name) => tx.table(name) },
      lines
        .map((line) =>
          typeof line.product_id === 'string' ? line.product_id : '',
        )
        .filter((id) => id !== ''),
    );
  }
  if (storedPurchases.length > 0)
    await applyPurchaseDates(
      { table: (name) => tx.table(name) },
      storedPurchases,
    );
  // Snapshot pages advance a single revision at the end of the snapshot instead of
  // invalidating every kv observer on each of the ~2,500 pages.
  if (applied.length > 0 && opts.snapshot !== true) await bumpDataRevision(tx);
  if (opts.snapshot !== true) {
    const reportDates = new Set<string>();
    const refundLineIds = new Set<string>();
    const saleLineIds = new Set<string>();
    for (const { tbl, row } of applied) {
      const date = reportDateForRow(tbl, row);
      if (date !== undefined) reportDates.add(date);
      if (tbl === 'refund_lines' && typeof row.sale_line_id === 'string')
        refundLineIds.add(row.sale_line_id);
      if (tbl === 'sale_lines' && typeof row.id === 'string')
        saleLineIds.add(row.id);
    }
    // A late refund (or a sale line it belongs to) changes the chronological cumulative
    // share of every later refund on the same line, not only the incoming row's date.
    // New sale lines on a pull page cannot already have refund lines unless the same
    // page carries refund_lines, so skip the range lookup for plain sale pages.
    const lineIds = [...new Set([...refundLineIds, ...saleLineIds])];
    if (lineIds.length > 0 && refundLineIds.size > 0) {
      const related = (await tx
        .table('refund_lines')
        .where('sale_line_id')
        .anyOf(lineIds)
        .toArray()) as SyncedRow[];
      for (const line of related) {
        const date = reportDateForRow('refund_lines', line);
        if (date !== undefined) reportDates.add(date);
      }
    }
    if (reportDates.size > 0)
      await invalidateReportDates(
        { table: (name) => tx.table(name) },
        reportDates,
      );
  }
  return applied.length;
}

/**
 * Table names a merge transaction needs (plus kv for the cursor). Snapshot pages disable
 * caches and rebuild them once at the end, so they must not lock the cache stores (or
 * the ledger/movement stores they would not touch) on every page.
 */
export function mergeScope(tbls: Iterable<string>, caches = false): string[] {
  const names = new Set<string>(['outbox', 'pull_shadow', 'kv']);
  const tables = new Set(tbls);
  if (caches) {
    if (tables.has('stock_movements')) names.add('stock_levels');
    if (tables.has('ledger_entries') || tables.has('purchases'))
      names.add('party_balances');
    // Recomputing a voided product's latest sale reads its lines and updates the level.
    if (tables.has('sale_voids')) {
      names.add('sale_lines');
      names.add('stock_levels');
    }
  }
  for (const t of tables) if (isPulledTable(t)) names.add(t);
  // A refund line takes its business date from the refund and its local
  // product/bundle ids from the original sale line (till-only columns).
  if (names.has('refund_lines')) {
    names.add('refunds');
    names.add('sale_lines');
  }
  return [...names];
}
