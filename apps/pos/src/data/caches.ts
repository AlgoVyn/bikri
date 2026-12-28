import { oldestUnpaidAt, partyBalance } from '@bikri/core';
import type {
  BikriDb,
  PartyBalance,
  PartyType,
  StockLevel,
  SyncedRow,
} from '@bikri/db';
import type { Table } from 'dexie';
import {
  readPartyRevision,
  readPartyRevisionIn,
  readStockRevision,
  readStockRevisionIn,
} from './exportRevision.ts';
import { clearReportCache } from './reportCacheKeys.ts';

/**
 * Where tables come from: the db, or a Dexie transaction. Writers pass their transaction so
 * every read and write stays in it even after native awaits drop Dexie's zone.
 */
export type TableSource = { table(name: string): Table };

const stockLevels = (src: TableSource) =>
  src.table('stock_levels') as Table<StockLevel, string>;
const partyBalances = (src: TableSource) =>
  src.table('party_balances') as Table<PartyBalance, [PartyType, string]>;
const ledgerEntries = (src: TableSource) =>
  src.table('ledger_entries') as Table<SyncedRow, string>;

/**
 * Recomputes `stock_levels.last_sold_date` for products whose latest sale may have been
 * voided. Voids are rare, so one bounded reverse seek per affected product is cheaper
 * than rebuilding the whole cache.
 */
export async function recomputeLastSoldDates(
  src: TableSource,
  productIds: readonly string[],
): Promise<void> {
  // Quick-sale lines have a null product_id and untracked products have no
  // `stock_levels` row. Neither should create a bogus/zero cache row.
  const ids = [...new Set(productIds)].filter((id) => id !== '');
  if (ids.length === 0) return;
  const levels = await stockLevels(src).bulkGet(ids);
  const lines = src.table('sale_lines') as Table<SyncedRow, string>;
  const voids = src.table('sale_voids') as Table<SyncedRow, string>;
  const found = await Promise.all(
    ids.map(async (id, index) => {
      const level = levels[index];
      if (level === undefined) return null;
      let lastBizDate: string | null = null;
      // Walk newest-first from the product/date index; only voided sales need an
      // extra lookup instead of loading every void in the shop.
      let beforeDate: string | null = null;
      let sameDateOffset = 0;
      const pageSize = 20;
      for (;;) {
        const page: SyncedRow[] = await lines
          .where('[product_id+business_date]')
          .between([id, ''], [id, beforeDate ?? '\uffff'], true, true)
          .reverse()
          .offset(sameDateOffset)
          .limit(pageSize)
          .toArray();
        if (page.length === 0) break;
        const saleIds = [...new Set(page.map((line) => String(line.sale_id)))];
        const voidedRows = await voids
          .where('sale_id')
          .anyOf(saleIds)
          .toArray();
        const voided = new Set(voidedRows.map((row) => String(row.sale_id)));
        const live = page.find((line) => !voided.has(String(line.sale_id)));
        if (live) {
          lastBizDate =
            typeof live.business_date === 'string' ? live.business_date : null;
          break;
        }
        if (page.length < pageSize) break;
        const lastDate: string = String(
          page[page.length - 1]?.business_date ?? '',
        );
        let sameAtLast = 0;
        for (const line of page) {
          if (String(line.business_date ?? '') === lastDate) sameAtLast += 1;
        }
        sameDateOffset =
          beforeDate === lastDate ? sameDateOffset + sameAtLast : sameAtLast;
        beforeDate = lastDate;
      }
      return {
        product_id: id,
        on_hand_milli: level.on_hand_milli,
        last_sold_date: lastBizDate,
      } satisfies StockLevel;
    }),
  );
  const rows = found.filter(
    (row): row is NonNullable<typeof row> => row !== null,
  );
  if (rows.length > 0) await stockLevels(src).bulkPut(rows);
}

/**
 * Latest sale date from a movement; non-sale movements keep the previous value.
 * `undefined` is the legacy/unbackfilled sentinel: preserve it so the one-time
 * `slowMoversReport` backfill can still rebuild the date from sale history.
 */
function soldDateAfter(
  previous: string | null | undefined,
  reason: unknown,
  businessDate: unknown,
): string | null | undefined {
  if (previous === undefined) return undefined;
  const prior = previous;
  if (reason !== 'sale' || typeof businessDate !== 'string') return prior;
  return prior === null || businessDate > prior ? businessDate : prior;
}

