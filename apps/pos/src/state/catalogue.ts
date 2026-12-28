import { addDays } from '@bikri/core';
import type { BikriDb, MasterRow } from '@bikri/db';
import Dexie, { type ObservabilitySet } from 'dexie';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type BundleInfo,
  buildBundleInfoMap,
  bundleInfoOf,
  filterAndSortProducts,
  type ProductListRow,
  soldByProduct,
  stockStateOf,
} from '../data/catalog.ts';
import { getDb } from '../data/db.ts';
import { shopTimeZoneValue } from '../data/shopTimeZone.ts';
import { onLocalWrite } from '../data/write.ts';

/**
 * Catalogue reads for the Sell grid and the Products list.
 *
 * The master rows and the stock levels are separate live queries: a sale only changes
 * `stock_levels`, so it must not re-read every product, barcode and category. The 30-day
 * sales figure is a session cache (not a live query) — otherwise every completed sale
 * would re-run the whole catalogue query.
 */
export type CatalogueMaster = {
  products: MasterRow[];
  categories: Map<string, MasterRow>;
  barcodes: Map<string, string[]>;
  bundleItems: MasterRow[];
};

/** Bumped by every catalogue write/pull; caches below are valid only for one revision. */
let catalogueRevision = 0;
/** Stock-only writes (a sale) bump this, so the master rows are not rebuilt. */
let stockRevision = 0;
/** React subscriptions for the two revisions above. */
const revisionListeners = new Set<() => void>();
let masterCache: {
  tenant: string;
  revision: number;
  value: CatalogueMaster;
} | null = null;
let levelsCache: {
  tenant: string;
  revision: number;
  value: Map<string, number>;
} | null = null;
/**
 * The stock rows changed by the newest `storagemutated` event. A sale writes a few
 * `stock_levels` rows; patching those rows avoids re-reading all 5,000 levels. A broad
 * range (bulk import/restore) falls back to the full read.
 */
let stockPatch: {
  tenant: string;
  keys: Set<string>;
  /** `stockRevision` the cache was at before this patch was queued. */
  baseRevision: number;
} | null = null;
/**
 * The exact keys a patched levels map changed. `patchCatalogueIndex` reads this instead
 * of diffing all 5,000 levels on every sale; maps built by a full read have no entry and
 * take the diff path.
 */
const LEVEL_PATCHES = new WeakMap<
  Map<string, number>,
  { base: ReadonlyMap<string, number>; keys: readonly string[] }
>();

function notifyRevisions(): void {
  for (const listener of revisionListeners) listener();
}

function bumpCatalogue(): void {
  catalogueRevision += 1;
  masterCache = null;
  warmCatalogue = null;
  notifyRevisions();
}

function bumpStock(clearCache = true): void {
  stockRevision += 1;
  if (clearCache) {
    levelsCache = null;
    stockPatch = null;
  }
  notifyRevisions();
}

function subscribeRevisions(listener: () => void): () => void {
  revisionListeners.add(listener);
  return () => {
    revisionListeners.delete(listener);
  };
}

const WARM_TABLE_NAMES = new Set([
  'products',
  'product_barcodes',
  'bundle_items',
  'categories',
]);

let cachedCostMethod: { tenant: string; method: 'avg' | 'last' } | null = null;

export function getCachedCostMethod(
  tenant: string,
): 'avg' | 'last' | undefined {
  return cachedCostMethod?.tenant === tenant
    ? cachedCostMethod.method
    : undefined;
}

export function setCachedCostMethod(
  tenant: string,
  method: 'avg' | 'last',
): void {
  cachedCostMethod = { tenant, method };
}

/** `idb://<db>/<table>/<index>` → table name, or '' for a non-table part. */
function tableFromPart(part: string): string {
  return /^idb:\/\/[^/]+\/([^/]+)(?:\/|$)/u.exec(part)?.[1] ?? '';
}

/**
 * Exact primary keys in a `stock_levels` mutation part. A keyed `put`/`delete`
 * produces exact `from === to` ranges; a bulk operation may produce a broad range, in
 * which case we return null and the caller does the full read.
 */
