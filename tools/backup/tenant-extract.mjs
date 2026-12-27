#!/usr/bin/env node
/**
 * Extract one tenant from a nightly backup database (docs/09 §3.4) into the
 * same `bikri-export` v2 zip as the console and the owner's server export.
 *
 *   node tools/backup/tenant-extract.mjs --db bikri-restore --tenant <id> --backup-date YYYY-MM-DD --out export.zip
 *
 * Use --local when the scratch DB is the local `wrangler dev` one.
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TIME_ZONE,
  isTimeZone,
} from '../../packages/core/src/dates.ts';
import {
  EXPORT_HIDDEN_COLUMNS,
  EXPORT_JSON_SERVER_COLUMNS,
  MONEY_FIELDS,
  TIME_FIELDS,
} from '../../packages/core/src/exportFields.ts';
import { APP_VERSION as CORE_APP_VERSION } from '../../packages/core/src/version.ts';
import { EXPORT_TABLES } from './tables.mjs';
import { createStreamingZip } from './zip.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PAGE = 2_000;
const SPOOL_CHUNK_BYTES = 256 * 1024;
export const APP_VERSION = process.env.APP_VERSION ?? CORE_APP_VERSION;

const JSON_KEEP_SETS = new Map(
  Object.entries(EXPORT_JSON_SERVER_COLUMNS).map(([table, cols]) => [
    table,
    new Set(cols),
  ]),
);
const HIDDEN_SETS = new Map(
  Object.entries(EXPORT_HIDDEN_COLUMNS).map(([table, cols]) => [
    table,
    new Set(cols),
  ]),
);
const OFFSET_FORMATTERS = new Map();
const DATE_FORMATTERS = new Map();

function offsetFormat(timeZone) {
  let formatter = OFFSET_FORMATTERS.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    });
    OFFSET_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

function dateFormat(timeZone) {
  let formatter = DATE_FORMATTERS.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    DATE_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

/** The backup's restore point: the nightly dump starts at 05:05 Asia/Karachi. */
export function backupExportedAt(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date))
    throw new Error('--backup-date must be YYYY-MM-DD');
  const at = Date.parse(`${date}T05:05:00+05:00`);
  const actual = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(at));
  if (!Number.isFinite(at) || actual !== date)
    throw new Error('--backup-date is not a real date');
  return at;
}

export function stripRow(table, row) {
  const copy = { ...row };
  delete copy.tenant_id;
  const keep = JSON_KEEP_SETS.get(table);
  for (const field of EXPORT_HIDDEN_COLUMNS[table] ?? []) {
    if (!keep?.has(field)) delete copy[field];
  }
  return copy;
}

function zoneOffset(at, timeZone) {
  const part = offsetFormat(timeZone)
    .formatToParts(new Date(at))
    .find((entry) => entry.type === 'timeZoneName')?.value;
  return /^GMT([+-]\d{2}:\d{2})$/u.exec(part ?? '')?.[1] ?? '+00:00';
}

function localIso(at, timeZone) {
  const parts = dateFormat(timeZone).formatToParts(new Date(at));
  let year = '00';
  let month = '00';
  let day = '00';
  let hour = '00';
  let minute = '00';
  let second = '00';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') hour = part.value;
    else if (part.type === 'minute') minute = part.value;
    else if (part.type === 'second') second = part.value;
  }
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${zoneOffset(at, timeZone)}`;
}

function csvValue(field, value, row, timeZone) {
  if (value === null || value === undefined) return '';
  if (TIME_FIELDS.has(field) && typeof value === 'number')
    return localIso(value, timeZone);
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

function csvCell(value) {
  let text = String(value ?? '');
  if (
    typeof value === 'string' &&
    /^[=+\-@\t\r]/u.test(text) &&
    !/^-?\d+(?:\.\d+)?$/u.test(text)
  )
    text = `'${text}`;
  return /[",\n\r]/u.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvFields(rows, table = '') {
  const hidden = HIDDEN_SETS.get(table);
  const fields = [];
  const fieldSet = new Set();
  for (const row of rows)
    for (const field of Object.keys(row))
      if (!hidden?.has(field) && !fieldSet.has(field)) {
        fieldSet.add(field);
        fields.push(field);
      }
  return fields;
}