/** stock_levels += movement (02 §3.1). Call inside the write transaction. */
export async function applyStockMovement(
  src: TableSource,
  row: SyncedRow,
): Promise<void> {
  const productId = String(row.product_id);
  const delta = Number(row.qty_delta_milli);
  const level = await stockLevels(src).get(productId);
  await stockLevels(src).put({
    product_id: productId,
    on_hand_milli: (level?.on_hand_milli ?? 0) + delta,
    last_sold_date: soldDateAfter(
      level === undefined ? null : level.last_sold_date,
      row.reason_code,
      row.business_date,
    ),
  });
}

/**
 * Applies a page of movements with two requests per product instead of two per row.
 * Pull/snapshot pages are up to 500 rows; a sale page can contain many movements for
 * the same product, and the old loop held the writer transaction open for each one.
 */
export async function applyStockMovements(
  src: TableSource,
  rows: readonly SyncedRow[],
): Promise<void> {
  if (rows.length === 0) return;
  const deltas = new Map<string, number>();
  const sold = new Map<string, string>();
  for (const row of rows) {
    const productId = String(row.product_id);
    deltas.set(
      productId,
      (deltas.get(productId) ?? 0) + Number(row.qty_delta_milli),
    );
    if (row.reason_code === 'sale' && typeof row.business_date === 'string') {
      const date = row.business_date;
      const previous = sold.get(productId);
      if (previous === undefined || date > previous) sold.set(productId, date);
    }
  }
  const ids = [...deltas.keys()];
  const levels = await stockLevels(src).bulkGet(ids);
  await stockLevels(src).bulkPut(
    ids.map((productId, index) => {
      const level = levels[index];
      const prior = level?.last_sold_date;
      const date = sold.get(productId);
      const last =
        prior === undefined
          ? level === undefined
            ? (date ?? null)
            : undefined
          : date === undefined || (prior ?? '') >= date
            ? (prior ?? null)
            : date;
      return {
        product_id: productId,
        on_hand_milli:
          (level?.on_hand_milli ?? 0) + (deltas.get(productId) ?? 0),
        last_sold_date: last,
      };
    }),
  );
}

async function partyEntries(src: TableSource, type: PartyType, id: string) {
  return ledgerEntries(src)
    .where('[party_type+party_id+created_at]')
    .between([type, id, -Infinity], [type, id, Infinity])
    .toArray();
}

function balanceOf(
  type: PartyType,
  id: string,
  entries: readonly SyncedRow[],
  lastDeliveryDate?: string | null,
): PartyBalance {
  const amounts = entries.map((e) => ({
    amount: Number(e.amount),
    created_at: Number(e.created_at),
  }));
  const lastPayment = entries.reduce(
    (max, entry) =>
      entry.source_type === 'payment'
        ? Math.max(max, Number(entry.created_at))
        : max,
    0,
  );
  return {
    party_type: type,
    party_id: id,
    balance: partyBalance(amounts.map((a) => a.amount)),
    last_activity_at: amounts.reduce((m, a) => Math.max(m, a.created_at), 0),
    oldest_unpaid_at: oldestUnpaidAt(amounts),
    last_payment_at: lastPayment > 0 ? lastPayment : null,
    ...(lastDeliveryDate ? { last_delivery_date: lastDeliveryDate } : {}),
  };
}

/**
 * Updates the supplier last-delivery cache (Dexie V18) from freshly stored purchases.
 * A delivery does not always write a ledger row (a free delivery writes none), so the
 * party cache row may not exist yet; create a zero-balance row in that case. Only a later
 * business date replaces the stored one, so pulled pages in any order converge.
 */
export async function applyPurchaseDates(
  src: TableSource,
  rows: readonly SyncedRow[],
): Promise<void> {
  const latest = new Map<string, string>();
  for (const row of rows) {
    const supplierId = String(row.supplier_id ?? '');
    const date = String(row.business_date ?? '');
    if (supplierId === '' || date === '') continue;
    if (date > (latest.get(supplierId) ?? '')) latest.set(supplierId, date);
  }
  if (latest.size === 0) return;
  const ids = [...latest.keys()];
  const current = await partyBalances(src).bulkGet(
    ids.map((id) => ['supplier', id] as [PartyType, string]),
  );
  const changed: PartyBalance[] = [];
  ids.forEach((id, index) => {
    const date = latest.get(id) as string;
    const existing = current[index];
    if (existing === undefined) {
      changed.push({
        party_type: 'supplier',
        party_id: id,
        balance: 0,
        last_activity_at: 0,
        oldest_unpaid_at: null,
        last_payment_at: null,
        last_delivery_date: date,
      });
      return;
    }
    if ((existing.last_delivery_date ?? '') < date)
      changed.push({ ...existing, last_delivery_date: date });
  });
  if (changed.length > 0) await partyBalances(src).bulkPut(changed);
}