export function stockKeys(parts: ObservabilitySet): {
  tenant: string;
  keys: Set<string>;
} | null {
  let tenant: string | null = null;
  let sawStock = false;
  let valid = true;
  const keys = new Set<string>();
  for (const [part, tree] of Object.entries(parts)) {
    if (tableFromPart(part) !== 'stock_levels') continue;
    sawStock = true;
    const dbName = /^idb:\/\/([^/]+)\//u.exec(part)?.[1] ?? '';
    const currentTenant = dbName.startsWith('bikri-')
      ? dbName.slice('bikri-'.length)
      : dbName;
    if (tenant === null) tenant = currentTenant;
    else if (tenant !== currentTenant) valid = false;
    if (!valid) continue;
    const node = tree as unknown as {
      d?: number;
      from?: unknown;
      to?: unknown;
      l?: unknown;
      r?: unknown;
    } | null;
    if (!node || node.d === 0) continue;
    const walk = (current: typeof node | undefined): boolean => {
      if (current === undefined || current === null || current.d === 0)
        return true;
      if (typeof current.from !== 'string' || current.from !== current.to)
        return false;
      keys.add(current.from);
      if (keys.size > 500) return false;
      return (
        walk(current.l as typeof node | undefined) &&
        walk(current.r as typeof node | undefined)
      );
    };
    if (!walk(node)) valid = false;
  }
  if (!sawStock || !valid || tenant === null || keys.size === 0) return null;
  return { tenant, keys };
}

let crossTabHooked = false;
/** Flushes coalesced storagemutated work; local writeAction calls it right after the commit. */
let flushCataloguePending: (() => void) | null = null;

/**
 * Dexie broadcasts mutations from other tabs through `storagemutated`. The table
 * hooks below only see this tab's writes; without this listener a Sell/Product tab
 * would keep showing another tab's old price or stock until remount.
 */
function installCrossTabRevisions(): void {
  if (crossTabHooked) return;
  crossTabHooked = true;
  // Imports and pulls write many chunks in a burst. Coalesce structure/stock bumps
  // for 250 ms so another open tab reloads the catalogue once per burst (M8).
  const pending = {
    all: false,
    structure: false,
    stockAll: false,
    tenant: null as string | null,
    keys: new Set<string>(),
  };
  let burstTimer: ReturnType<typeof setTimeout> | null = null;
  const FLUSH_WINDOW_MS = 250;
  const hasPending = () =>
    pending.all ||
    pending.structure ||
    pending.stockAll ||
    (pending.tenant !== null && pending.keys.size > 0);
  const flush = () => {
    const all = pending.all;
    const structure = pending.structure;
    const stockAll = pending.stockAll;
    const tenant = pending.tenant;
    const keys = pending.keys;
    pending.all = false;
    pending.structure = false;
    pending.stockAll = false;
    pending.tenant = null;
    pending.keys = new Set();
    if (all) {
      bumpCatalogue();
      bumpStock();
      return;
    }
    if (structure) bumpCatalogue();
    if (stockAll) {
      bumpStock();
      return;
    }
    if (tenant === null || keys.size === 0) return;
    const previous = stockPatch;
    if (previous?.tenant === tenant) {
      const merged = new Set(previous.keys);
      for (const key of keys) merged.add(key);
      if (merged.size > 500) {
        bumpStock();
        return;
      }
      stockPatch = {
        tenant,
        keys: merged,
        baseRevision: previous.baseRevision,
      };
    } else {
      if (keys.size > 500) {
        bumpStock();
        return;
      }
      stockPatch = { tenant, keys, baseRevision: stockRevision };
    }
    bumpStock(false);
  };
  flushCataloguePending = flush;
  const endBurst = () => {
    burstTimer = null;
    if (hasPending()) flush();
  };
  const schedule = () => {
    if (burstTimer !== null) return;
    // First mutation when idle applies immediately so a same-tab product edit is
    // visible to a barcode scan on the next screen without waiting for a timer.
    flush();
    burstTimer = setTimeout(endBurst, FLUSH_WINDOW_MS);
  };
  Dexie.on('storagemutated', (parts: ObservabilitySet) => {
    if (parts.all) {
      pending.all = true;
      schedule();
      return;
    }
    let structure = false;
    let hasStock = false;
    for (const part of Object.keys(parts)) {
      const table = tableFromPart(part);
      if (table === 'stock_levels') hasStock = true;
      else if (WARM_TABLE_NAMES.has(table)) structure = true;
    }
    if (structure) pending.structure = true;
    if (hasStock) {
      const patch = stockKeys(parts);
      if (patch === null) {
        pending.stockAll = true;
      } else if (pending.tenant === null || pending.tenant === patch.tenant) {
        pending.tenant = patch.tenant;
        for (const key of patch.keys) pending.keys.add(key);
      } else {
        pending.tenant = patch.tenant;
        pending.keys = new Set(patch.keys);
      }
    }
    if (structure || hasStock) schedule();
  });
}

/**
 * Dexie broadcasts every committed write, including this tab's own writes, through
 * `storagemutated`. One listener therefore covers direct writes (dev/e2e seeders, pull
 * pages, operator restores) and other tabs; the old per-table hooks bumped the same
 * revision a second time for every local write.
 */