export function tableCsv(rows, timeZone = DEFAULT_TIME_ZONE, table = '') {
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  if (rows.length === 0) return '\uFEFF';
  const fields = csvFields(rows, table);
  const lines = [fields.map(csvCell).join(',')];
  for (const row of rows)
    lines.push(
      fields
        .map((field) => csvCell(csvValue(field, row[field], row, zone)))
        .join(','),
    );
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--local') out.local = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--'))
        throw new Error(`missing value for --${key}`);
      out[key] = value;
      i += 1;
    } else throw new Error(`unknown argument ${arg}`);
  }
  return out;
}

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function wrangler(args) {
  const bin = join(ROOT, 'apps/api/node_modules/.bin/wrangler');
  const res = spawnSync(bin, args, {
    cwd: join(ROOT, 'apps/api'),
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0)
    throw new Error(
      `wrangler ${args.join(' ')} failed:\n${res.stderr || res.stdout}`,
    );
  return res.stdout;
}

function rows(stdout) {
  const text = String(stdout).trim();
  const start = text.indexOf('[');
  if (start < 0) throw new Error('wrangler did not return JSON');
  const parsed = JSON.parse(text.slice(start));
  const first = Array.isArray(parsed) ? parsed[0] : undefined;
  if (!first || !Array.isArray(first.results))
    throw new Error('wrangler JSON has no result rows');
  return first.results;
}

const d1DbCache = new Map();

async function resolveD1DatabaseId(dbName) {
  let id = d1DbCache.get(dbName);
  if (id !== undefined) return id;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!account || !token) return null;
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database?name=${encodeURIComponent(dbName)}`,
    {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    },
  );
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) {
    const message = body?.errors?.[0]?.message ?? res.statusText;
    throw new Error(`Cloudflare D1 API ${res.status}: ${message}`);
  }
  const match = (body.result ?? []).find((entry) => entry.name === dbName);
  id = match?.uuid ?? null;
  if (id) d1DbCache.set(dbName, id);
  return id;
}

async function query({ db, local, sql }) {
  if (
    !local &&
    process.env.CLOUDFLARE_ACCOUNT_ID &&
    process.env.CLOUDFLARE_API_TOKEN
  ) {
    const dbId = await resolveD1DatabaseId(db);
    if (dbId) {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${dbId}/query`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ sql }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success) {
        const message = body?.errors?.[0]?.message ?? res.statusText;
        throw new Error(`Cloudflare D1 query ${res.status}: ${message}`);
      }
      const first = Array.isArray(body.result) ? body.result[0] : undefined;
      if (first && Array.isArray(first.results)) return first.results;
    }
  }
  return rows(
    wrangler([
      'd1',
      'execute',
      db,
      local ? '--local' : '--remote',
      '--json',
      '--command',
      sql,
    ]),
  );
}

function writeAllSync(fd, bytes) {
  let at = 0;
  while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at);
}