/** Preserve the supplier delivery cache field when a balance row is rebuilt. */
function withDeliveryDate(
  row: PartyBalance,
  existing: PartyBalance | undefined,
): PartyBalance {
  const date = existing?.last_delivery_date;
  return date ? { ...row, last_delivery_date: date } : row;
}

/**
 * Recomputes one party's balance row after a ledger entry was written.
 *
 * A new debit (a credit sale, opening balance, purchase) appends in time order on a sale
 * write: the previous balance only grows and the oldest open debit cannot move earlier,
 * so the cache can be updated without reading the party's whole history. Credits (and
 * out-of-order rows from a pull/restore) still take the exact full scan.
 */
export async function applyLedgerEntry(
  src: TableSource,
  row: SyncedRow,
  preloaded?: PartyBalance | null,
): Promise<void> {
  const type = row.party_type as PartyType;
  const id = String(row.party_id);
  const current =
    preloaded === undefined
      ? await partyBalances(src).get([type, id])
      : (preloaded ?? undefined);
  await partyBalances(src).put(await nextLedgerBalance(src, row, current));
}

/**
 * Oldest open debit for a party with a positive balance (M5). Credits consume the
 * oldest debits first, so the remaining unpaid debits are the newest debits totalling
 * `balance`: walk the ledger index backwards and stop at the debit that crosses it.
 */
async function oldestUnpaidForBalance(
  src: TableSource,
  type: PartyType,
  id: string,
  balance: number,
): Promise<number | null> {
  let oldest: number | null = null;
  let sum = 0;
  await ledgerEntries(src)
    .where('[party_type+party_id+created_at]')
    .between([type, id, -Infinity], [type, id, Infinity])
    .reverse()
    .until((entry) => {
      const amount = Number(entry.amount);
      if (amount <= 0) return false;
      sum += amount;
      oldest = Number(entry.created_at);
      return sum >= balance;
    })
    .each(() => undefined);
  return oldest;
}

/** The cache row after one freshly stored entry, without writing it yet. */
async function nextLedgerBalance(
  src: TableSource,
  row: SyncedRow,
  current: PartyBalance | undefined,
): Promise<PartyBalance> {
  const type = row.party_type as PartyType;
  const id = String(row.party_id);
  const amount = Number(row.amount);
  const at = Number(row.created_at);
  if (
    amount > 0 &&
    (current === undefined ||
      (Number.isFinite(at) && at >= Number(current.last_activity_at)))
  ) {
    const balance = (current?.balance ?? 0) + amount;
    return withDeliveryDate(
      {
        party_type: type,
        party_id: id,
        balance,
        last_activity_at: Math.max(current?.last_activity_at ?? 0, at),
        oldest_unpaid_at:
          balance > 0 ? (current?.oldest_unpaid_at ?? at) : null,
        last_payment_at:
          row.source_type === 'payment'
            ? Math.max(Number(current?.last_payment_at ?? 0), at)
            : (current?.last_payment_at ?? null),
      },
      current,
    );
  }
  // A credit that clears the account leaves no open debit, so the exact
  // oldest-unpaid date is null and the party's whole history does not need a
  // rescan.
  if (amount < 0 && current !== undefined && current.balance + amount <= 0) {
    return withDeliveryDate(
      {
        party_type: type,
        party_id: id,
        balance: current.balance + amount,
        last_activity_at: Math.max(current.last_activity_at, at),
        oldest_unpaid_at: null,
        last_payment_at:
          row.source_type === 'payment'
            ? Math.max(Number(current.last_payment_at ?? 0), at)
            : (current.last_payment_at ?? null),
      },
      current,
    );
  }
  // A partial credit only needs the recent unpaid debits, not the lifetime ledger.
  if (amount < 0 && current !== undefined) {
    const balance = current.balance + amount;
    const oldest = await oldestUnpaidForBalance(src, type, id, balance);
    return withDeliveryDate(
      {
        party_type: type,
        party_id: id,
        balance,
        last_activity_at: Math.max(current.last_activity_at, at),
        oldest_unpaid_at: oldest,
        last_payment_at:
          row.source_type === 'payment'
            ? Math.max(Number(current.last_payment_at ?? 0), at)
            : (current.last_payment_at ?? null),
      },
      current,
    );
  }
  return balanceOf(
    type,
    id,
    await partyEntries(src, type, id),
    current?.last_delivery_date,
  );
}

/** Recompute one party's cache row from every stored entry (after a multi-row batch). */
export async function recomputePartyBalance(
  src: TableSource,
  row: SyncedRow,
): Promise<void> {
  const type = row.party_type as PartyType;
  const id = String(row.party_id);
  const current = await partyBalances(src).get([type, id]);
  await partyBalances(src).put(await recomputedBalance(src, row, current));
}