function installCatalogueHooks(): void {
  installCrossTabRevisions();
}

let masterInFlight: {
  tenant: string;
  revision: number;
  promise: Promise<CatalogueMaster>;
} | null = null;

/** Synchronously read the cached CatalogueMaster for `tenant` if loaded in memory. */
export type CatalogueLookups = {
  byCode: Map<string, MasterRow>;
  byBarcode: Map<string, MasterRow>;
  bySku: Map<string, MasterRow>;
  productById: Map<string, MasterRow>;
  bundleItemsByBundle: Map<string, MasterRow[]>;
};

const emptyLookups: CatalogueLookups = {
  byCode: new Map(),
  byBarcode: new Map(),
  bySku: new Map(),
  productById: new Map(),
  bundleItemsByBundle: new Map(),
};
const lookupCache = new WeakMap<CatalogueMaster, CatalogueLookups>();

/** Stable barcode/SKU and bundle-recipe maps derived once per master snapshot (H7). */
export function catalogueLookups(
  master: CatalogueMaster | null | undefined,
): CatalogueLookups {
  if (!master) return emptyLookups;
  const cached = lookupCache.get(master);
  if (cached) return cached;
  const byCode = new Map<string, MasterRow>();
  const byBarcode = new Map<string, MasterRow>();
  const bySku = new Map<string, MasterRow>();
  const productById = new Map<string, MasterRow>();
  for (const product of master.products) {
    productById.set(String(product.id), product);
    const sku = String(product.sku ?? '');
    if (sku) {
      if (!bySku.has(sku)) bySku.set(sku, product);
      if (!byCode.has(sku)) byCode.set(sku, product);
    }
    for (const barcode of master.barcodes.get(String(product.id)) ?? []) {
      if (!barcode) continue;
      if (!byBarcode.has(barcode)) byBarcode.set(barcode, product);
      if (!byCode.has(barcode)) byCode.set(barcode, product);
    }
  }
  const bundleItemsByBundle = new Map<string, MasterRow[]>();
  for (const item of master.bundleItems) {
    const bundleId = String(item.bundle_id);
    const list = bundleItemsByBundle.get(bundleId) ?? [];
    list.push(item);
    bundleItemsByBundle.set(bundleId, list);
  }
  const value = { byCode, byBarcode, bySku, productById, bundleItemsByBundle };
  lookupCache.set(master, value);
  return value;
}

export function getLoadedCatalogueMaster(
  tenant: string,
): CatalogueMaster | null {
  if (masterCache?.tenant === tenant) return masterCache.value;
  if (warmCatalogue?.tenant === tenant) return warmCatalogue.master;
  return null;
}

export function loadCatalogueMaster(db: BikriDb): Promise<CatalogueMaster> {
  installCatalogueHooks();
  const startedAt = catalogueRevision;
  if (masterCache?.tenant === db.tenantId && masterCache.revision === startedAt)
    return Promise.resolve(masterCache.value);
  // The lock-screen prewarm and the first /sell render can overlap; one read is enough.
  if (
    masterInFlight?.tenant === db.tenantId &&
    masterInFlight.revision === startedAt
  )
    return masterInFlight.promise;
  let promise!: Promise<CatalogueMaster>;
  promise = (async () => {
    const [products, categories, barcodeRows, bundleItems] = await Promise.all([
      db.products.toArray(),
      db.categories.toArray(),
      db.product_barcodes.toArray(),
      db.bundle_items.toArray(),
    ]);
    const categoryMap = new Map(
      categories
        .filter((category) => !category.deleted_at)
        .map((category) => [category.id, category]),
    );
    const barcodes = new Map<string, string[]>();
    for (const row of barcodeRows) {
      if (row.deleted_at) continue;
      const id = String(row.product_id);
      const list = barcodes.get(id);
      if (list === undefined) barcodes.set(id, [String(row.barcode)]);
      else list.push(String(row.barcode));
    }
    const value: CatalogueMaster = {
      products: products.filter((product) => !product.deleted_at),
      categories: categoryMap,
      barcodes,
      bundleItems: bundleItems.filter((row) => !row.deleted_at),
    };
    // A write that landed while these tables were being read bumped the revision and
    // cleared the cache. Do not stamp the stale snapshot with the new revision; the
    // subscription re-runs this read.
    if (startedAt === catalogueRevision)
      masterCache = { tenant: db.tenantId, revision: startedAt, value };
    return value;
  })().finally(() => {
    if (masterInFlight?.promise === promise) masterInFlight = null;
  });
  masterInFlight = { tenant: db.tenantId, revision: startedAt, promise };
  return promise;
}

