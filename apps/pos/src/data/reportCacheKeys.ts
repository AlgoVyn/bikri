/** Lightweight key/invalidation helpers for the local daily report cache. */
import type { Table } from 'dexie';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
export const REPORT_CACHE_EPOCH_KEY = 'report_cache_epoch';
export const REPORT_DAY_PREFIX = 'report_day:';

export type ReportCacheSource = { table(name: string): Table };

/** Tables whose rows feed the report summary and therefore invalidate cached days. */
export const REPORT_SOURCE_TABLES = new Set([
  'sales',
  'sale_lines',
  'payments',
  'refunds',
  'refund_lines',
  'expenses',
  'sale_voids',
]);

export function reportDayKey(date: string): string {
  return `${REPORT_DAY_PREFIX}${date}`;
}

export function reportDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !DATE.test(value)) return undefined;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) &&
    new Date(parsed).toISOString().slice(0, 10) === value
    ? value
    : undefined;
}

/** The cache date affected by a row, if this table participates in the report summary. */
export function reportDateForRow(
  tbl: string,
  row: Record<string, unknown>,
): string | undefined {
  if (!REPORT_SOURCE_TABLES.has(tbl)) return undefined;
  return reportDate(row.business_date);
}

/** Deletes cached days and bumps the epoch so concurrent computations do not repopulate them. */
export async function invalidateReportDates(
  src: ReportCacheSource,
  dates: Iterable<unknown>,
): Promise<void> {
  const list = new Set<string>();
  for (const value of dates) {
    const date = reportDate(value);
    if (date !== undefined) list.add(date);
  }
  if (list.size === 0) return;
  const kv = src.table('kv') as Table<{ key: string; value: unknown }, string>;
  const epoch = Number((await kv.get(REPORT_CACHE_EPOCH_KEY))?.value ?? 0);
  await kv.bulkDelete([...list].map(reportDayKey));
  await kv.put({ key: REPORT_CACHE_EPOCH_KEY, value: epoch + 1 });
}

/** Drops every cached report day (restore, snapshot rebuild, full cache rebuild). */
export async function clearReportCache(src: ReportCacheSource): Promise<void> {
  const kv = src.table('kv') as Table<{ key: string; value: unknown }, string>;
  const keys = await kv
    .where('key')
    .startsWith(REPORT_DAY_PREFIX)
    .primaryKeys();
  if (keys.length > 0) await kv.bulkDelete(keys);
  const epoch = Number((await kv.get(REPORT_CACHE_EPOCH_KEY))?.value ?? 0);
  await kv.put({ key: REPORT_CACHE_EPOCH_KEY, value: epoch + 1 });
}