/** The full-recompute row for one party, without writing it yet. */
async function recomputedBalance(
  src: TableSource,
  row: SyncedRow,
  current: PartyBalance | undefined,
): Promise<PartyBalance> {
  const type = row.party_type as PartyType;
  const id = String(row.party_id);
  return balanceOf(
    type,
    id,
    await partyEntries(src, type, id),
    current?.last_delivery_date,
  );
}

/**
 * Applies a batch of freshly stored ledger rows. A party with one fresh row can use the
 * incremental path; with two or more the incremental path would count a later sibling
 * twice (the first slow path already summed the whole stored batch), so recompute that
 * party once instead.
 */
export async function applyLedgerEntries(
  src: TableSource,
  rows: readonly SyncedRow[],
): Promise<void> {
  const byParty = new Map<string, SyncedRow[]>();
  for (const row of rows) {
    const key = `${String(row.party_type)}\u0000${String(row.party_id)}`;
    const group = byParty.get(key);
    if (group) group.push(row);
    else byParty.set(key, [row]);
  }
  const groups = [...byParty.values()].filter((group) => group.length > 0);
  if (groups.length === 0) return;
  // One bulk read of the current cache rows, one concurrent pass per party, and one
  // bulkPut: the old loop held the merge transaction open for hundreds of round trips
  // (H11). Groups are unique by party, so the bulkPut keys cannot collide.
  const current = await partyBalances(src).bulkGet(
    groups.map((group) => {
      const first = group[0] as SyncedRow;
      return [first.party_type as PartyType, String(first.party_id)] as [
        PartyType,
        string,
      ];
    }),
  );
  const next = await Promise.all(
    groups.map((group, index) => {
      const first = group[0] as SyncedRow;
      return group.length === 1
        ? nextLedgerBalance(src, first, current[index])
        : recomputedBalance(src, first, current[index]);
    }),
  );
  await partyBalances(src).bulkPut(next);
}

const REBUILD_PAGE = 1_000;
const REBUILD_MAX_ATTEMPTS = 4;

/** Bounded primary-key pages: each read commits before the next, so no store is held. */
async function eachIdPage<T extends { id: string }>(
  table: Table<T, string>,
  visit: (rows: readonly T[]) => void,
): Promise<void> {
  let after = '';
  for (;;) {
    const page = await table
      .where(':id')
      .above(after)
      .limit(REBUILD_PAGE)
      .toArray();
    if (page.length === 0) break;
    visit(page);
    after = String(page[page.length - 1]?.id ?? '');
    if (page.length < REBUILD_PAGE) break;
  }
}

async function scanIdPages<T extends { id: string }>(
  table: Table<T, string>,
  after: string,
  visit: (rows: readonly T[]) => void,
): Promise<{ after: string; count: number }> {
  let cursor = after;
  let count = 0;
  for (;;) {
    const page = await table
      .where(':id')
      .above(cursor)
      .limit(REBUILD_PAGE)
      .toArray();
    if (page.length === 0) break;
    visit(page);
    count += page.length;
    cursor = String(page[page.length - 1]?.id ?? cursor);
    if (page.length < REBUILD_PAGE) break;
  }
  return { after: cursor, count };
}

type StockScanState = {
  stock: Map<string, number>;
  lastSold: Map<string, string>;
  voided: Set<string>;
  movementAfter: string;
  lineAfter: string;
  voidAfter: string;
  movementCount: number;
  lineCount: number;
  voidCount: number;
};

function emptyStockScanState(): StockScanState {
  return {
    stock: new Map(),
    lastSold: new Map(),
    voided: new Set(),
    movementAfter: '',
    lineAfter: '',
    voidAfter: '',
    movementCount: 0,
    lineCount: 0,
    voidCount: 0,
  };
}

/** Latest non-voided sale date for one product (used when a concurrent void arrives). */
async function latestLiveSaleDate(
  db: BikriDb,
  productId: string,
  voided: ReadonlySet<string>,
): Promise<string | null> {
  let beforeDate: string | null = null;
  let sameDateOffset = 0;
  const pageSize = 20;
  for (;;) {
    const page: SyncedRow[] = await db.sale_lines
      .where('[product_id+business_date]')
      .between([productId, ''], [productId, beforeDate ?? '\uffff'], true, true)
      .reverse()
      .offset(sameDateOffset)
      .limit(pageSize)
      .toArray();
    if (page.length === 0) return null;
    const live = page.find((line) => !voided.has(String(line.sale_id)));
    if (live) {
      return typeof live.business_date === 'string' ? live.business_date : null;
    }
    if (page.length < pageSize) return null;
    const lastDate = String(page[page.length - 1]?.business_date ?? '');
    let sameAtLast = 0;
    for (const line of page) {
      if (String(line.business_date ?? '') === lastDate) sameAtLast += 1;
    }
    sameDateOffset =
      beforeDate === lastDate ? sameDateOffset + sameAtLast : sameAtLast;
    beforeDate = lastDate;
  }
}

