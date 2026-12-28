#!/usr/bin/env node
/**
 * Nightly D1 backup: export the whole database, verify that the dump looks
 * complete, count rows per tenant and write the manifest of docs/09 §2.
 *
 * Usage:
 *   node tools/backup/export.mjs --out-dir .backups [--date YYYY-MM-DD] [--local]
 *   node tools/backup/export.mjs --self-check
 *   node tools/backup/export.mjs --strict   # fail if the dump is missing a repo table
 * Requires `pnpm`, the wrangler config in apps/api and (remote) a Cloudflare token.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { BACKUP_TABLES, EXPORT_TABLES, PLATFORM_TABLES } from './tables.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const REPO_SCHEMA_VERSION = Number(
  /"SCHEMA_VERSION"\s*:\s*"(\d+)"/u.exec(
    readFileSync(join(ROOT, 'apps/api/wrangler.jsonc'), 'utf8'),
  )?.[1] ?? 0,
);
const MIGRATIONS_DIR = join(ROOT, 'packages/db/migrations');
/** Table name → the migration file that first creates it (read lazily on first use). */
let tableMigrationMap = null;
function tableMigration(table) {
  if (tableMigrationMap === null) {
    tableMigrationMap = new Map();
    for (const file of readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
      .sort()) {
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
      for (const match of sql.matchAll(
        /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([a-z_][a-z0-9_]*)["`\]]?/giu,
      )) {
        const name = match[1];
        if (name !== undefined && !tableMigrationMap.has(name)) {
          tableMigrationMap.set(name, file);
        }
      }
    }
  }
  return tableMigrationMap.get(table);
}

/** `YYYY-MM-DD` in the shop time zone. */
export function backupDate(now = Date.now(), timeZone = 'Asia/Karachi') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(now));
  const get = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Wrangler prints `[{ results, success, meta }]`; tolerate a warning before it. */
export function parseWranglerJson(stdout) {
  const text = String(stdout).trim();
  const start = text.indexOf('[');
  if (start < 0) throw new Error('wrangler did not return JSON');
  const parsed = JSON.parse(text.slice(start));
  const first = Array.isArray(parsed) ? parsed[0] : undefined;
  if (!first || !Array.isArray(first.results))
    throw new Error('wrangler JSON has no result rows');
  return first.results;
}

/**
 * `meta.schema_version` from a D1 dump, or null when the row is absent. D1 writes the
 * table as INSERTs (the migrations use UPDATEs while creating it).
 */
export function parseDumpSchemaVersion(sql) {
  const text = stripLeadingComments(sql);
  const inserted =
    /INSERT\s+INTO\s+["`[]?meta["`\]]?[^;]*['"]schema_version['"]\s*,\s*['"]?(\d+)['"]?/iu.exec(
      text,
    );
  if (inserted?.[1]) return Number(inserted[1]);
  const updated =
    /UPDATE\s+["`[]?meta["`\]]?\s+SET\s+["`[]?value["`\]]?\s*=\s*['"]?(\d+)['"]?[^;]*schema_version/iu.exec(
      text,
    );
  return updated?.[1] ? Number(updated[1]) : null;
}