export function useCatalogueMaster(): CatalogueMaster | undefined {
  const revision = useSyncExternalStore(
    subscribeRevisions,
    () => catalogueRevision,
    () => 0,
  );
  const [value, setValue] = useState<CatalogueMaster | undefined>(
    () => getWarmCatalogue(getDb().tenantId)?.master,
  );
  useEffect(() => {
    // `revision` is the subscription key; reading it keeps Biome's dep check honest.
    void revision;
    let alive = true;
    void loadCatalogueMaster(getDb())
      .then((next) => {
        if (alive) setValue(next);
      })
      .catch(() => {
        if (alive) setValue(undefined);
      });
    return () => {
      alive = false;
    };
  }, [revision]);
  return value;
}

let levelsInFlight: {
  tenant: string;
  revision: number;
  promise: Promise<Map<string, number>>;
} | null = null;

export function loadStockLevels(db: BikriDb): Promise<Map<string, number>> {
  installCatalogueHooks();
  const startedAt = stockRevision;
  if (levelsCache?.tenant === db.tenantId && levelsCache.revision === startedAt)
    return Promise.resolve(levelsCache.value);
  if (
    levelsInFlight?.tenant === db.tenantId &&
    levelsInFlight.revision === startedAt
  )
    return levelsInFlight.promise;
  // A sale writes a few rows; patch only those instead of reading all 5,000 levels.
  // The cache is retained across the revision bump for this path.
  const patch = stockPatch;
  if (patch !== null && patch.tenant === db.tenantId) stockPatch = null;
  let promise!: Promise<Map<string, number>>;
  promise = (async () => {
    if (
      patch !== null &&
      patch.tenant === db.tenantId &&
      levelsCache?.tenant === db.tenantId &&
      patch.baseRevision === levelsCache.revision
    ) {
      // Capture the base before awaiting: a rebuild/import can set `levelsCache` to
      // null or replace it with a newer snapshot while `bulkGet` is in flight.
      const base = levelsCache;
      const ids = [...patch.keys];
      const rows = await db.stock_levels.bulkGet(ids);
      if (levelsCache === base) {
        const value = new Map(base.value);
        for (let index = 0; index < ids.length; index += 1) {
          const id = ids[index] as string;
          const row = rows[index];
          if (row === undefined) value.delete(id);
          else value.set(id, row.on_hand_milli);
        }
        // Stamp with the revision the base cache belonged to, not the current one: a
        // newer mutation may have queued another patch while bulkGet was waiting, and
        // the next load must apply it on top of this value.
        levelsCache = { tenant: db.tenantId, revision: startedAt, value };
        LEVEL_PATCHES.set(value, { base: base.value, keys: ids });
        return value;
      }
      // A concurrent rebuild won; fall through to a complete read instead of
      // resurrecting the older snapshot.
    }
    const value = new Map(
      (await db.stock_levels.toArray()).map((level) => [
        level.product_id,
        level.on_hand_milli,
      ]),
    );
    if (startedAt === stockRevision)
      levelsCache = { tenant: db.tenantId, revision: startedAt, value };
    return value;
  })().finally(() => {
    if (levelsInFlight?.promise === promise) levelsInFlight = null;
  });
  levelsInFlight = { tenant: db.tenantId, revision: startedAt, promise };
  return promise;
}

export function useStockLevels(): Map<string, number> | undefined {
  const revision = useSyncExternalStore(
    subscribeRevisions,
    () => stockRevision,
    () => 0,
  );
  const [value, setValue] = useState<Map<string, number> | undefined>(
    () => getWarmCatalogue(getDb().tenantId)?.levels,
  );
  useEffect(() => {
    void revision;
    let alive = true;
    void loadStockLevels(getDb())
      .then((next) => {
        if (alive) setValue(next);
      })
      .catch(() => {
        if (alive) setValue(undefined);
      });
    return () => {
      alive = false;
    };
  }, [revision]);
  return value;
}

/** A short-lived prewarm from the lock screen; the live queries still own freshness. */
const WARM_TTL_MS = 5 * 60_000;
type WarmCatalogue = {
  tenant: string;
  at: number;
  master: CatalogueMaster;
  levels: Map<string, number>;
  sold: Map<string, number>;
  index: CatalogueIndex;
  rows: ProductListRow[];
  costMethod: 'avg' | 'last';
  revision: number;
};
let warmCatalogue: WarmCatalogue | null = null;
let warmInFlight: { tenant: string; promise: Promise<WarmCatalogue> } | null =
  null;

