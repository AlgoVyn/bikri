import {
  APP_VERSION,
  DEFAULT_TIME_ZONE,
  EXPORT_HIDDEN_COLUMNS,
  EXPORT_JSON_SERVER_COLUMNS,
  isTimeZone,
  LOCAL_ONLY_COLUMNS,
  SYNC_EXPORT_ORDER,
} from '@bikri/core';
import { type BikriDb, LOCAL_ONLY_TABLES } from '@bikri/db';
import { TABLE_COLUMNS } from '@bikri/db/tables';
import type { Table } from 'dexie';
import {
  ExportStream,
  exportCsvHeader,
  exportCsvRows,
  JsonStream,
  observedCsvColumns,
  type ShopExportManifest,
  shopExportFilename,
  tableCsv,
} from '../lib/exportFormat.ts';
import { ZipStoreWriter } from '../lib/zipStore.ts';
import { readDataRevision } from './exportRevision.ts';
import { tenantInfo } from './localTenant.ts';

export {
  ExportStream,
  exportCsvHeader,
  exportCsvRows,
  JsonStream,
  observedCsvColumns,
  type ShopExportManifest,
  shopExportFilename,
  tableCsv,
};

const localOnly = new Set<string>(LOCAL_ONLY_TABLES);
/** Rows per primary-key page. Yielding every 1,000 rows keeps large exports responsive. */
const EXPORT_PAGE = 1_000;

/** Export in dependency order so a restore can import table by table without FK failures. */
export const SHOP_EXPORT_TABLES = SYNC_EXPORT_ORDER.filter(
  (table) => !localOnly.has(table),
);

/** Composite foreign keys checked against the candidate rows before returning a backup. */
const EXPORT_REFERENCES: Readonly<
  Record<string, readonly (readonly [string, string])[]>