/** Migration names recorded by Wrangler's `d1_migrations` table in the dump. */
export function parseAppliedMigrations(sql) {
  const names = new Set();
  for (const match of sql.matchAll(
    /INSERT\s+INTO\s+["`[]?d1_migrations["`\]]?[^;]*?VALUES\s*\(([^;]*?)\);/giu,
  )) {
    const name = /'(\d{4}_[^']+\.sql)'/u.exec(match[1] ?? '')?.[1];
    if (name) names.add(name);
  }
  return names;
}

function createdTables(sql) {
  return new Set(
    [
      ...sql.matchAll(
        /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`[]?([a-z_][a-z0-9_]*)["`\]]?/giu,
      ),
    ].map((match) => String(match[1]).toLowerCase()),
  );
}

/** Shape check shared by the in-memory parser (tests) and the streaming scanner. */
export function assertDumpShape(
  { size, created, applied, dumpSchema, hasTenants },
  { strict = false } = {},
) {
  if (size < 1024) throw new Error('D1 export is smaller than 1 KB');
  const required = ['meta', 'tenants', ...BACKUP_TABLES, ...PLATFORM_TABLES];
  const missing = required.filter((table) => !created.has(table.toLowerCase()));
  if (missing.length > 0) {
    // Without a trusted migration history, a lower schema version cannot tell a new
    // table from a truncated dump. Fail rather than accepting an incomplete backup.
    const newer = applied.has('0001_init.sql')
      ? missing.every((table) => {
          const migration = tableMigration(table);
          return migration !== undefined && !applied.has(migration);
        })
      : false;
    const label = `D1 export is missing table(s): ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? '…' : ''}`;
    if (strict || !newer) throw new Error(label);
    console.warn(
      `${label} (not in the applied migrations or schema ${dumpSchema}); continuing because production is behind the repo`,
    );
  }
  // A schema-only dump is not a backup. Every real shop database has at least one tenant.
  if (!hasTenants) throw new Error('D1 export does not contain tenant data');
}

/**
 * The dump must contain the schema, not just a header (09 §2 step 3). A dump taken
 * while production is behind the repo is still a valid backup; warn and continue
 * unless `strict` is requested (CI). The `d1_migrations` rows identify exactly which
 * tables are new; `meta.schema_version` is only diagnostic in the warning. Without a
 * trusted migration history, a missing table is always an error so a truncated dump
 * cannot pass.
 */
function hasTenantInsert(sql) {
  for (const statement of sqlStatements(sql)) {
    const text = stripLeadingComments(statement).trim();
    const match =
      /^INSERT\s+INTO\s+["`[]?tenants["`\]]?\s*\(([^)]*)\)\s*VALUES/iu.exec(
        text,
      );
    if (!match) continue;
    const columns = (match[1] ?? '').split(',').map((column) =>
      column
        .trim()
        .replace(/^["`[]/u, '')
        .replace(/["`\]]$/u, '')
        .toLowerCase(),
    );
    if (columns.includes('id')) return true;
  }
  return false;
}

export function assertSqlDump(sql, { strict = false } = {}) {
  assertDumpShape(
    {
      size: Buffer.byteLength(sql, 'utf8'),
      created: createdTables(sql),
      applied: parseAppliedMigrations(sql),
      dumpSchema: parseDumpSchemaVersion(sql),
      hasTenants: hasTenantInsert(sql),
    },
    { strict },
  );
}

/**
 * Split a SQL dump into statements without being confused by semicolons inside quoted
 * values. D1 writes one INSERT per row, but values can contain commas, parentheses and
 * newlines, so the count parser cannot work line by line.
 * @param {string} sql
 * @returns {Generator<string>}
 */
function* sqlStatements(sql) {
  let start = 0;
  let quote = '';
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (quote !== '') {
      if (ch === quote) {
        if (sql[i + 1] === quote) i += 1;
        else quote = '';
      }
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const newline = sql.indexOf('\n', i + 2);
      i = newline === -1 ? sql.length : newline;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === ';') {
      yield sql.slice(start, i + 1);
      start = i + 1;
    }
  }
  if (sql.slice(start).trim() !== '') yield sql.slice(start);
}

/** Removes leading SQL line/block comments before an INSERT keyword check. */
function stripLeadingComments(text) {
  let out = text.trimStart();
  for (;;) {
    if (out.startsWith('--')) {
      const newline = out.indexOf('\n');
      if (newline < 0) return '';
      out = out.slice(newline + 1).trimStart();
      continue;
    }
    if (out.startsWith('/*')) {
      const end = out.indexOf('*/');
      if (end < 0) return '';
      out = out.slice(end + 2).trimStart();
      continue;
    }
    return out;
  }
}

/**
 * Split the body of one VALUES tuple on top-level commas, respecting quotes and nested
 * parentheses.
 * @param {string} text
 * @returns {string[]}
 */
function splitSqlValues(text) {
  /** @type {string[]} */
  const out = [];
  let start = 0;
  let quote = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== '') {
      if (ch === quote) {
        if (text[i + 1] === quote) i += 1;
        else quote = '';
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}

/**
 * Parse the `(…), (…)` part of an INSERT into one value list per row.
 * @param {string} text
 * @returns {string[][]}
 */
function parseSqlTuples(text) {
  /** @type {string[][]} */
  const rows = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[\s,]/u.test(text[i])) i += 1;
    if (i >= text.length) break;
    if (text[i] !== '(') throw new Error('expected a VALUES tuple');
    let depth = 1;
    let quote = '';
    let j = i + 1;
    for (; j < text.length; j += 1) {
      const ch = text[j];
      if (quote !== '') {
        if (ch === quote) {
          if (text[j + 1] === quote) j += 1;
          else quote = '';
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      else if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) throw new Error('unterminated VALUES tuple');
    rows.push(splitSqlValues(text.slice(i + 1, j)));
    i = j + 1;
  }
  return rows;
}

/** @param {string} value */
function unquoteSql(value) {
  const text = value.trim();
  if (text.startsWith("'") && text.endsWith("'"))
    return text.slice(1, -1).replaceAll("''", "'");
  if (text.startsWith('"') && text.endsWith('"'))
    return text.slice(1, -1).replaceAll('""', '"');
  return text;
}

const BACKUP_TABLES_SET = new Set(BACKUP_TABLES);

function parseInsertStatement(
  text,
  {
    wanted = BACKUP_TABLES_SET,
    headerCache = null,
    counts,
    tenants,
    tableHint,
  },
) {
  let table = tableHint;
  if (!table) {
    const head = /^INSERT\s+INTO\s+["`[]?([A-Za-z0-9_]+)["`\]]?/iu.exec(text);
    table = head?.[1]?.toLowerCase();
  }
  if (!table) return;
  if (table === 'tenants' && tenants) {
    const parsedTenants =
      /^INSERT\s+INTO\s+["`[]?tenants["`\]]?\s*\(([^)]*)\)\s*VALUES\s*([\s\S]*)$/iu.exec(
        text,
      );
    if (!parsedTenants)
      throw new Error('backup dump: unparseable tenants INSERT');
    const columns = parsedTenants[1].split(',').map((column) =>
      column
        .trim()
        .replace(/^["`[]/u, '')
        .replace(/["`\]]$/u, '')
        .toLowerCase(),
    );
    const idIndex = columns.indexOf('id');
    const slugIndex = columns.indexOf('slug');
    const statusIndex = columns.indexOf('status');
    if (idIndex < 0)
      throw new Error('backup dump: tenants INSERT has no id column');
    const rows = parseSqlTuples(parsedTenants[2].replace(/;\s*$/u, ''));
    for (const values of rows) {
      if (values.length !== columns.length)
        throw new Error(
          `backup dump: tenants row has ${values.length} values for ${columns.length} columns`,
        );
      const id = unquoteSql(values[idIndex] ?? '');
      if (!id) throw new Error('backup dump: tenants row has no id');
      tenants.push({
        id,
        slug: slugIndex < 0 ? '' : unquoteSql(values[slugIndex] ?? ''),
        status: statusIndex < 0 ? '' : unquoteSql(values[statusIndex] ?? ''),
      });
    }
    return;
  }
  if (!wanted.has(table) || !counts) return;
  const parsed =
    /^INSERT\s+INTO\s+["`[]?[A-Za-z0-9_]+["`\]]?\s*\(([^)]*)\)\s*VALUES\s*([\s\S]*)$/iu.exec(
      text,
    );
  if (!parsed) throw new Error(`backup dump: cannot parse INSERT for ${table}`);
  const headerKey = `${table}\u0000${parsed[1]}`;
  let cached = headerCache?.get(headerKey);
  if (cached === undefined) {
    const columns = parsed[1].split(',').map((column) =>
      column
        .trim()
        .replace(/^["`[]/u, '')
        .replace(/["`\]]$/u, '')
        .toLowerCase(),
    );
    const tenantIndex = columns.indexOf('tenant_id');
    if (tenantIndex < 0)
      throw new Error(`backup dump: ${table} INSERT has no tenant_id column`);
    cached = { colCount: columns.length, tenantIndex };
    headerCache?.set(headerKey, cached);
  }
  const rows = parseSqlTuples(parsed[2].replace(/;\s*$/u, ''));
  for (const values of rows) {
    if (values.length !== cached.colCount)
      throw new Error(
        `backup dump: ${table} row has ${values.length} values for ${cached.colCount} columns`,
      );
    const tenantId = unquoteSql(values[cached.tenantIndex] ?? '');
    if (!tenantId || tenantId === 'NULL')
      throw new Error(`backup dump: ${table} row has no tenant_id`);
    const key = `${table}\u0000${tenantId}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
}

/**
 * Counts tenant rows directly from the export dump. This replaces the second full-table
 * `COUNT(*)` pass over D1; the manifest still has exact per-tenant counts for a restore
 * drill. A backup INSERT for a known tenant table that cannot be parsed is an error, not a
 * silent zero.
 * @param {string} sql
 * @returns {{ tbl: string, tenant_id: string, n: number }[]}
 */
export function countDumpRows(sql) {
  const headerCache = new Map();
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const statement of sqlStatements(sql)) {
    const text = stripLeadingComments(statement);
    if (!/^INSERT\s+INTO/iu.test(text)) continue;
    parseInsertStatement(text, { headerCache, counts });
  }
  return [...counts].map(([key, n]) => {
    const [tbl, tenant_id] = key.split('\u0000');
    return { tbl, tenant_id, n };
  });
}

/**
 * Reads the tenant list from the same dump that is hashed and uploaded. A second
 * `SELECT` against live D1 after the export could return a tenant created or edited
 * between the dump and the query, making the manifest describe a different database.
 * @param {string} sql
 * @returns {{ id: string, slug: string, status: string }[]}
 */
export function parseDumpTenants(sql) {
  const tenants = [];
  for (const statement of sqlStatements(sql)) {
    const text = stripLeadingComments(statement);
    if (!/^INSERT\s+INTO/iu.test(text)) continue;
    parseInsertStatement(text, { tenants });
  }
  return tenants;
}

/**
 * Split a stream into SQL statements without buffering the whole dump. It keeps one
 * statement at a time (D1 writes one INSERT per row), so a 512 MiB dump never becomes a
 * V8 string and a quoted `;`/comment across a chunk boundary is handled correctly.
 */
function createStatementSplitter(onStatement) {
  let buffer = '';
  let scan = 0;
  let statementStart = 0;
  let quote = '';
  let lineComment = false;
  let blockComment = false;

  const compact = () => {
    if (statementStart === 0) return;
    buffer = buffer.slice(statementStart);
    scan = Math.max(0, scan - statementStart);
    statementStart = 0;
  };

  const process = (final) => {
    for (let i = scan; i < buffer.length; i += 1) {
      const ch = buffer[i];
      if (quote !== '') {
        if (ch !== quote) continue;
        if (i + 1 >= buffer.length && !final) {
          scan = i;
          return;
        }
        if (buffer[i + 1] === quote) {
          i += 1;
          continue;
        }
        quote = '';
        continue;
      }
      if (lineComment) {
        if (ch === '\n') lineComment = false;
        continue;
      }
      if (blockComment) {
        if (ch === '*' && i + 1 < buffer.length && buffer[i + 1] === '/') {
          blockComment = false;
          i += 1;
        } else if (ch === '*' && i + 1 >= buffer.length && !final) {
          scan = i;
          return;
        }
        continue;
      }
      if (ch === '-' && i + 1 < buffer.length && buffer[i + 1] === '-') {
        lineComment = true;
        i += 1;
        continue;
      }
      if (ch === '/' && i + 1 < buffer.length && buffer[i + 1] === '*') {
        blockComment = true;
        i += 1;
        continue;
      }
      if ((ch === '-' || ch === '/') && i + 1 >= buffer.length && !final) {
        scan = i;
        return;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === ';') {
        onStatement(buffer.slice(statementStart, i + 1));
        statementStart = i + 1;
      }
    }
    scan = buffer.length;
  };

  return {
    push(text) {
      buffer += text;
      process(false);
      compact();
    },
    end() {
      process(true);
      const rest = buffer.slice(statementStart);
      if (rest.trim() !== '') onStatement(rest);
      buffer = '';
      scan = 0;
      statementStart = 0;
    },
  };
}

/**
 * Streams the D1 SQL dump once: hashes the raw bytes, validates the schema and tenant
 * header, and counts tenant rows without materialising the full file. Returns the same
 * shape the in-memory helpers produce.
 */
export async function scanDumpFile(sqlPath, { strict = false } = {}) {
  const hash = createHash('sha256');
  const decoder = new StringDecoder('utf8');
  let size = 0;
  const created = new Set();
  const applied = new Set();
  const tenants = [];
  const countMap = new Map();
  let dumpSchema = null;

  const headerCache = new Map();
  const splitter = createStatementSplitter((statement) => {
    // Dispatch once per statement instead of rescanning the full SQL text per helper (M12).
    const text = stripLeadingComments(statement);
    if (text === '') return;
    if (/^CREATE\s+TABLE\b/iu.test(text)) {
      for (const table of createdTables(text)) created.add(table);
      return;
    }
    if (/^UPDATE\s+["`[]?meta\b/iu.test(text)) {
      const schema = parseDumpSchemaVersion(text);
      if (schema !== null) dumpSchema = schema;
      return;
    }
    const head = /^INSERT\s+INTO\s+["`[]?([A-Za-z0-9_]+)["`\]]?/iu.exec(text);
    if (head !== null) {
      const table = head[1]?.toLowerCase();
      if (!table) return;
      if (table === 'd1_migrations') {
        for (const name of parseAppliedMigrations(text)) applied.add(name);
        return;
      }
      if (table === 'meta') {
        const schema = parseDumpSchemaVersion(text);
        if (schema !== null) dumpSchema = schema;
        return;
      }
      if (table === 'tenants' || BACKUP_TABLES_SET.has(table))
        parseInsertStatement(text, {
          headerCache,
          counts: countMap,
          tenants,
          tableHint: table,
        });
    }
  });

  for await (const chunk of createReadStream(sqlPath)) {
    size += chunk.length;
    hash.update(chunk);
    splitter.push(decoder.write(chunk));
  }
  splitter.push(decoder.end());
  splitter.end();

  assertDumpShape(
    {
      size,
      created,
      applied,
      dumpSchema,
      hasTenants: tenants.length > 0,
    },
    { strict },
  );
  return {
    size,
    sha256: hash.digest('hex'),
    tenants,
    counts: [...countMap].map(([key, n]) => {
      const [tbl, tenant_id] = key.split('\u0000');
      return { tbl, tenant_id, n };
    }),
  };
}

export function buildTenantManifest(tenants, counts) {
  const out = {};
  for (const tenant of tenants) {
    out[String(tenant.id)] = {
      slug: String(tenant.slug ?? ''),
      status: String(tenant.status ?? ''),
      tables: Object.fromEntries(BACKUP_TABLES.map((table) => [table, 0])),
    };
  }
  for (const row of counts) {
    const tenant = out[String(row.tenant_id)];
    const table = String(row.tbl);
    if (tenant && Object.hasOwn(tenant.tables, table))
      tenant.tables[table] = Number(row.n ?? 0);
  }
  return out;
}

export function buildManifest({ date, tenants, counts, sha256 }) {
  return {
    date,
    tenants: buildTenantManifest(tenants, counts),
    sha256,
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--local') out.local = true;
    else if (arg === '--remote') out.local = false;
    else if (arg === '--strict') out.strict = true;
    else if (arg === '--self-check') out['self-check'] = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--'))
        throw new Error(`missing value for --${key}`);
      out[key] = value;
      i += 1;
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  return out;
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

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args['self-check'] === true) {
    // Import the sibling scripts too: the files backup and tenant extract run under
    // plain Node without a full workspace install, so a TS-import regression must fail
    // this check rather than the nightly workflow.
    await import('./files.mjs');
    await import('./retention.mjs');
    await import('./tenant-extract.mjs');
    console.log(
      `backup self-check: ${BACKUP_TABLES.length} tenant tables, ${EXPORT_TABLES.length} export tables, repo schema ${REPO_SCHEMA_VERSION}`,
    );
    return { selfCheck: true };
  }
  const database = args.database ?? 'bikri';
  const date = args.date ?? backupDate();
  const local = args.local === true;
  const outDir = resolve(args['out-dir'] ?? join(ROOT, '.backups'));
  mkdirSync(outDir, { recursive: true });
  const sqlPath = join(outDir, `bikri-${date}.sql`);
  const manifestPath = join(outDir, `bikri-${date}.manifest.json`);

  wrangler([
    'd1',
    'export',
    database,
    local ? '--local' : '--remote',
    '--skip-confirmation',
    `--output=${sqlPath}`,
  ]);

  const {
    size,
    sha256: digest,
    tenants,
    counts,
  } = await scanDumpFile(sqlPath, { strict: args.strict === true });

  const manifest = buildManifest({
    date,
    tenants,
    counts,
    sha256: digest,
  });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    JSON.stringify({
      date,
      sqlPath,
      manifestPath,
      bytes: size,
      tenants: Object.keys(manifest.tenants).length,
    }),
  );
  return manifest;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
