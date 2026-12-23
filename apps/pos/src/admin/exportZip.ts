import { APP_VERSION, DEFAULT_TIME_ZONE, isTimeZone } from '@bikri/core';
import {
  ExportStream,
  exportCsvHeader,
  exportCsvRows,
  JsonStream,
  observedCsvColumns,
  type ShopExportManifest,
} from '../lib/exportFormat.ts';
import { ZipStoreWriter } from '../lib/zipStore.ts';
import {
  AdminApiError,
  type ExportStart,
  exportPage,
  exportStart,
} from './api.ts';
import { EXPORT_PAGE, exportFilename } from './format.ts';

export type ExportProgress = { tbl: string; done: number; total: number };

export type BuiltExport = {
  filename: string;
  /** Blob parts are appended per table; no full-archive Uint8Array copy is made. */
  blob: Blob;
  tables: { tbl: string; rows: number }[];
};

class ExportStuck extends Error {
  constructor() {
    super('export page guard');
    this.name = 'ExportStuck';
  }
}

async function eachPage(
  tenantId: string,
  tbl: string,
  before: number,
  snapshotSeq: number,
  onPage: (rows: Record<string, unknown>[], done: number) => void,
): Promise<number> {
  let after = '';
  let done = 0;
  let complete = false;
  for (let guard = 0; guard < 100_000; guard += 1) {
    const page = await exportPage(
      tenantId,
      tbl,
      after,
      EXPORT_PAGE,
      before,
      snapshotSeq,
    );
    done += page.rows.length;
    onPage(page.rows, done);
    if (!page.has_more) {
      complete = true;
      break;
    }
    // A page that claims more rows but makes no progress must fail loudly instead of
    // producing a backup that silently stops mid-table.
    if (page.rows.length === 0 || page.next_after === after)
      throw new ExportStuck();
    after = page.next_after;
  }
  if (!complete) throw new ExportStuck();
  return done;
}

/** Pages the operator export and builds the browser zip (screens/19). */
export async function buildTenantExport(
  tenantId: string,
  onProgress: (progress: ExportProgress) => void,
): Promise<BuiltExport> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await buildTenantExportOnce(tenantId, onProgress);
    } catch (error) {
      if (error instanceof AdminApiError && error.code === 'EXPORT_CHANGED') {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new AdminApiError(
        'EXPORT_CHANGED',
        409,
        'The shop changed during export',
      );
}

async function buildTenantExportOnce(
  tenantId: string,
  onProgress: (progress: ExportProgress) => void,
): Promise<BuiltExport> {
  const start: ExportStart = await exportStart(tenantId);
  // The cutoff comes from the server. A wrong operator clock must not produce a
  // manifest whose table counts and pages disagree.
  const exportedAt = start.exported_at ?? Date.now();
  const encoder = new TextEncoder();
  const writer = new ZipStoreWriter(exportedAt);
  const tables: { tbl: string; rows: number }[] = [];
  // The shop row is exported first; use its time zone for every CSV timestamp so a
  // non-Karachi shop gets the same offsets as the owner export.
  let timeZone = DEFAULT_TIME_ZONE;
  for (const table of start.tables) {
    onProgress({ tbl: table.tbl, done: 0, total: table.rows });
    // Stream JSON and CSV into per-page Blobs, so a 200k-row table never exists as
    // one JS array plus one JSON string plus one CSV string. The first page supplies
    // the observed columns (including local-only fields).
    const json = new JsonStream();
    const csv = new ExportStream();
    let columns: string[] | null = null;
    let csvStarted = false;
    let count = 0;
    await eachPage(
      tenantId,
      table.tbl,
      exportedAt,
      start.snapshot_seq,
      (rows, done) => {
        json.push(rows);
        if (table.tbl === 'shop') {
          const stored = rows.find(
            (row) =>
              typeof row.timezone === 'string' && isTimeZone(row.timezone),
          );
          if (stored !== undefined) timeZone = String(stored.timezone);
        }
        if (rows.length > 0) {
          columns ??= observedCsvColumns(table.tbl, rows);
          if (!csvStarted) {
            csv.push(exportCsvHeader(columns));
            csvStarted = true;
          }
          csv.push(exportCsvRows(rows, columns, timeZone));
          count += rows.length;
        }
        onProgress({
          tbl: table.tbl,
          done,
          total: Math.max(table.rows, done),
        });
      },
    );
    if (csv.empty) csv.push('\uFEFF');
    json.addTo(writer, `json/${table.tbl}.json`);
    csv.addTo(writer, `csv/${table.tbl}.csv`);
    tables.push({ tbl: table.tbl, rows: count });
  }
  const manifest: ShopExportManifest = {
    format: 'bikri-export',
    version: 2,
    exported_at: exportedAt,
    app_version: APP_VERSION,
    tenant: {
      id: start.tenant.id,
      display_name: start.tenant.display_name,
    },
    snapshot_seq: start.snapshot_seq,
    tables: Object.fromEntries(tables.map((table) => [table.tbl, table.rows])),
  };
  // The manifest is appended last because its counts are only known after every page.
  writer.add(
    'manifest.json',
    encoder.encode(JSON.stringify(manifest, null, 2)),
  );
  return {
    filename: exportFilename(start.tenant.slug, exportedAt),
    blob: writer.finish(),
    tables,
  };
}
