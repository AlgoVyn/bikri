/** Pure export CSV/JSON/manifest helpers shared by admin export and shop export (`C1`). */
import {
  DEFAULT_TIME_ZONE,
  EXPORT_HIDDEN_COLUMNS,
  isTimeZone,
  MONEY_FIELDS,
  TIME_FIELDS,
} from '@bikri/core';
import { csvCell } from './csv.ts';
import { crc32Final, crc32Update, type ZipStoreWriter } from './zipStore.ts';

export type ShopExportManifest = {
  format: 'bikri-export';
  version: 2;
  exported_at: number;
  app_version: string;
  tenant: { id: string; display_name: string };
  tables: Record<string, number>;
  source?: 'device' | 'server';
  snapshot_seq?: number;
};

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 40) || 'shop'
  );
}

/**
 * `Intl.DateTimeFormat` construction is expensive; the export formats every timestamp
 * cell, so the two formatters are cached per shop time zone instead of per cell.
 */
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const offsetFormats = new Map<string, Intl.DateTimeFormat>();
const zoneOffsetCache = new Map<string, string>();
const KARACHI_OFFSET_MS = 5 * 3_600_000;
const KARACHI_FIXED_FROM = Date.UTC(2010, 0, 1);

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function pad4(value: number): string {
  return String(value).padStart(4, '0');
}

function dateFormat(timeZone: string): Intl.DateTimeFormat {
  let format = dateFormats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dateFormats.set(timeZone, format);
  }
  return format;
}

function offsetFormat(timeZone: string): Intl.DateTimeFormat {
  let format = offsetFormats.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    });
    offsetFormats.set(timeZone, format);
  }
  return format;
}

/** `+05:00`-style offset for the shop's zone at `at` (DST-safe, hour-bucket cached). */
function zoneOffset(at: number, timeZone: string): string {
  const bucket = `${timeZone}\0${Math.floor(at / 3_600_000)}`;
  const cached = zoneOffsetCache.get(bucket);
  if (cached !== undefined) return cached;
  const part = offsetFormat(timeZone)
    .formatToParts(new Date(at))
    .find((entry) => entry.type === 'timeZoneName')?.value;
  const match = /^GMT([+-]\d{2}:\d{2})$/u.exec(part ?? '');
  const resolved = match?.[1] ?? '+00:00';
  if (zoneOffsetCache.size >= 4096) zoneOffsetCache.clear();
  zoneOffsetCache.set(bucket, resolved);
  return resolved;
}

function localIso(at: number, timeZone: string): string {
  if (
    timeZone === 'Asia/Karachi' &&
    Number.isFinite(at) &&
    at >= KARACHI_FIXED_FROM
  ) {
    const d = new Date(at + KARACHI_OFFSET_MS);
    return `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}+05:00`;
  }
  const parts = dateFormat(timeZone).formatToParts(new Date(at));
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}${zoneOffset(at, timeZone)}`;
}

function csvValue(
  field: string,
  value: unknown,
  row: Record<string, unknown>,
  timeZone: string,
): string {
  if (value === null || value === undefined) return '';
  if (TIME_FIELDS.has(field) && typeof value === 'number')
    return localIso(value, timeZone);
  // Discount values are basis points when the same row says `pct`; showing paisa there
  // would silently divide a percentage by 100.
  if (
    typeof value === 'number' &&
    ((field === 'discount_value' && row.discount_type === 'pct') ||
      (field === 'bill_discount_value' && row.bill_discount_type === 'pct'))
  )
    return (value / 100).toFixed(2);
  if (MONEY_FIELDS.has(field) && typeof value === 'number')
    return (value / 100).toFixed(2);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Every key of the page, in first-seen order (used by the small `tableCsv` helper). */
export function fieldUnion(rows: readonly Record<string, unknown>[]): string[] {
  const fields: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const field of Object.keys(row)) {
      if (field === 'tenant_id' || seen.has(field)) continue;
      seen.add(field);
      fields.push(field);
    }
  }
  return fields;
}

/**
 * Observed CSV columns for one page: every key in first-seen order, minus `tenant_id`
 * and the server-only fields. The operator export starts from this shape because the
 * server SELECTs every table column; the owner export seeds the same list with
 * `TABLE_COLUMNS` first so a local row missing a column still gets a full header.
 */
export function observedCsvColumns(
  table: string,
  firstRows: readonly Record<string, unknown>[],
): string[] {
  const hidden = new Set(EXPORT_HIDDEN_COLUMNS[table] ?? []);
  return fieldUnion(firstRows).filter((field) => !hidden.has(field));
}

export function exportCsvHeader(columns: readonly string[]): string {
  return `\uFEFF${columns.map(csvCell).join(',')}\r\n`;
}

export function exportCsvRows(
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
  timeZone = DEFAULT_TIME_ZONE,
): string {
  if (rows.length === 0) return '';
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  return `${rows
    .map((row) =>
      columns
        .map((field) => csvCell(csvValue(field, row[field], row, zone)))
        .join(','),
    )
    .join('\r\n')}\r\n`;
}

export function tableCsv(
  rows: readonly Record<string, unknown>[],
  timeZone = DEFAULT_TIME_ZONE,
): string {
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  if (rows.length === 0) return '\uFEFF';
  const fields = fieldUnion(rows);
  return `${exportCsvHeader(fields)}${exportCsvRows(rows, fields, zone)}`;
}

/** Text accumulated as per-page Blobs and entered into the zip once. */
export class ExportStream {
  private readonly encoder = new TextEncoder();
  private readonly parts: Blob[] = [];
  private crc = 0xffffffff;
  private bytes = 0;

  get empty(): boolean {
    return this.bytes === 0;
  }

  push(text: string): void {
    if (text === '') return;
    const data = this.encoder.encode(text);
    this.crc = crc32Update(this.crc, data);
    this.bytes += data.length;
    this.parts.push(new Blob([data]));
  }

  addTo(writer: ZipStoreWriter, name: string): void {
    writer.addBlob(
      name,
      new Blob(this.parts),
      crc32Final(this.crc),
      this.bytes,
    );
  }
}

/** JSON array streamed as `[` + page items separated by commas + `]`. */
export class JsonStream {
  private readonly stream = new ExportStream();
  private started = false;

  push(rows: readonly Record<string, unknown>[]): void {
    if (rows.length === 0) return;
    const items = JSON.stringify(rows).slice(1, -1);
    this.stream.push(`${this.started ? ',' : '['}${items}`);
    this.started = true;
  }

  addTo(writer: ZipStoreWriter, name: string): void {
    if (!this.started) this.stream.push('[]');
    else this.stream.push(']');
    this.stream.addTo(writer, name);
  }
}

function exportStamp(now: number, timeZone: string): string {
  return dateFormat(timeZone)
    .format(now)
    .replaceAll(/[^0-9]/gu, '')
    .slice(0, 12);
}

export function shopExportFilename(
  displayName: string,
  now: number,
  timeZone = DEFAULT_TIME_ZONE,
): string {
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  return `bikri-export-${slugify(displayName)}-${exportStamp(now, zone)}.zip`;
}
