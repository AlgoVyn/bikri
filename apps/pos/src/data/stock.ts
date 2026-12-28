/**
 * Stock adjust and stock count (screens/09, T-021). Writes `stock_movements` only (append-only,
 * REQ-C03); costed stock-in also moves the provisional avg / last cost (07 §7).
 */
import { businessDate, mulDivRound, newId, nextAvgCost } from '@bikri/core';
import type { BikriDb, MasterRow, SyncedRow } from '@bikri/db';
import type { Collection } from 'dexie';
import type { LedgerContext } from './products.ts';
import { auditLog, type Writer, writeAction, writeScope } from './write.ts';

export type AdjustKind = 'in' | 'out' | 'count' | 'fix';
export const IN_REASONS = [
  'received_godown',
  'received_local',
  'customer_return',
  'received_other',
] as const;
export const OUT_REASONS = [
  'damaged',
  'expired',
  'lost',
  'spoiled',
  'wrong_item',
] as const;
export type AdjustReason =
  | (typeof IN_REASONS)[number]
  | (typeof OUT_REASONS)[number]
  | 'count'
  | 'entry_fix';
const COSTED = new Set(['received_godown', 'received_local', 'received_other']);
const NOTE_REQUIRED = new Set(['received_other', 'lost', 'entry_fix']);
export const NOTE_MAX = 120;

export const needsCost = (reason: string) => COSTED.has(reason);
export const needsNote = (reason: string) => NOTE_REQUIRED.has(reason);

export class StockAdjustError extends Error {
  readonly field: 'qty' | 'cost' | 'note' | 'product';
  constructor(field: StockAdjustError['field']) {
    super(`invalid ${field}`);
    this.name = 'StockAdjustError';
    this.field = field;
  }
}

export type AdjustInput = {
  productId: string;
  kind: AdjustKind;
  /** in/out: the reason; count → `count`; fix → `entry_fix`. */
  reason?: AdjustReason;
  /** in/out: quantity > 0; count: counted quantity ≥ 0; fix: signed change ≠ 0. */
  qtyMilli: number;
  unitCost?: number | null;
  note?: string;
  /** Caller-supplied movement id; a retry returns the existing row instead of adding stock twice. */
  adjustmentId?: string;
};

/** On hand from the stock_levels cache; inside an action pass the Writer (its table is in the tx). */
export async function onHand(
  db: BikriDb | Writer,
  productId: string,
): Promise<number> {
  const table = (db as Writer).table<
    { product_id: string; on_hand_milli: number },
    string
  >('stock_levels');
  return (await table.get(productId))?.on_hand_milli ?? 0;
}

/** Rows materialised on the fast ledger path; a longer history streams instead. */
const MOVEMENT_READ_PAGE = 1_024;

/**
 * On hand computed from the product's movements (02 §3.1). A stock count is an absolute
 * write, so its delta must not depend on a cache that may still be rebuilding after a
 * restore/initial snapshot (the snapshot clears `stock_levels` and rebuilds it at the end).
 * A normal product reads its short history with one native `getAll` (`toArray`, much faster
 * than a per-row Dexie cursor). A heavily sold SKU streams with a cursor so peak memory
 * stays bounded instead of materialising its whole history.
 */