/** Load the catalogue while the lock screen is visible; the PIN typing hides the read. */
export function prewarmSellCatalogue(
  db: BikriDb,
  costMethod: 'avg' | 'last' = 'avg',
  now = Date.now(),
): Promise<WarmCatalogue> {
  if (
    warmCatalogue?.tenant === db.tenantId &&
    now - warmCatalogue.at < WARM_TTL_MS
  )
    return Promise.resolve(warmCatalogue);
  // An in-flight warm-up belongs to the tenant that started it. A shop switch must
  // start a new read instead of returning the old tenant's promise.
  if (warmInFlight?.tenant === db.tenantId) return warmInFlight.promise;
  const tenant = db.tenantId;
  const startedAtRevision = catalogueRevision;
  const startedAtStockRevision = stockRevision;
  let promise!: Promise<WarmCatalogue>;
  promise = (async () => {
    const [master, levels, sold] = await Promise.all([
      loadCatalogueMaster(db),
      loadStockLevels(db),
      sold30For(db),
    ]);
    const index = buildCatalogueIndex(master, levels, sold, costMethod);
    const result: WarmCatalogue = {
      tenant,
      at: Date.now(),
      master,
      levels,
      sold,
      index,
      rows: index.rows,
      costMethod,
      revision: startedAtRevision,
    };
    // A write or a later tenant's warm-up may have replaced this one while it was
    // reading; never publish a snapshot from an older catalogue revision.
    if (
      warmInFlight?.promise === promise &&
      startedAtRevision === catalogueRevision &&
      startedAtStockRevision === stockRevision
    )
      warmCatalogue = result;
    return result;
  })().finally(() => {
    if (warmInFlight?.promise === promise) warmInFlight = null;
  });
  warmInFlight = { tenant, promise };
  return promise;
}

export function getWarmCatalogue(
  tenant: string,
  now = Date.now(),
): WarmCatalogue | null {
  return warmCatalogue?.tenant === tenant &&
    now - warmCatalogue.at < WARM_TTL_MS
    ? warmCatalogue
    : null;
}

/**
 * Clear the warm snapshots without touching the revisions. Use after a write burst that
 * already emitted `storagemutated`; bumping again would reload the same tables twice.
 */
export function invalidateWarmCatalogue(): void {
  warmCatalogue = null;
  warmInFlight = null;
}

/** Test/shop-switch hook. */
export function clearWarmCatalogue(): void {
  invalidateWarmCatalogue();
  bumpCatalogue();
  bumpStock();
}

const SOLD_TTL_MS = 30 * 60_000;
let soldCache: {
  tenant: string;
  at: number;
  value: Map<string, number>;
} | null = null;

let soldInFlight: {
  tenant: string;
  epoch: number;
  promise: Promise<Map<string, number>>;
} | null = null;
let soldEpoch = 0;

export function sold30For(db: BikriDb): Promise<Map<string, number>> {
  if (
    soldCache?.tenant === db.tenantId &&
    Date.now() - soldCache.at < SOLD_TTL_MS
  )
    return Promise.resolve(soldCache.value);
  // Lock-screen prewarm and /sell mount overlap; join the same 30-day scan.
  if (soldInFlight?.tenant === db.tenantId && soldInFlight.epoch === soldEpoch)
    return soldInFlight.promise;
  const epoch = soldEpoch;
  let promise!: Promise<Map<string, number>>;
  promise = (async () => {
    const shop = await db.shop.get('shop');
    const timeZone = shopTimeZoneValue(shop);
    const value = await soldByProduct(db, 30, Date.now(), timeZone);
    // A refund/void cleared the cache while this scan was running; do not stamp or
    // return the stale result. The epoch mismatch starts a fresh scan.
    if (epoch !== soldEpoch) return sold30For(db);
    soldCache = { tenant: db.tenantId, at: Date.now(), value };
    return value;
  })().finally(() => {
    if (soldInFlight?.promise === promise) soldInFlight = null;
  });
  soldInFlight = { tenant: db.tenantId, epoch, promise };
  return promise;
}

/** Clear after a restore/leave-shop or in tests; normal writes keep the 5-minute cache. */
export function clearSoldCache(): void {
  soldCache = null;
  soldEpoch += 1;
  soldInFlight = null;
}

/**
 * Adds one completed sale to the warm 30-day sold map so returning to `/sell` does not
 * rescan the range. A refund/void still clears the cache because it subtracts from the
 * same figure. A backdated sale outside the window is ignored.
 */