/**
 * Reads only rows appended after the previous scan cursors. Stock tables are append-only,
 * so a busy till's concurrent sales become a tiny delta instead of aborting a full rescan
 * and falling back to an exclusive lock (review #15).
 */
async function scanStockTail(
  db: BikriDb,
  state: StockScanState,
  initial = false,
): Promise<void> {
  const newVoidSaleIds = new Set<string>();
  const voids = await scanIdPages(db.sale_voids, state.voidAfter, (page) => {
    for (const row of page) {
      state.voided.add(String(row.sale_id));
      if (!initial) newVoidSaleIds.add(String(row.sale_id));
    }
  });
  state.voidAfter = voids.after;
  state.voidCount += voids.count;
  if (newVoidSaleIds.size > 0) {
    const affected = new Set<string>();
    const lines = await db.sale_lines
      .where('sale_id')
      .anyOf([...newVoidSaleIds])
      .toArray();
    for (const line of lines) {
      if (line.product_id) affected.add(String(line.product_id));
    }
    for (const productId of affected) {
      const date = await latestLiveSaleDate(db, productId, state.voided);
      if (date === null) state.lastSold.delete(productId);
      else state.lastSold.set(productId, date);
    }
  }
  const lines = await scanIdPages(db.sale_lines, state.lineAfter, (page) => {
    for (const line of page) {
      if (!line.product_id || state.voided.has(String(line.sale_id))) continue;
      const date = String(line.business_date ?? '');
      if (date === '') continue;
      const id = String(line.product_id);
      if (date > (state.lastSold.get(id) ?? '')) state.lastSold.set(id, date);
    }
  });
  state.lineAfter = lines.after;
  state.lineCount += lines.count;
  const movements = await scanIdPages(
    db.stock_movements,
    state.movementAfter,
    (page) => {
      for (const movement of page) {
        const id = String(movement.product_id);
        state.stock.set(
          id,
          (state.stock.get(id) ?? 0) + Number(movement.qty_delta_milli),
        );
      }
    },
  );
  state.movementAfter = movements.after;
  state.movementCount += movements.count;
}

function stockRowsOf(state: StockScanState): StockLevel[] {
  return [...state.stock].map(([product_id, on_hand_milli]) => ({
    product_id,
    on_hand_milli,
    last_sold_date: state.lastSold.get(product_id) ?? null,
  }));
}

async function rebuildStockExclusive(db: BikriDb): Promise<void> {
  await db.transaction(
    'rw',
    [db.stock_levels, db.stock_movements, db.sale_lines, db.sale_voids],
    async (tx) => {
      const nextStock = new Map<string, number>();
      await (tx.table('stock_movements') as Table<SyncedRow, string>).each(
        (movement) => {
          const id = String(movement.product_id);
          nextStock.set(
            id,
            (nextStock.get(id) ?? 0) + Number(movement.qty_delta_milli),
          );
        },
      );
      const voided = new Set(
        (
          (await (
            tx.table('sale_voids') as Table<SyncedRow, string>
          ).toArray()) as SyncedRow[]
        ).map((row) => String(row.sale_id)),
      );
      const nextLastSold = new Map<string, string>();
      await (tx.table('sale_lines') as Table<SyncedRow, string>).each(
        (line) => {
          if (!line.product_id || voided.has(String(line.sale_id))) return;
          const date = String(line.business_date ?? '');
          if (date === '') return;
          const id = String(line.product_id);
          if (date > (nextLastSold.get(id) ?? '')) nextLastSold.set(id, date);
        },
      );
      const levels = tx.table('stock_levels') as Table<StockLevel, string>;
      await levels.clear();
      const rows: StockLevel[] = [...nextStock].map(
        ([product_id, on_hand_milli]) => ({
          product_id,
          on_hand_milli,
          last_sold_date: nextLastSold.get(product_id) ?? null,
        }),
      );
      if (rows.length > 0) await levels.bulkPut(rows);
    },
  );
}