export async function onHandExact(
  db: BikriDb | Writer,
  productId: string,
): Promise<number> {
  type Movement = {
    product_id: string;
    qty_delta_milli: number;
    created_at: number;
  };
  const table = (db as Writer).table<Movement, string>('stock_movements');
  const indexed = () => table.where('[product_id+created_at]');
  const betweenAll = (fromAt: number): Collection<Movement, string> =>
    indexed().between([productId, fromAt], [productId, Infinity], true, true);
  let total = 0;
  // Continue strictly past the last timestamp instead of `.offset(offset)` restarts
  // (H11). Equal timestamps share one non-unique index key, so process all rows at
  // the boundary timestamp once via `equals` rather than paging through them.
  let afterAt: number | null = null;
  for (;;) {
    const page: Movement[] =
      afterAt === null
        ? await betweenAll(-Infinity).limit(MOVEMENT_READ_PAGE).toArray()
        : await indexed()
            .between([productId, afterAt], [productId, Infinity], false, true)
            .limit(MOVEMENT_READ_PAGE)
            .toArray();
    if (page.length === 0) break;
    const lastAt: number = Number(page[page.length - 1]?.created_at ?? 0);
    for (const row of page) {
      const at = Number(row.created_at ?? 0);
      if (at < lastAt) total += Number(row.qty_delta_milli ?? 0);
    }
    const sameAt: Movement[] = await indexed()
      .equals([productId, lastAt])
      .toArray();
    for (const row of sameAt) total += Number(row.qty_delta_milli ?? 0);
    if (page.length < MOVEMENT_READ_PAGE) break;
    afterAt = lastAt;
  }
  return total;
}

/** Signed delta an adjustment would write (for the live "New on hand"). */
export function adjustDelta(
  kind: AdjustKind,
  qtyMilli: number,
  current: number,
): number {
  if (kind === 'in') return qtyMilli;
  if (kind === 'out') return -qtyMilli;
  if (kind === 'count') return qtyMilli - current;
  return qtyMilli;
}

function reasonFor(input: AdjustInput): AdjustReason {
  if (input.kind === 'count') return 'count';
  if (input.kind === 'fix') return 'entry_fix';
  const list: readonly string[] =
    input.kind === 'in' ? IN_REASONS : OUT_REASONS;
  if (!input.reason || !list.includes(input.reason))
    throw new StockAdjustError('qty');
  return input.reason;
}

async function insertMovement(
  w: Writer,
  product: MasterRow,
  delta: number,
  reason: string,
  ctx: LedgerContext,
  extra: { unitCost: number | null; note: string; id?: string },
) {
  return w.insert('stock_movements', {
    id: extra.id ?? newId(w.now),
    product_id: product.id,
    qty_delta_milli: delta,
    reason_code: reason,
    ref_type: 'adjustment',
    ref_id: null,
    unit_cost: extra.unitCost,
    note: extra.note,
    branch_id: ctx.branch_id,
    device_id: ctx.device_id,
    staff_id: ctx.staff_id,
    business_date: businessDate(w.now, ctx.timeZone),
    created_at: w.now,
  });
}

/**
 * One adjustment. `count` uses the on-hand at the moment of saving; a count equal to on hand
 * writes nothing and returns null.
 */
export async function adjustStock(
  db: BikriDb,
  input: AdjustInput,
  ctx: LedgerContext,
  now = Date.now(),
) {
  const reason = reasonFor(input);
  const note = (input.note ?? '').trim();
  if (!Number.isSafeInteger(input.qtyMilli)) throw new StockAdjustError('qty');
  if ((input.kind === 'in' || input.kind === 'out') && input.qtyMilli <= 0)
    throw new StockAdjustError('qty');
  if (input.kind === 'count' && input.qtyMilli < 0)
    throw new StockAdjustError('qty');
  if (input.kind === 'fix' && input.qtyMilli === 0)
    throw new StockAdjustError('qty');
  if (needsNote(reason) && !note) throw new StockAdjustError('note');
  if (note.length > NOTE_MAX) throw new StockAdjustError('note');
  const costed = needsCost(reason);
  const unitCost = costed ? input.unitCost : null;
  if (
    costed &&
    (unitCost == null || !Number.isSafeInteger(unitCost) || unitCost < 0)
  )
    throw new StockAdjustError('cost');
  if (input.adjustmentId) {
    const existing = await db.stock_movements.get(input.adjustmentId);
    if (existing) return existing;
  }
  return writeAction(
    db,
    async (w) => {
      if (input.adjustmentId) {
        const duplicate = (await w
          .table('stock_movements')
          .get(input.adjustmentId)) as SyncedRow | undefined;
        if (duplicate) return duplicate;
      }
      const product = await w
        .table<MasterRow, string>('products')
        .get(input.productId);
      if (!product || product.deleted_at || product.track_stock !== 1)
        throw new StockAdjustError('product');
      // A count is absolute: derive the delta from the movements, not from a cache that a
      // restore/snapshot may still be rebuilding. Other kinds are relative and need only
      // the current level for the weighted-average update.
      const current =
        input.kind === 'count'
          ? await onHandExact(w, product.id)
          : await onHand(w, product.id);
      const delta = adjustDelta(input.kind, input.qtyMilli, current);
      if (delta === 0) return null;
      if (costed && unitCost != null) {
        const avg = nextAvgCost({
          on_hand_milli: current,
          avg_cost: Number(product.avg_cost ?? 0),
          qty_milli: delta,
          unit_cost: unitCost,
        });
        await w.update('products', product.id, {
          avg_cost: avg,
          last_cost: unitCost,
        });
      }
      return insertMovement(w, product, delta, reason, ctx, {
        unitCost: unitCost ?? null,
        note,
        id: input.adjustmentId,
      });
    },
    {
      now,
      actor: ctx.staff_id,
      tables: writeScope('products', 'stock_movements', 'stock_levels'),
    },
  );
}