export function recordSoldSale(
  lines: readonly {
    product_id?: string | null;
    qty_milli: number;
    bundle_id?: string | null;
    bundle_group?: string | null;
    bundle_qty?: number | null;
  }[],
  businessDate: string,
  today: string,
  now = Date.now(),
): void {
  if (businessDate < addDays(today, -29) || businessDate > today) return;
  const cache = soldCache;
  if (cache === null) return;
  const tenant = getDb().tenantId;
  if (cache.tenant !== tenant) return;
  const value = new Map(cache.value);
  const bundles = new Set<string>();
  for (const line of lines) {
    if (line.bundle_id && line.bundle_group) {
      const group = String(line.bundle_group);
      if (!bundles.has(group)) {
        bundles.add(group);
        const qty = Number(line.bundle_qty ?? 0);
        const count = Number.isSafeInteger(qty) && qty > 0 ? qty : 1;
        const id = String(line.bundle_id);
        value.set(id, (value.get(id) ?? 0) + count * 1000);
      }
    }
    if (!line.product_id) continue;
    const id = String(line.product_id);
    value.set(id, (value.get(id) ?? 0) + Number(line.qty_milli));
  }
  soldCache = { tenant, at: now, value };
  if (warmCatalogue !== null && warmCatalogue.tenant === tenant) {
    warmCatalogue.sold = value;
  }
}

/** Subtract a locally committed refund from the 30-day sold snapshot in place. */
export function recordRefundSold(
  lines: readonly {
    product_id?: string | null;
    qty_milli: number;
    bundle_id?: string | null;
    bundle_group?: string | null;
    bundle_component_qty_milli?: number | null;
  }[],
  businessDate: string,
  today: string,
  now = Date.now(),
): void {
  if (businessDate < addDays(today, -29) || businessDate > today) return;
  const cache = soldCache;
  if (cache === null) return;
  const tenant = getDb().tenantId;
  if (cache.tenant !== tenant) return;
  const value = new Map(cache.value);
  const seenGroups = new Set<string>();
  for (const line of lines) {
    if (line.bundle_id && line.bundle_group) {
      const group = String(line.bundle_group);
      if (!seenGroups.has(group)) {
        seenGroups.add(group);
        const perBundle = Number(line.bundle_component_qty_milli ?? 0);
        const qty = Number(line.qty_milli);
        if (
          perBundle > 0 &&
          Number.isSafeInteger(qty) &&
          qty > 0 &&
          qty % perBundle === 0
        ) {
          const id = String(line.bundle_id);
          value.set(
            id,
            (value.get(id) ?? 0) - Math.floor(qty / perBundle) * 1000,
          );
        }
      }
    }
    if (!line.product_id) continue;
    const id = String(line.product_id);
    value.set(id, (value.get(id) ?? 0) - Number(line.qty_milli));
  }
  soldCache = { tenant, at: now, value };
  if (warmCatalogue !== null && warmCatalogue.tenant === tenant) {
    warmCatalogue.sold = value;
  }
}

/** Subtract a locally voided sale from the 30-day sold snapshot in place. */
export function recordVoidSold(
  sale: Record<string, unknown> & { business_date?: unknown },
  lines: readonly (Record<string, unknown> & {
    product_id?: unknown;
    qty_milli?: unknown;
    bundle_id?: unknown;
    bundle_group?: unknown;
    bundle_qty?: unknown;
  })[],
  today: string,
  now = Date.now(),
): void {
  const date = String(sale.business_date ?? '');
  if (date < addDays(today, -29) || date > today) return;
  const cache = soldCache;
  if (cache === null) return;
  const tenant = getDb().tenantId;
  if (cache.tenant !== tenant) return;
  const value = new Map(cache.value);
  const seenGroups = new Set<string>();
  for (const line of lines) {
    if (line.bundle_id && line.bundle_group) {
      const group = String(line.bundle_group);
      if (!seenGroups.has(group)) {
        seenGroups.add(group);
        const qty = Number(line.bundle_qty ?? 0);
        const count = Number.isSafeInteger(qty) && qty > 0 ? qty : 1;
        const id = String(line.bundle_id);
        value.set(id, (value.get(id) ?? 0) - count * 1000);
      }
    }
    if (!line.product_id) continue;
    const id = String(line.product_id);
    value.set(id, (value.get(id) ?? 0) - Number(line.qty_milli));
  }
  soldCache = { tenant, at: now, value };
  if (warmCatalogue !== null && warmCatalogue.tenant === tenant) {
    warmCatalogue.sold = value;
  }
}

const WARM_TABLES = new Set([
  'products',
  'product_barcodes',
  'bundle_items',
  'categories',
]);

