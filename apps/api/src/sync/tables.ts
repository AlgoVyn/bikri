/** Synced-table metadata for the Worker (02 §1.1, 03 §4.3), from packages/db/src/tables.ts. */
import {
  EXPORT_HIDDEN_COLUMNS,
  EXPORT_JSON_SERVER_COLUMNS,
  LEDGER_TABLES,
  MASTER_TABLES,
  SYNC_EXPORT_ORDER,
  SYNC_IMPORT_ORDER,
  type SyncedTable,
} from '@bikri/core';
import { type D1Table, TABLE_COLUMNS } from '@bikri/db/tables';

/** Tables a till receives through pull and snapshot, parents before children (03 §4.3). */
export const SNAPSHOT_TABLES = SYNC_EXPORT_ORDER;

export type SnapshotTable = (typeof SNAPSHOT_TABLES)[number];

/** The columns of a row as a till sees it: every column except tenant_id and hidden ones. */
const CLIENT_COLUMNS = new Map<D1Table, readonly string[]>();
export function clientColumns(tbl: D1Table): readonly string[] {
  const cached = CLIENT_COLUMNS.get(tbl);
  if (cached !== undefined) return cached;
  const hidden = new Set(['tenant_id', ...(EXPORT_HIDDEN_COLUMNS[tbl] ?? [])]);
  const cols = TABLE_COLUMNS[tbl].filter((c) => !hidden.has(c));
  CLIENT_COLUMNS.set(tbl, cols);
  return cols;
}

export function columnsOf(tbl: D1Table): readonly string[] {
  return TABLE_COLUMNS[tbl];
}

/** The same columns as a set, built once per table instead of once per op (L16). */
const COLUMN_SETS = new Map<D1Table, ReadonlySet<string>>();
export function columnsSet(tbl: D1Table): ReadonlySet<string> {
  let set = COLUMN_SETS.get(tbl);
  if (set === undefined) {
    set = new Set(TABLE_COLUMNS[tbl]);
    COLUMN_SETS.set(tbl, set);
  }
  return set;
}

/**
 * Columns an operator/owner JSON backup carries. It is the client row plus the
 * server-only fields a restore needs (`products.bundle_since`, CORE-M2). CSV and
 * `/sync/snapshot` keep using `clientColumns`.
 */
export function backupColumns(tbl: D1Table): readonly string[] {
  const extra = EXPORT_JSON_SERVER_COLUMNS[tbl] ?? [];
  if (extra.length === 0) return clientColumns(tbl);
  return [...clientColumns(tbl), ...extra];
}

/** Columns an operator `/import` accepts (client row plus JSON restore fields). */
export function importColumns(tbl: D1Table): readonly string[] {
  return backupColumns(tbl);
}

export function isSyncedTable(tbl: string): tbl is SyncedTable {
  return (
    (MASTER_TABLES as readonly string[]).includes(tbl) ||
    (LEDGER_TABLES as readonly string[]).includes(tbl)
  );
}

/** D1 allows 32 arguments per SQL function call. */
const MAX_FN_ARGS = 32;
const ROW_JSON = new Map<string, string>();

/**
 * `json_object(...)` of a table's client columns, nested with `json_insert` when it would pass
 * D1's 32-argument limit. (`json_patch` would drop null values, so it is not used: D-103.)
 * Cached: the same table is serialised for every op of a push.
 */
export function rowJsonExpr(tbl: D1Table, alias = ''): string {
  const key = `${tbl}\u0000${alias}`;
  const cached = ROW_JSON.get(key);
  if (cached !== undefined) return cached;
  const cols = clientColumns(tbl);
  const ref = (c: string) => (alias ? `${alias}.${c}` : c);
  const first = cols.slice(0, MAX_FN_ARGS / 2);
  let expr = `json_object(${first.map((c) => `'${c}', ${ref(c)}`).join(', ')})`;
  const rest = cols.slice(MAX_FN_ARGS / 2);
  const perInsert = Math.floor((MAX_FN_ARGS - 1) / 2);
  for (let i = 0; i < rest.length; i += perInsert) {
    const part = rest.slice(i, i + perInsert);
    expr = `json_insert(${expr}, ${part.map((c) => `'$.${c}', ${ref(c)}`).join(', ')})`;
  }
  ROW_JSON.set(key, expr);
  return expr;
}

/** A SELECT list of the client (or JSON-backup) columns. */
const SELECT_LISTS = new Map<string, string>();
export function selectList(tbl: D1Table, backup = false): string {
  const key = `${tbl}:${backup ? 1 : 0}`;
  const cached = SELECT_LISTS.get(key);
  if (cached !== undefined) return cached;
  const list = (backup ? backupColumns(tbl) : clientColumns(tbl)).join(', ');
  SELECT_LISTS.set(key, list);
  return list;
}

/**
 * Parents before children for applying one push without deferred foreign keys (D-104): every
 * foreign key of a synced table points to a table earlier in this list (or to itself).
 */
export const APPLY_ORDER = SYNC_IMPORT_ORDER;

const RANK = new Map<string, number>(APPLY_ORDER.map((t, i) => [t, i]));
export function applyRank(tbl: string): number {
  return RANK.get(tbl) ?? APPLY_ORDER.length;
}