async function* tablePages({ db, local, tenantId, table, runQuery }) {
  let after = '';
  for (let guard = 0; guard < 1_000_000; guard += 1) {
    const where = [`tenant_id = ${sqlString(tenantId)}`];
    if (after) where.push(`id > ${sqlString(after)}`);
    const rowsPage = (
      await runQuery({
        db,
        local,
        sql: `SELECT * FROM "${table}" WHERE ${where.join(' AND ')} ORDER BY id LIMIT ${PAGE}`,
      })
    ).map((row) => stripRow(table, row));
    yield rowsPage;
    if (rowsPage.length < PAGE) return;
    after = String(rowsPage.at(-1)?.id ?? '');
    if (!after) return;
  }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const runQuery = deps.query ?? query;
  const args = parseArgs(argv);
  const db = args.db ?? 'bikri-restore';
  const tenantId = args.tenant;
  const outPath = args.out;
  const backupDate = args['backup-date'];
  if (!tenantId || !outPath) throw new Error('--tenant and --out are required');
  if (!backupDate) throw new Error('--backup-date YYYY-MM-DD is required');
  const exportedAt = backupExportedAt(backupDate);
  const local = args.local === true;
  const [tenant] = await runQuery({
    db,
    local,
    sql: `SELECT id, slug, display_name FROM tenants WHERE id = ${sqlString(tenantId)}`,
  });
  if (!tenant) throw new Error(`tenant ${tenantId} not found in ${db}`);
  const [shop] = await runQuery({
    db,
    local,
    sql: `SELECT timezone FROM shop WHERE tenant_id = ${sqlString(tenantId)}`,
  });
  const storedTimeZone =
    typeof shop?.timezone === 'string' ? shop.timezone : '';
  const timeZone = isTimeZone(storedTimeZone)
    ? storedTimeZone
    : DEFAULT_TIME_ZONE;

  const encoder = new TextEncoder();
  const counts = {};
  const now = Date.now();
  const workDir = mkdtempSync(join(tmpdir(), 'bikri-tenant-extract-'));
  const spoolPath = join(workDir, 'table.csv');
  let zip = null;
  try {
    zip = createStreamingZip(outPath, now);
    for (const table of EXPORT_TABLES) {
      // One consistent source pass per table: stream JSON straight into its ZIP
      // entry and spool the CSV copy for a second entry once JSON is closed. ZIP
      // entries must be contiguous, so both cannot stay open at the same time.
      const json = zip.begin(`json/${table}.json`);
      const spool = openSync(spoolPath, 'w');
      let spoolClosed = false;
      let fields = null;
      let firstJson = true;
      let count = 0;
      try {
        writeAllSync(spool, encoder.encode('\uFEFF'));
        for await (const rowsPage of tablePages({
          db,
          local,
          tenantId,
          table,
          runQuery,
        })) {
          if (rowsPage.length === 0) continue;
          count += rowsPage.length;
          json.write(
            `${firstJson ? '[' : ','}${rowsPage.map((row) => JSON.stringify(row)).join(',')}`,
          );
          firstJson = false;
          if (fields === null) {
            fields = csvFields(rowsPage, table);
            writeAllSync(
              spool,
              encoder.encode(`${fields.map(csvCell).join(',')}\r\n`),
            );
          }
          writeAllSync(
            spool,
            encoder.encode(
              rowsPage
                .map((row) =>
                  fields
                    .map((field) =>
                      csvCell(csvValue(field, row[field], row, timeZone)),
                    )
                    .join(','),
                )
                .map((line) => `${line}\r\n`)
                .join(''),
            ),
          );
        }
        json.write(firstJson ? '[]' : ']');
        json.end();
        closeSync(spool);
        spoolClosed = true;
      } finally {
        if (!spoolClosed) closeSync(spool);
      }
      const csv = zip.begin(`csv/${table}.csv`);
      const readFd = openSync(spoolPath, 'r');
      try {
        const buffer = Buffer.allocUnsafe(SPOOL_CHUNK_BYTES);
        for (;;) {
          const read = readSync(readFd, buffer, 0, buffer.length, null);
          if (read === 0) break;
          csv.write(buffer.subarray(0, read));
        }
      } finally {
        closeSync(readFd);
      }
      csv.end();
      counts[table] = count;
    }
    const manifest = {
      format: 'bikri-export',
      version: 2,
      exported_at: exportedAt,
      app_version: APP_VERSION,
      tenant: {
        id: String(tenant.id),
        display_name: String(tenant.display_name),
      },
      tables: counts,
      source: 'server',
    };
    zip.add('manifest.json', encoder.encode(JSON.stringify(manifest, null, 2)));
    zip.finish();
    console.log(
      JSON.stringify({ out: outPath, tenant: tenant.id, tables: counts }),
    );
    return manifest;
  } catch (error) {
    zip?.abort();
    throw error;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
