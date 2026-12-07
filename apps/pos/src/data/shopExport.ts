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

/** All of this shop's synced tables as a `bikri-export` v2 zip (09 §3.3). */
export async function buildShopExport(
  db: BikriDb,
  options: {
    now?: number;
    onProgress?: (progress: ShopExportProgress) => void;
  } = {},
): Promise<ShopExport> {
  const now = options.now ?? Date.now();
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
        if (typeof row.created_at === 'number' && row.created_at > now)
          continue;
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
  return {
    blob: writer.finish(),
    filename: shopExportFilename(displayName, now, timeZone),
    manifest,
  };
}