> = {
  products: [['category_id', 'categories']],
  bundle_items: [
    ['bundle_id', 'products'],
    ['component_product_id', 'products'],
  ],
  product_barcodes: [['product_id', 'products']],
  promises: [['customer_id', 'customers']],
  sales: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
    ['customer_id', 'customers'],
    ['replaces_sale_id', 'sales'],
  ],
  quotations: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
    ['customer_id', 'customers'],
    ['converted_sale_id', 'sales'],
  ],
  quotation_lines: [
    ['quote_id', 'quotations'],
    ['product_id', 'products'],
  ],
  sale_lines: [
    ['sale_id', 'sales'],
    ['product_id', 'products'],
  ],
  refunds: [
    ['sale_id', 'sales'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  refund_lines: [
    ['refund_id', 'refunds'],
    ['sale_line_id', 'sale_lines'],
  ],
  sale_voids: [
    ['sale_id', 'sales'],
    ['replacement_sale_id', 'sales'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  purchases: [
    ['supplier_id', 'suppliers'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  purchase_lines: [
    ['purchase_id', 'purchases'],
    ['product_id', 'products'],
  ],
  supplier_returns: [
    ['purchase_id', 'purchases'],
    ['supplier_id', 'suppliers'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  supplier_return_lines: [
    ['return_id', 'supplier_returns'],
    ['product_id', 'products'],
    ['purchase_line_id', 'purchase_lines'],
  ],
  payments: [
    ['sale_id', 'sales'],
    ['refund_id', 'refunds'],
    ['purchase_id', 'purchases'],
    ['supplier_return_id', 'supplier_returns'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  ledger_entries: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  stock_movements: [
    ['product_id', 'products'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  expenses: [
    ['category_id', 'expense_categories'],
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
    ['reverses_id', 'expenses'],
  ],
  cash_moves: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
  day_closes: [
    ['branch_id', 'branches'],
    ['staff_id', 'staff'],
  ],
};

const REFERENCED_TABLES = new Set<string>();
for (const refs of Object.values(EXPORT_REFERENCES)) {
  for (const [, parent] of refs) REFERENCED_TABLES.add(parent);
}

/** Document headers whose children make one complete record in the archive. */
const REQUIRED_CHILDREN = new Set([
  'sales',
  'refunds',
  'purchases',
  'supplier_returns',
  'quotations',
]);
const CHILD_LINKS: Readonly<
  Record<string, readonly (readonly [string, string])[]>
> = {
  sale_lines: [['sales', 'sale_id']],
  refund_lines: [['refunds', 'refund_id']],
  purchase_lines: [['purchases', 'purchase_id']],
  supplier_return_lines: [['supplier_returns', 'return_id']],
  quotation_lines: [['quotations', 'quote_id']],
};

export type ShopExportProgress = {
  table: string;
  index: number;
  total: number;
  rows: number;
};

export type ShopExport = {
  /** Blob parts are appended per table; no full-archive Uint8Array copy is made. */
  blob: Blob;
  filename: string;
  manifest: ShopExportManifest;
};

/**
 * CSV columns for a table: the D1 columns minus tenant/hidden ones, then any local-only
 * column the first page carries (Dexie V10's `refund_lines.business_date`). Fixing the
 * header up front lets a large table stream page by page.
 */
export function exportCsvColumns(
  table: string,
  firstRows: readonly Record<string, unknown>[],
): string[] {
  const hidden = new Set(EXPORT_HIDDEN_COLUMNS[table] ?? []);
  const known = new Set<string>();
  const fields: string[] = [];
  const columns = (
    TABLE_COLUMNS as Record<string, readonly string[] | undefined>
  )[table];
  for (const column of columns ?? []) {
    if (column === 'tenant_id' || hidden.has(column) || known.has(column))
      continue;
    known.add(column);
    fields.push(column);
  }
  for (const field of observedCsvColumns(table, firstRows)) {
    if (known.has(field)) continue;
    known.add(field);
    fields.push(field);
  }
  return fields;
}

function rowSignature(row: Record<string, unknown>): string {
  return JSON.stringify(
    Object.keys(row)
      .sort()
      .map((key) => [key, row[key]]),
  );
}

/** All of this shop's synced tables as a `bikri-export` v2 zip (09 §3.3). */
async function buildShopExportOnce(
  db: BikriDb,
  now: number,
  options: {
    onProgress?: (progress: ShopExportProgress) => void;
    masterDigests?: Map<string, string>;
  },
): Promise<{ exported: ShopExport; complete: boolean; maxCreatedAt: number }> {
  let maxCreatedAt = 0;
  let complete = true;
  const idsByTable = new Map<string, Set<string>>();
  const pendingChildren = new Map<string, Set<string>>();
  const deferredRefs: { table: string; value: string }[] = [];
  const tenant = await tenantInfo(db);
  const shop = await db.shop.get('shop');
  const storedTimeZone = String(shop?.timezone ?? '');
  const timeZone = isTimeZone(storedTimeZone)
    ? storedTimeZone
    : DEFAULT_TIME_ZONE;
  const displayName =
    tenant?.display_name || String(shop?.name ?? '') || 'Shop';
  const manifest: ShopExportManifest = {
    format: 'bikri-export',
    version: 2,
    exported_at: now,
    app_version: APP_VERSION,
    tenant: {
      id: tenant?.id ?? db.tenantId,
      display_name: displayName,
    },
    tables: {},
  };
  const writer = new ZipStoreWriter(now);
  for (const [index, name] of SHOP_EXPORT_TABLES.entries()) {
    const table = db.table(name) as Table<Record<string, unknown>, string>;
    const hidden = new Set([
      ...(EXPORT_HIDDEN_COLUMNS[name] ?? []),
      // Till-only columns (e.g. `refund_lines.business_date`) have no D1 column and
      // would make the operator restore reject every row of that table.
      ...(LOCAL_ONLY_COLUMNS[name] ?? []),
    ]);
    const keepJson = new Set(EXPORT_JSON_SERVER_COLUMNS[name] ?? []);
    const hiddenJson = new Set(
      [...hidden].filter((field) => !keepJson.has(field)),
    );
    const json = new JsonStream();
    const csv = new ExportStream();
    let columns: string[] | null = null;
    let rows = 0;
    let after = '';
    for (;;) {
      // Primary-key pages keep peak memory to one page even for 400k sale lines.
      const page = await table
        .where(':id')
        .above(after)
        .limit(EXPORT_PAGE)
        .toArray();
      if (page.length === 0) break;
      after = String(page.at(-1)?.id ?? '');
      // Point-in-time: a row created after the export started is left out of both the
      // table and its children, so a restore never gets an orphan line.
      const clean: Record<string, unknown>[] = [];
      for (const row of page) {
        if (typeof row.created_at === 'number' && row.created_at > now) {
          if (row.created_at > maxCreatedAt) maxCreatedAt = row.created_at;
          continue;
        }
        if (typeof row.created_at === 'number' && row.created_at > maxCreatedAt)
          maxCreatedAt = row.created_at;
        if (options.masterDigests && MASTER_SCAN_NAMES.has(name)) {
          options.masterDigests.set(
            `${name}\u0000${String(row.id)}`,
            rowSignature(row),
          );
        }
        const copy = { ...row };
        delete copy.tenant_id;
        for (const field of hiddenJson) delete copy[field];
        // A quote converted after the export started points at a sale that the
        // point-in-time filter leaves out. Mask the conversion so restore does not
        // fail the composite FK.
        if (name === 'quotations') {
          const convertedAt = Number(copy.converted_at ?? 0);
          if (convertedAt > now) {
            copy.status = 'open';
            copy.converted_sale_id = null;
            copy.converted_at = null;
          }
        }
        clean.push(copy);
      }
      const tableIds = REFERENCED_TABLES.has(name)
        ? (() => {
            let ids = idsByTable.get(name);
            if (ids === undefined) {
              ids = new Set<string>();
              idsByTable.set(name, ids);
            }
            return ids;
          })()
        : null;
      const pending = REQUIRED_CHILDREN.has(name)
        ? (() => {
            let ids = pendingChildren.get(name);
            if (ids === undefined) {
              ids = new Set<string>();
              pendingChildren.set(name, ids);
            }
            return ids;
          })()
        : null;
      const refs = EXPORT_REFERENCES[name] ?? [];
      const childLinks = CHILD_LINKS[name] ?? [];
      for (const row of clean) {
        const id = String(row.id ?? '');
        if (id !== '') {
          tableIds?.add(id);
          pending?.add(id);
        }
        for (const [parentTable, fk] of childLinks) {
          const parentId = row[fk];
          if (parentId !== null && parentId !== undefined)
            pendingChildren.get(parentTable)?.delete(String(parentId));
        }
        for (const [column, parentTable] of refs) {
          const value = row[column];
          if (value === null || value === undefined) continue;
          const text = String(value);
          if (parentTable === name) {
            deferredRefs.push({ table: name, value: text });
            continue;
          }
          if (!idsByTable.get(parentTable)?.has(text)) complete = false;
        }
      }
      if (clean.length > 0) {
        rows += clean.length;
        json.push(clean);
        columns ??= exportCsvColumns(name, clean);
        if (csv.empty) csv.push(exportCsvHeader(columns));
        csv.push(exportCsvRows(clean, columns, timeZone));
      }
      if (page.length < EXPORT_PAGE || after === '') break;
      // Yield between pages, not only every fourth table: a 200k-row table blocked
      // the UI for the whole table (M16).
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    json.addTo(writer, `json/${name}.json`);
    if (csv.empty) csv.push('\uFEFF');
    csv.addTo(writer, `csv/${name}.csv`);
    manifest.tables[name] = rows;
    options.onProgress?.({
      table: name,
      index,
      total: SHOP_EXPORT_TABLES.length,
      rows,
    });
    // Let the event loop breathe between tables; Blob parts hold the bytes.
    if (index % 4 === 3) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  writer.add(
    'manifest.json',
    new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
  );
  for (const ref of deferredRefs) {
    if (!idsByTable.get(ref.table)?.has(ref.value)) complete = false;
  }
  for (const ids of pendingChildren.values()) {
    if (ids.size > 0) complete = false;
  }
  return {
    exported: {
      blob: writer.finish(),
      filename: shopExportFilename(displayName, now, timeZone),
      manifest,
    },
    complete,
    maxCreatedAt,
  };
}

/** Master tables whose older rows can be edited to reference newer rows mid-export. */
const EDITABLE_MASTER_TABLES = [
  'shop',
  'branches',
  'staff',
  'categories',
  'products',
  'bundle_items',
  'product_barcodes',
  'customers',
  'suppliers',
  'expense_categories',
  'promises',
  'quotations',
  'quotation_lines',
] as const;
const MASTER_SCAN_NAMES = new Set<string>(EDITABLE_MASTER_TABLES);

/**
 * Compares every master row still present with the snapshot signature exported for it.
 * Any pre-existing row edited/reclassified while the export ran (even without a newer
 * timestamp), or any newer referenced row, returns a cutoff that includes both on retry.
 */
async function concurrentMasterEdit(
  db: BikriDb,
  cutoff: number,
  exportedDigests: ReadonlyMap<string, string>,
): Promise<number | null> {
  let edited = false;
  let newest = cutoff;
  for (const name of EDITABLE_MASTER_TABLES) {
    if (!(SHOP_EXPORT_TABLES as readonly string[]).includes(name)) continue;
    const table = db.table(name) as Table<Record<string, unknown>, string>;
    let after = '';
    for (;;) {
      const page = await table
        .where(':id')
        .above(after)
        .limit(EXPORT_PAGE)
        .toArray();
      if (page.length === 0) break;
      after = String(page.at(-1)?.id ?? '');
      for (const row of page) {
        const created = Number(row.created_at ?? 0);
        const updated = Number(row.updated_at ?? 0);
        const deleted = Number(row.deleted_at ?? 0);
        if (created > 0 && created > cutoff) newest = Math.max(newest, created);
        if (updated > cutoff) newest = Math.max(newest, updated);
        if (deleted > cutoff) newest = Math.max(newest, deleted);
        if (created <= cutoff && (updated > cutoff || deleted > cutoff))
          edited = true;
        if (created <= cutoff) {
          const key = `${name}\u0000${String(row.id)}`;
          const expected = exportedDigests.get(key);
          if (expected === undefined || expected !== rowSignature(row))
            edited = true;
        }
      }
      if (page.length < EXPORT_PAGE || after === '') break;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  return edited ? newest : null;
}

/** All of this shop's synced tables as a `bikri-export` v2 zip (09 §3.3). */
export async function buildShopExport(
  db: BikriDb,
  options: {
    now?: number;
    onProgress?: (progress: ShopExportProgress) => void;
  } = {},
): Promise<ShopExport> {
  let cutoff = options.now ?? Date.now();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const masterDigests = new Map<string, string>();
    const revisionBefore = await readDataRevision(db);
    const built = await buildShopExportOnce(db, cutoff, {
      ...options,
      masterDigests,
    });
    const revisionAfter = await readDataRevision(db);
    const changedAt = await concurrentMasterEdit(db, cutoff, masterDigests);
    const revisionChanged = revisionBefore !== revisionAfter;
    if (!revisionChanged && changedAt === null && built.complete)
      return built.exported;
    if (
      !built.complete &&
      !revisionChanged &&
      changedAt === null &&
      built.maxCreatedAt <= cutoff
    ) {
      // The candidate is inconsistent even with every local row available: do not
      // offer an archive that would purge a shop and then fail to restore.
      throw new Error('shop export is inconsistent');
    }
    // A write from any path (sale/refund/discard/pull/recovery) landed while the
    // tables were being read. Retry from the same point-in-time cutoff so a late
    // document is either included whole or omitted whole (review F4). Clock-skewed
    // rows (created_at > cutoff) that broke a reference/document advance the cutoff
    // to the newest row seen, so the next candidate includes the missing parent or
    // child instead of slicing a document.
    let next = cutoff;
    if (changedAt !== null) next = Math.max(next + 1, changedAt);
    if (!built.complete && built.maxCreatedAt > cutoff)
      next = Math.max(next, built.maxCreatedAt);
    cutoff = next;
  }
  throw new Error('shop changed during export');
}