// --- stock count (screens/09) ---

export type CountScope =
  | { kind: 'all' }
  | { kind: 'category'; categoryId: string }
  | { kind: 'low' };

export type CountDraft = {
  /** Stable id for the draft's applied-id key (V18); old drafts fall back to started_at. */
  id?: string;
  scope: CountScope;
  started_at: number;
  /** product id → on hand when the count started (display only). */
  expected: Record<string, number>;
  /** product id → counted milli. */
  counted: Record<string, number>;
  /** Products whose chunk already committed; a retry must not apply them again. */
  applied?: string[];
};

export const DRAFT_KEY = 'stock_count_draft';
/**
 * A tiny companion key written with every draft save. A tab compares it with the stamp of
 * its cached draft instead of reading the 250 KB draft on every scan, so another tab's
 * save/discard/start is noticed (SYNC-L7).
 */
export const DRAFT_STAMP_KEY = 'stock_count_draft_stamp';
/** Per-draft applied ids: Finish writes this small key per chunk, never the full draft. */
export const APPLIED_KEY_PREFIX = 'stock_count_applied:';

export function countAppliedKey(draft: {
  id?: string;
  started_at: number;
}): string {
  return `${APPLIED_KEY_PREFIX}${draft.id ?? String(draft.started_at)}`;
}