// Completed sales are added in place by `recordSoldSale`; local refunds and voids
// subtract in place via the record helpers. Pulls/restores still clear the whole
// snapshot because they can replay arbitrary rows. The catalogue revision is
// invalidated by `storagemutated` above; bumping it here as well would reload twice.
onLocalWrite((_count, tables) => {
  const touchesCatalogue = tables.some((table) => WARM_TABLES.has(table));
  if (touchesCatalogue) invalidateWarmCatalogue();
  // Same-tab repository writes must stay immediately visible; the 250 ms
  // coalescing window is for the cross-tab broadcast storm (M8), not a stale UI.
  if (touchesCatalogue || tables.includes('stock_levels'))
    flushCataloguePending?.();
});

export function useSold30(): Map<string, number> | undefined {
  const [sold, setSold] = useState<Map<string, number> | undefined>(
    () => getWarmCatalogue(getDb().tenantId)?.sold,
  );
  useEffect(() => {
    let alive = true;
    const db = getDb();
    void sold30For(db).then((value) => {
      if (alive) setSold(value);
    });
    return () => {
      alive = false;
    };
  }, []);
  return sold;
}

/** One row; the haystack is built once here so a keystroke only runs `includes`. */
function buildProductRow(
  product: MasterRow,
  master: CatalogueMaster,
  levels: ReadonlyMap<string, number>,
  sold: ReadonlyMap<string, number>,
  bundle: BundleInfo | undefined,
): ProductListRow {
  const onHand = bundle
    ? (bundle.availability ?? 0) * 1000
    : (levels.get(product.id) ?? 0);
  const row: ProductListRow = {
    product,
    category: master.categories.get(String(product.category_id)) ?? null,
    onHand,
    sold30: sold.get(product.id) ?? 0,
    barcodes: master.barcodes.get(product.id) ?? [],
    stockState: stockStateOf(product, onHand, bundle),
    ...(bundle ? { bundle } : {}),
  };
  return { ...row, haystack: productHaystack(row) };
}

/** Build the list rows once; filtering and sorting happen in memory on each keystroke. */
export function buildProductRows(
  master: CatalogueMaster,
  levels: ReadonlyMap<string, number>,
  sold: ReadonlyMap<string, number>,
  costMethod: 'avg' | 'last' = 'avg',
): ProductListRow[] {
  const bundles = buildBundleInfoMap(
    master.products,
    master.bundleItems,
    levels,
    costMethod,
  );
  return master.products.map((product) =>
    buildProductRow(product, master, levels, sold, bundles.get(product.id)),
  );
}

/** A product row's barcode list as a flat search haystack (used by the Sell filter). */
export function productHaystack(row: ProductListRow): string {
  return [
    row.product.name_en,
    row.product.name_ur,
    row.product.brand,
    row.product.sku,
    ...row.barcodes,
  ]
    .map((value) => String(value ?? '').toLowerCase())
    .join(' ');
}

type CatalogueIndex = {
  /** Rows in Sell order (`best`), so a stock patch keeps their positions. */
  rows: ProductListRow[];
  levels: ReadonlyMap<string, number>;
  index: Map<string, number>;
  productsById: Map<string, MasterRow>;
  /** One bundle's recipe rows, for recomputing only the affected bundles. */
  recipes: Map<string, MasterRow[]>;
  /** component product id → active bundle ids that use it. */
  componentBundles: Map<string, string[]>;
};

type CatalogueCache = CatalogueIndex & {
  master: CatalogueMaster;
  sold: ReadonlyMap<string, number>;
  levels: ReadonlyMap<string, number>;
  costMethod: 'avg' | 'last';
  revision: number;
};

/** Build the cached rows and the lookup structures the stock patch needs. */
export function buildCatalogueIndex(
  master: CatalogueMaster,
  levels: ReadonlyMap<string, number>,
  sold: ReadonlyMap<string, number>,
  costMethod: 'avg' | 'last',
): CatalogueIndex {
  const recipes = new Map<string, MasterRow[]>();
  const componentBundles = new Map<string, string[]>();
  for (const item of master.bundleItems) {
    const bundleId = String(item.bundle_id);
    const recipe = recipes.get(bundleId);
    if (recipe === undefined) recipes.set(bundleId, [item]);
    else recipe.push(item);
    const componentId = String(item.component_product_id);
    const usedBy = componentBundles.get(componentId) ?? [];
    if (!usedBy.includes(bundleId)) usedBy.push(bundleId);
    componentBundles.set(componentId, usedBy);
  }
  const rows = filterAndSortProducts(
    buildProductRows(master, levels, sold, costMethod),
    { sort: 'best' },
  );
  return {
    rows,
    levels,
    index: new Map(rows.map((row, index) => [row.product.id, index])),
    productsById: new Map(
      master.products.map((product) => [product.id, product]),
    ),
    recipes,
    componentBundles,
  };
}