async function rebuildStockCache(db: BikriDb): Promise<void> {
  const state = emptyStockScanState();
  // Initial bounded scan; concurrent appends are picked up by the cheap tail pass below.
  await scanStockTail(db, state, true);
  for (let attempt = 0; attempt < REBUILD_MAX_ATTEMPTS; attempt += 1) {
    const revision = await readStockRevision(db);
    await scanStockTail(db, state);
    const rows = stockRowsOf(state);
    const published = await db.transaction(
      'rw',
      [
        db.kv,
        db.stock_levels,
        db.stock_movements,
        db.sale_lines,
        db.sale_voids,
      ],
      async (tx) => {
        if ((await readStockRevisionIn(tx)) !== revision) return false;
        // A non-monotonic/out-of-order insertion or a deletion during the scan would
        // leave the tail cursors behind; verify counts before publishing stale rows.
        const [movementCount, lineCount, voidCount] = await Promise.all([
          (tx.table('stock_movements') as Table<SyncedRow, string>).count(),
          (tx.table('sale_lines') as Table<SyncedRow, string>).count(),
          (tx.table('sale_voids') as Table<SyncedRow, string>).count(),
        ]);
        if (
          movementCount !== state.movementCount ||
          lineCount !== state.lineCount ||
          voidCount !== state.voidCount
        )
          return 'mismatch' as const;
        const levels = tx.table('stock_levels') as Table<StockLevel, string>;
        await levels.clear();
        if (rows.length > 0) await levels.bulkPut(rows);
        return true as const;
      },
    );
    if (published === true) return;
    if (published === 'mismatch') break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  // Extremely busy shop or non-append change: fall back to the original exclusive
  // transaction so the rebuild still finishes instead of starving.
  await rebuildStockExclusive(db);
}

async function readPartyCache(db: BikriDb): Promise<PartyBalance[]> {
  // Supplier last-delivery dates live on the party cache (V18); rebuild them from
  // purchases rather than scanning that table on every supplier-list open.
  const deliveries = new Map<string, string>();
  await eachIdPage(db.purchases, (page) => {
    for (const purchase of page) {
      const supplierId = String(purchase.supplier_id ?? '');
      const date = String(purchase.business_date ?? '');
      if (supplierId === '' || date === '') continue;
      if (date > (deliveries.get(supplierId) ?? ''))
        deliveries.set(supplierId, date);
    }
  });
  // Ordered, bounded chunks over the ledger index. Flush each party as its key advances
  // (and page within equal-timestamp groups) so the read transaction closes between
  // chunks and no party's open-debit array stays in memory for the whole shop.
  type PartyState = {
    type: PartyType;
    id: string;
    balance: number;
    lastActivity: number;
    lastPayment: number;
    open: { created_at: number; remaining: number }[];
    head: number;
    credit: number;
  };
  const append = (
    state: PartyState,
    amount: number,
    createdAt: number,
    isPayment: boolean,
  ) => {
    if (!Number.isSafeInteger(amount))
      throw new RangeError('ledger amount must be a safe integer');
    if (amount === 0) throw new RangeError('ledger amount must be non-zero');
    state.balance += amount;
    if (!Number.isSafeInteger(state.balance))
      throw new RangeError('balance exceeds safe integer');
    if (createdAt > state.lastActivity) state.lastActivity = createdAt;
    if (isPayment && createdAt > state.lastPayment)
      state.lastPayment = createdAt;
    if (amount > 0) {
      let debit = amount;
      if (state.credit > 0) {
        const used = Math.min(state.credit, debit);
        state.credit -= used;
        debit -= used;
      }
      if (debit > 0)
        state.open.push({ created_at: createdAt, remaining: debit });
    } else {
      let pay = -amount;
      while (pay > 0 && state.head < state.open.length) {
        const item = state.open[state.head] as {
          created_at: number;
          remaining: number;
        };
        if (item.remaining > pay) {
          item.remaining -= pay;
          pay = 0;
        } else {
          pay -= item.remaining;
          state.head += 1;
        }
      }
      if (pay > 0) {
        state.credit += pay;
        if (!Number.isSafeInteger(state.credit))
          throw new RangeError('credit exceeds safe integer');
      }
    }
  };
  const balances: PartyBalance[] = [];
  const ledger = db.ledger_entries as Table<SyncedRow, string>;
  const ledgerIndex = '[party_type+party_id+created_at]';
  type LedgerKey = [PartyType, string, number];
  const ledgerKeyOf = (entry: SyncedRow): LedgerKey | null => {
    const type = entry.party_type;
    const id = entry.party_id;
    const createdAt = entry.created_at;
    if (
      (type !== 'customer' && type !== 'supplier') ||
      typeof id !== 'string' ||
      typeof createdAt !== 'number' ||
      !Number.isFinite(createdAt)
    )
      return null;
    return [type, id, createdAt];
  };
  let current: PartyState | null = null;
  let currentKey = '';
  const flushCurrent = () => {
    if (current === null) return;
    const oldest = current.open[current.head];
    balances.push({
      party_type: current.type,
      party_id: current.id,
      balance: current.balance,
      last_activity_at: current.lastActivity,
      oldest_unpaid_at: oldest === undefined ? null : oldest.created_at,
      last_payment_at: current.lastPayment > 0 ? current.lastPayment : null,
      ...(current.type === 'supplier' && deliveries.has(current.id)
        ? { last_delivery_date: deliveries.get(current.id) }
        : {}),
    });
    current = null;
    currentKey = '';
  };
  const visitEntry = (entry: SyncedRow) => {
    const type = entry.party_type;
    const id = entry.party_id;
    const createdAt = entry.created_at;
    if (
      (type !== 'customer' && type !== 'supplier') ||
      typeof id !== 'string' ||
      typeof createdAt !== 'number' ||
      !Number.isFinite(createdAt)
    )
      return;
    const key = `${type}\u0000${id}`;
    if (current === null || currentKey !== key) {
      flushCurrent();
      current = {
        type,
        id,
        balance: 0,
        lastActivity: 0,
        lastPayment: 0,
        open: [],
        head: 0,
        credit: 0,
      };
      currentKey = key;
    }
    append(
      current,
      Number(entry.amount),
      createdAt,
      entry.source_type === 'payment',
    );
  };
  const PARTY_LEDGER_PAGE = 1_000;
  let aboveKey: LedgerKey | null = null;
  let sameKey: LedgerKey | null = null;
  let sameOffset = 0;
  for (;;) {
    let page: SyncedRow[];
    if (sameKey !== null) {
      page = await ledger
        .where(ledgerIndex)
        .equals(sameKey)
        .offset(sameOffset)
        .limit(PARTY_LEDGER_PAGE)
        .toArray();
      if (page.length === 0) {
        aboveKey = sameKey;
        sameKey = null;
        sameOffset = 0;
        continue;
      }
      for (const entry of page) visitEntry(entry);
      sameOffset += page.length;
      if (page.length < PARTY_LEDGER_PAGE) {
        aboveKey = sameKey;
        sameKey = null;
        sameOffset = 0;
      }
      continue;
    }
    page =
      aboveKey === null
        ? await ledger.orderBy(ledgerIndex).limit(PARTY_LEDGER_PAGE).toArray()
        : await ledger
            .where(ledgerIndex)
            .above(aboveKey)
            .limit(PARTY_LEDGER_PAGE)
            .toArray();
    if (page.length === 0) break;
    for (const entry of page) visitEntry(entry);
    if (page.length < PARTY_LEDGER_PAGE) break;
    const last = page[page.length - 1] as SyncedRow;
    const lastKey = ledgerKeyOf(last);
    if (lastKey === null) break;
    let sameCount = 0;
    for (let at = page.length - 1; at >= 0; at -= 1) {
      const key = ledgerKeyOf(page[at] as SyncedRow);
      if (
        key === null ||
        key[0] !== lastKey[0] ||
        key[1] !== lastKey[1] ||
        key[2] !== lastKey[2]
      )
        break;
      sameCount += 1;
    }
    sameKey = lastKey;
    sameOffset = sameCount;
  }
  flushCurrent();
  // A supplier with only free deliveries has no ledger row; keep its date visible.
  const seen = new Set(
    balances
      .filter((row) => row.party_type === 'supplier')
      .map((row) => row.party_id),
  );
  for (const [supplierId, date] of deliveries) {
    if (seen.has(supplierId)) continue;
    balances.push({
      party_type: 'supplier',
      party_id: supplierId,
      balance: 0,
      last_activity_at: 0,
      oldest_unpaid_at: null,
      last_payment_at: null,
      last_delivery_date: date,
    });
  }
  return balances;
}

async function rebuildPartyExclusive(db: BikriDb): Promise<void> {
  await db.transaction(
    'rw',
    [db.party_balances, db.ledger_entries, db.purchases],
    async (tx) => {
      const deliveries = new Map<string, string>();
      await (tx.table('purchases') as Table<SyncedRow, string>).each(
        (purchase) => {
          const supplierId = String(purchase.supplier_id ?? '');
          const date = String(purchase.business_date ?? '');
          if (supplierId === '' || date === '') return;
          if (date > (deliveries.get(supplierId) ?? ''))
            deliveries.set(supplierId, date);
        },
      );
      const balances: PartyBalance[] = [];
      let currentType: PartyType | null = null;
      let currentId = '';
      let current: SyncedRow[] = [];
      const flush = () => {
        if (currentType !== null && current.length > 0)
          balances.push(
            balanceOf(
              currentType,
              currentId,
              current,
              currentType === 'supplier'
                ? deliveries.get(currentId)
                : undefined,
            ),
          );
      };
      await (tx.table('ledger_entries') as Table<SyncedRow, string>)
        .orderBy('[party_type+party_id+created_at]')
        .each((entry) => {
          const type = entry.party_type as PartyType;
          const id = String(entry.party_id);
          if (type !== currentType || id !== currentId) {
            flush();
            currentType = type;
            currentId = id;
            current = [];
          }
          current.push(entry);
        });
      flush();
      const seen = new Set(
        balances
          .filter((row) => row.party_type === 'supplier')
          .map((row) => row.party_id),
      );
      for (const [supplierId, date] of deliveries) {
        if (seen.has(supplierId)) continue;
        balances.push({
          party_type: 'supplier',
          party_id: supplierId,
          balance: 0,
          last_activity_at: 0,
          oldest_unpaid_at: null,
          last_payment_at: null,
          last_delivery_date: date,
        });
      }
      const target = tx.table('party_balances') as Table<
        PartyBalance,
        [PartyType, string]
      >;
      await target.clear();
      if (balances.length > 0) await target.bulkPut(balances);
    },
  );
}

async function rebuildPartyCache(db: BikriDb): Promise<void> {
  for (let attempt = 0; attempt < REBUILD_MAX_ATTEMPTS; attempt += 1) {
    const revision = await readPartyRevision(db);
    const balances = await readPartyCache(db);
    const published = await db.transaction(
      'rw',
      [db.kv, db.party_balances],
      async (tx) => {
        if ((await readPartyRevisionIn(tx)) !== revision) return false;
        const target = tx.table('party_balances') as Table<
          PartyBalance,
          [PartyType, string]
        >;
        await target.clear();
        if (balances.length > 0) await target.bulkPut(balances);
        return true;
      },
    );
    if (published) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await rebuildPartyExclusive(db);
}

/** 02 §3.2: clear both caches and recompute them from movements and ledger entries. */
export async function rebuildCaches(db: BikriDb): Promise<void> {
  // A restored/snapshot shop can change any day; drop the derived report days too.
  // Keep the delete + epoch bump in one transaction so a concurrent report/warm cannot
  // write stale cache rows between the delete and the epoch increment.
  await db.transaction('rw', db.kv, (tx) =>
    clearReportCache({ table: (name) => tx.table(name) }),
  );
  // Bounded reads happen outside the long write transaction; a revision check and
  // retry keeps concurrent sales/voids/pulls from being overwritten. The stock and
  // party passes stay separate so neither holds both sets of live-query stores.
  await rebuildStockCache(db);
  // Let live queries and a sale written during the reads run between the two passes.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await rebuildPartyCache(db);
}

/**
 * Daily consistency check (02 §3.2): recompute up to `sample` random products and parties.
 * Returns true when every sampled cache row matched; otherwise rebuilds and returns false.
 */
export async function checkCaches(
  db: BikriDb,
  sample = 20,
  random: () => number = Math.random,
): Promise<boolean> {
  const pick = <T>(list: T[]): T[] => {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
    }
    return copy.slice(0, sample);
  };
  const yieldToUi = () => new Promise((resolve) => setTimeout(resolve, 0));
  // One short read transaction per sampled product/party: each row stays atomic
  // between its ledger and cache, while checkout writes never wait behind one big
  // five-store read transaction.
  const productIds = pick(
    (await db.products.toCollection().primaryKeys()) as string[],
  );
  for (const id of productIds) {
    const matches = await db.transaction(
      'r',
      [db.stock_movements, db.stock_levels],
      async () => {
        let expected = 0;
        await db.stock_movements
          .where('[product_id+created_at]')
          .between([id, -Infinity], [id, Infinity])
          .each((move) => {
            expected += Number(move.qty_delta_milli);
          });
        const cached = (await db.stock_levels.get(id))?.on_hand_milli ?? 0;
        return cached === expected;
      },
    );
    if (!matches) {
      await rebuildCaches(db);
      return false;
    }
    await yieldToUi();
  }
  const partyKeys = pick(await db.party_balances.toCollection().primaryKeys());
  for (const key of partyKeys) {
    const matches = await db.transaction(
      'r',
      [db.ledger_entries, db.party_balances],
      async () => {
        const p = await db.party_balances.get(key);
        if (!p) return true;
        const expected = balanceOf(
          p.party_type,
          p.party_id,
          await partyEntries(db, p.party_type, p.party_id),
        );
        return (
          expected.balance === p.balance &&
          expected.oldest_unpaid_at === p.oldest_unpaid_at
        );
      },
    );
    if (!matches) {
      await rebuildCaches(db);
      return false;
    }
    await yieldToUi();
  }
  return true;
}