let stampSeq = 0;
function newDraftStamp(): string {
  stampSeq += 1;
  return `${Date.now().toString(36)}-${stampSeq.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

export async function countProductsWithLevels(
  db: BikriDb,
  scope: CountScope,
): Promise<{ products: MasterRow[]; levels: Map<string, number> }> {
  const source =
    scope.kind === 'category'
      ? await db.products
          .where('category_id')
          .equals(scope.categoryId)
          .toArray()
      : await db.products.where('track_stock').equals(1).toArray();
  const active = source.filter((p) => !p.deleted_at && p.track_stock === 1);
  const levels = new Map<string, number>();
  if (scope.kind === 'category' && active.length <= 500) {
    const fetched = await db.stock_levels.bulkGet(active.map((p) => p.id));
    for (const row of fetched) {
      if (row) levels.set(row.product_id, row.on_hand_milli);
    }
  } else {
    for (const l of await db.stock_levels.toArray()) {
      levels.set(l.product_id, l.on_hand_milli);
    }
  }
  const products =
    scope.kind === 'low'
      ? active.filter((p) => {
          const min = Number(p.min_stock_milli ?? 0);
          const level = levels.get(p.id) ?? 0;
          return level <= 0 || (min > 0 && level <= min);
        })
      : active;
  return {
    products: products.sort((a, b) =>
      String(a.name_en).localeCompare(String(b.name_en)),
    ),
    levels,
  };
}

export async function countProducts(
  db: BikriDb,
  scope: CountScope,
): Promise<MasterRow[]> {
  return (await countProductsWithLevels(db, scope)).products;
}

export async function startCount(
  db: BikriDb,
  scope: CountScope,
  now = Date.now(),
): Promise<CountDraft> {
  const { products, levels } = await countProductsWithLevels(db, scope);
  const expected: Record<string, number> = {};
  for (const p of products) expected[p.id] = levels.get(p.id) ?? 0;
  const draft: CountDraft = {
    id: newId(now),
    scope,
    started_at: now,
    expected,
    counted: {},
    applied: [],
  };
  cancelScheduledSave(db);
  await saveCountDraft(db, draft);
  return draft;
}

/**
 * The draft is read once per count; the Products screen keeps its own copy while the
 * draft is being edited. A pending write is newer than `kv`, so return it first.
 */
export async function loadCountDraft(db: BikriDb): Promise<CountDraft | null> {
  // Read kv first: Dexie's liveQuery must see this read before any non-Dexie
  // await, otherwise it never subscribes to the draft key and a started count
  // would leave the screen on the scope picker.
  const stored = (await db.kv.get(DRAFT_KEY))?.value as CountDraft | undefined;
  const stamp = (await db.kv.get(DRAFT_STAMP_KEY))?.value;
  // A newer draft may still be waiting for the debounced write; return it so the
  // UI never reverts to the older kv copy.
  const pending = pendingDrafts.get(db);
  if (pending !== undefined) return pending.draft;
  const draft = stored ?? null;
  draftCache.set(db, draft);
  if (typeof stamp === 'string') draftStamps.set(db, stamp);
  else draftStamps.delete(db);
  return draft;
}

export async function saveCountDraft(
  db: BikriDb,
  draft: CountDraft,
): Promise<void> {
  cancelScheduledSave(db);
  draftCache.set(db, draft);
  const stamp = newDraftStamp();
  draftStamps.set(db, stamp);
  // Serialise writes: a debounced save and a Finish flush must land in call order.
  const run = saveChain.then(() =>
    db.transaction('rw', db.kv, async () => {
      await db.kv.put({ key: DRAFT_KEY, value: draft });
      await db.kv.put({ key: DRAFT_STAMP_KEY, value: stamp });
    }),
  );
  saveChain = run.catch(() => undefined);
  await run;
}

let saveChain: Promise<unknown> = Promise.resolve();

/** Copy retained while a count is open, so a tap never re-reads the 250 KB draft. */
const draftCache = new WeakMap<BikriDb, CountDraft | null>();
/** Stamp of the stored draft that `draftCache` matches. */
const draftStamps = new WeakMap<BikriDb, string>();
/** A draft waiting for the debounced write; the UI already shows it. */
const pendingDrafts = new WeakMap<
  BikriDb,
  { draft: CountDraft; timer: ReturnType<typeof setTimeout> }
>();
const DRAFT_WRITE_DELAY_MS = 350;

/** False when another tab saved, discarded or restarted the draft since our last read. */
async function draftIsCurrent(db: BikriDb): Promise<boolean> {
  const stored = (await db.kv.get(DRAFT_STAMP_KEY))?.value;
  const cached = draftStamps.get(db);
  return typeof stored === 'string' ? stored === cached : cached === undefined;
}

function cancelScheduledSave(db: BikriDb): void {
  const pending = pendingDrafts.get(db);
  if (pending === undefined) return;
  clearTimeout(pending.timer);
  pendingDrafts.delete(db);
}

/**
 * Writes the pending draft now. The screen calls this on hide/unmount and before
 * Finish, so a last tap is never lost; the timer keeps a fast count from rewriting
 * the whole draft on every digit.
 */
export async function flushCountDraft(db: BikriDb): Promise<void> {
  const pending = pendingDrafts.get(db);
  if (pending === undefined) return;
  pendingDrafts.delete(db);
  clearTimeout(pending.timer);
  await saveCountDraft(db, pending.draft);
}

function scheduleCountDraft(db: BikriDb, draft: CountDraft): CountDraft {
  cancelScheduledSave(db);
  draftCache.set(db, draft);
  const timer = setTimeout(() => {
    const pending = pendingDrafts.get(db);
    if (pending === undefined) return;
    pendingDrafts.delete(db);
    void saveCountDraft(db, pending.draft).catch(() => undefined);
  }, DRAFT_WRITE_DELAY_MS);
  pendingDrafts.set(db, { draft, timer });
  return draft;
}

let draftChain: Promise<unknown> = Promise.resolve();
const draftCountedCounts = new WeakMap<CountDraft, number>();
const draftExpectedCounts = new WeakMap<Record<string, number>, number>();

/** Number of SKUs in the frozen count scope without rebuilding Object.keys per render. */
export function expectedCountOf(draft: CountDraft): number {
  let count = draftExpectedCounts.get(draft.expected);
  if (count === undefined) {
    count = Object.keys(draft.expected).length;
    draftExpectedCounts.set(draft.expected, count);
  }
  return count;
}

/** Number of counted SKUs without recomputing `Object.keys` on every render. */
export function countedCountOf(draft: CountDraft | null): number {
  if (draft === null) return 0;
  let count = draftCountedCounts.get(draft);
  if (count === undefined) {
    count = Object.keys(draft.counted).length;
    draftCountedCounts.set(draft, count);
  }
  return count;
}

/**
 * Serialised read-modify-write of one product's count on the stored draft, so fast scans
 * never lose a +1 (each change reads the latest draft, not a rendered copy). The write
 * is coalesced; Finish flushes it first.
 */
export function updateCount(
  db: BikriDb,
  productId: string,
  next: (current: number | undefined) => number | null,
): Promise<CountDraft | null> {
  const run = draftChain.then(async () => {
    let draft: CountDraft | null | undefined = pendingDrafts.get(db)?.draft;
    // The cache is only valid while the stored draft still carries its stamp: another
    // tab may have discarded or restarted the count, and this tab must not resurrect it.
    if (draft === undefined && draftCache.has(db) && (await draftIsCurrent(db)))
      draft = draftCache.get(db) ?? null;
    if (draft === undefined) draft = await loadCountDraft(db);
    if (!draft) {
      draftCache.set(db, null);
      return null;
    }
    // Mutate the counted map in place: cloning a 5,000-entry object on every tap was
    // O(N²). The returned draft wrapper is still a fresh object for React.
    const counted = draft.counted;
    const previousCount = countedCountOf(draft);
    const had = Object.hasOwn(counted, productId);
    const value = next(had ? counted[productId] : undefined);
    if (value === null) delete counted[productId];
    else counted[productId] = value;
    const nextDraft = { ...draft, counted };
    const nowHas = Object.hasOwn(counted, productId);
    draftCountedCounts.set(
      nextDraft,
      previousCount + (nowHas ? 1 : 0) - (had ? 1 : 0),
    );
    return scheduleCountDraft(db, nextDraft);
  });
  draftChain = run.catch(() => undefined);
  return run;
}

export async function discardCount(db: BikriDb): Promise<void> {
  cancelScheduledSave(db);
  draftCache.set(db, null);
  draftStamps.delete(db);
  await draftChain.catch(() => undefined);
  // Queue the delete behind any draft write that is already in flight, otherwise a
  // slow save could recreate the draft after it was discarded.
  const run = saveChain.then(() =>
    db.transaction('rw', db.kv, async () => {
      await db.kv.delete(DRAFT_KEY);
      await db.kv.delete(DRAFT_STAMP_KEY);
      // Finish stores per-chunk applied ids in a small key; discard removes it too (and
      // any stale key left by a crashed finish).
      const appliedKeys = await db.kv
        .where('key')
        .startsWith(APPLIED_KEY_PREFIX)
        .primaryKeys();
      if (appliedKeys.length > 0) await db.kv.bulkDelete(appliedKeys);
    }),
  );
  saveChain = run.catch(() => undefined);
  await run;
}

export type CountResult = {
  movements: number;
  counted: number;
  valueDiff: number;
};

/**
 * Finish count: one `count` movement per product whose counted quantity differs from the
 * on-hand **now**; uncounted products are skipped unless `zeroUncounted`. Work is split into
 * chunks so a count of hundreds of products stays below the 200-op action limit. The draft is
 * cleared only after every chunk succeeds; retrying a partially applied count is safe because
 * the remaining deltas are zero.
 */
export async function finishCount(
  db: BikriDb,
  draft: CountDraft,
  options: {
    zeroUncounted: boolean;
    onProgress?: (done: number, total: number) => void;
  },
  ctx: LedgerContext,
  now = Date.now(),
): Promise<CountResult> {
  // Let an in-flight scan update finish before snapshotting/cancelling the debounce:
  // otherwise it could resolve after Finish cancels the timer and schedule a fresh
  // save with stale or empty applied ids over the cleared draft (POS-M4).
  await draftChain.catch(() => undefined);
  // Persist the complete snapshot for retries. A missing key in a newer draft
  // means the operator cleared that count, so merging maps would resurrect it.
  await flushCountDraft(db);
  await saveChain;
  await draftChain;
  const stored = await loadCountDraft(db);
  if (!stored || countAppliedKey(stored) !== countAppliedKey(draft))
    throw new Error('Stock count draft changed');
  const storedApplied = (await db.kv.get(countAppliedKey(draft)))?.value;
  const source = {
    ...stored,
    applied: [
      ...new Set([
        ...(draft.applied ?? []),
        ...(stored.applied ?? []),
        ...(Array.isArray(storedApplied) ? (storedApplied as string[]) : []),
      ]),
    ],
  };
  const appliedKey = countAppliedKey(source);
  const applied = new Set(source.applied);
  const ids = Object.keys(source.expected).filter((id) => !applied.has(id));
  const totalCounted = Object.keys(source.expected).length;
  const resumed = totalCounted - ids.length;
  const result: CountResult = { movements: 0, counted: 0, valueDiff: 0 };
  const chunkSize = 90;
  for (let offset = 0; offset < ids.length; offset += chunkSize) {
    const slice = ids.slice(offset, offset + chunkSize);
    let chunkStamp = '';
    const part = await writeAction(
      db,
      async (w) => {
        let movements = 0;
        let counted = 0;
        let valueDiff = 0;
        // A count is absolute: derive the on-hand from the movement ledger, never
        // from stock_levels, which may still be stale while a cache rebuild runs.
        const products = await w
          .table<MasterRow, string>('products')
          .bulkGet(slice);
        const deletes = new Map<string, MasterRow>();
        for (const [index, id] of slice.entries()) {
          const has = Object.hasOwn(source.counted, id);
          if (!has && !options.zeroUncounted) continue;
          const product = products[index];
          if (!product || product.deleted_at || product.track_stock !== 1)
            continue;
          deletes.set(id, product);
        }
        const exactRows = await Promise.all(
          [...deletes.keys()].map(
            async (id) => [id, await onHandExact(w, id)] as const,
          ),
        );
        const exact = new Map(exactRows);
        const movementRows: SyncedRow[] = [];
        const finalQty = new Map<string, number>();
        for (const [index, id] of slice.entries()) {
          const has = Object.hasOwn(source.counted, id);
          if (!has && !options.zeroUncounted) continue;
          const qty = has ? (source.counted[id] ?? 0) : 0;
          if (has) counted += 1;
          const product = products[index];
          if (!product || product.deleted_at || product.track_stock !== 1)
            continue;
          finalQty.set(id, qty);
          const onHand = exact.get(id) ?? 0;
          const delta = qty - onHand;
          if (delta === 0) continue;
          movementRows.push({
            id: newId(w.now),
            product_id: product.id,
            qty_delta_milli: delta,
            reason_code: 'count',
            ref_type: 'adjustment',
            ref_id: null,
            unit_cost: null,
            note: '',
            branch_id: ctx.branch_id,
            device_id: ctx.device_id,
            staff_id: ctx.staff_id,
            business_date: businessDate(w.now, ctx.timeZone),
            created_at: w.now,
          });
          movements += 1;
          valueDiff += mulDivRound(delta, Number(product.avg_cost ?? 0), 1000);
        }
        if (movementRows.length > 0)
          await w.insertMany('stock_movements', movementRows);
        // A count is absolute: make the derived cache equal the counted quantity even if
        // it had drifted before this count (the movement delta was derived from the ledger,
        // not from the bad cache). Preserve the slow-mover date.
        if (finalQty.size > 0) {
          const levelIds = [...finalQty.keys()];
          const levelTable = w.table<
            {
              product_id: string;
              on_hand_milli: number;
              last_sold_date?: string | null;
            },
            string
          >('stock_levels');
          const levels = await levelTable.bulkGet(levelIds);
          const repaired = levelIds.flatMap((id, index) => {
            const level = levels[index];
            const onHand = finalQty.get(id) ?? 0;
            // Leaving a matching level alone also preserves a missing last_sold_date so
            // slowMoversReport can backfill it from sales history (POS-M2).
            if (level && Number(level.on_hand_milli) === onHand) return [];
            return [
              {
                product_id: id,
                on_hand_milli: onHand,
                // Keep an absent date absent: writing null would suppress the backfill.
                ...(level && level.last_sold_date !== undefined
                  ? { last_sold_date: level.last_sold_date }
                  : {}),
              },
            ];
          });
          if (repaired.length > 0) await levelTable.bulkPut(repaired);
        }
        // Persist the applied ids in the same transaction as the movements. If the tab
        // dies after this commit, the retry skips the chunk instead of re-applying the
        // count over sales that happened in between. Keep this in its own small key:
        // rewriting the ~250 KB draft every 90 items was megabytes of write amplification.
        const nextApplied = [...new Set([...applied, ...slice])];
        chunkStamp = newDraftStamp();
        await w.table<{ key: string; value: unknown }>('kv').bulkPut([
          { key: appliedKey, value: nextApplied },
          { key: DRAFT_STAMP_KEY, value: chunkStamp },
        ]);
        return { movements, counted, valueDiff };
      },
      {
        now,
        tables: writeScope('products', 'stock_movements', 'stock_levels', 'kv'),
      },
    );
    result.movements += part.movements;
    result.counted += part.counted;
    result.valueDiff += part.valueDiff;
    if (chunkStamp !== '') draftStamps.set(db, chunkStamp);
    for (const id of slice) applied.add(id);
    options.onProgress?.(
      Math.min(totalCounted, resumed + offset + slice.length),
      totalCounted,
    );
    // writeAction already persisted the applied key/stamp; update the in-memory cache
    // without queuing a second draft write (POS-M4).
    draftCache.set(db, { ...source, applied: [...applied] });
  }
  await writeAction(
    db,
    (w) =>
      auditLog(w, {
        action: 'stock_count',
        entity: 'stock',
        entity_id: ctx.device_id,
        before_json: null,
        after_json: JSON.stringify({
          scope: source.scope,
          items_counted: result.counted,
          movements: result.movements,
          value_diff: result.valueDiff,
        }),
        device_id: ctx.device_id,
        staff_id: ctx.staff_id,
        created_at: now,
      }),
    { now, actor: ctx.staff_id, tables: writeScope('audit_log') },
  );
  await discardCount(db);
  return result;
}