/**
 * Patch only the rows whose stock changed. A component sale also recomputes the bundles
 * whose recipe uses it. Returns `null` when more than 500 rows changed (a bulk import),
 * where a full rebuild is cheaper than per-row work.
 */
export function patchCatalogueIndex(
  prev: CatalogueIndex,
  levels: ReadonlyMap<string, number>,
  costMethod: 'avg' | 'last',
): ProductListRow[] | null {
  if (prev.levels === levels) return prev.rows;
  const patch = LEVEL_PATCHES.get(levels as Map<string, number>);
  let changed: readonly string[] | undefined =
    patch !== undefined && patch.base === prev.levels ? patch.keys : undefined;
  if (changed === undefined) {
    const diff: string[] = [];
    const seen = new Set<string>();
    for (const [id, level] of levels) {
      seen.add(id);
      if (prev.levels.get(id) !== level) diff.push(id);
    }
    for (const id of prev.levels.keys()) {
      if (!seen.has(id)) diff.push(id);
    }
    changed = diff;
  }
  if (changed.length === 0) return prev.rows;
  if (changed.length > 500) return null;
  const rows = prev.rows.slice();
  const affectedBundles = new Set<string>();
  for (const id of changed) {
    const product = prev.productsById.get(id);
    const index = prev.index.get(id);
    // A bundle row's on-hand is its components' availability, not its own level.
    if (index !== undefined && product && product.kind !== 'bundle') {
      const old = rows[index];
      if (old) {
        const onHand = levels.get(id) ?? 0;
        rows[index] = {
          ...old,
          onHand,
          stockState: stockStateOf(product, onHand),
        };
      }
    }
    for (const bundleId of prev.componentBundles.get(id) ?? [])
      affectedBundles.add(bundleId);
  }
  for (const bundleId of affectedBundles) {
    const index = prev.index.get(bundleId);
    const product = prev.productsById.get(bundleId);
    const old = index === undefined ? undefined : rows[index];
    if (index === undefined || !product || !old) continue;
    const bundle = bundleInfoOf(
      bundleId,
      prev.recipes.get(bundleId) ?? [],
      prev.productsById,
      levels,
      costMethod,
    );
    const onHand = (bundle.availability ?? 0) * 1000;
    rows[index] = {
      ...old,
      bundle,
      onHand,
      stockState: stockStateOf(product, onHand, bundle),
    };
  }
  return rows;
}

/**
 * Sell/Products rows, already sorted in Sell order (`best`). A sale invalidates the
 * `stock_levels` live query; patching the few rows whose level changed keeps the
 * per-sale cost proportional to the sale instead of the catalogue. A component sale
 * also recomputes only the bundles whose recipe uses that component, so a shop with
 * bundles keeps the incremental path (D-231).
 */
export function useCatalogueRowsWithLevels(
  levels: ReadonlyMap<string, number> | undefined,
  sold: ReadonlyMap<string, number> | undefined,
  costMethod: 'avg' | 'last' = 'avg',
): ProductListRow[] | undefined {
  const master = useCatalogueMaster();
  const warm = getWarmCatalogue(getDb().tenantId);
  const cache = useRef<CatalogueCache | null>(
    warm === null
      ? null
      : {
          ...warm.index,
          master: warm.master,
          sold: warm.sold,
          levels: warm.levels,
          costMethod: warm.costMethod,
          revision: warm.revision,
        },
  );
  return useMemo(() => {
    // Wait for the 30-day sold map on a cold mount instead of building the whole
    // catalogue once with zero sold and again when the scan resolves (M3).
    if (master === undefined || levels === undefined || sold === undefined)
      return undefined;
    const prev = cache.current;
    if (
      prev !== null &&
      prev.master === master &&
      prev.sold === sold &&
      prev.costMethod === costMethod
    ) {
      const rows = patchCatalogueIndex(prev, levels, costMethod);
      if (rows !== null) {
        cache.current = { ...prev, levels, rows };
        return rows;
      }
    }
    const index = buildCatalogueIndex(master, levels, sold, costMethod);
    cache.current = {
      master,
      sold,
      costMethod,
      revision: catalogueRevision,
      ...index,
    };
    return index.rows;
  }, [master, levels, sold, costMethod]);
}

export function useCatalogueRows(
  sold: ReadonlyMap<string, number> | undefined,
  costMethod: 'avg' | 'last' = 'avg',
): ProductListRow[] | undefined {
  const levels = useStockLevels();
  return useCatalogueRowsWithLevels(levels, sold, costMethod);
}
