import {
  EXPORT_HIDDEN_COLUMNS,
  EXPORT_JSON_SERVER_COLUMNS,
  isPinVerifierValid,
  isTimeZone,
  LOCAL_ONLY_COLUMNS,
  SYNC_EXPORT_ORDER,
  SYNC_IMPORT_ORDER,
} from '@bikri/core';
import { TABLE_COLUMNS } from '@bikri/db/tables';
import type { ExportRow } from './types.ts';
import { ZipFileReader } from './zipReader.ts';

/** Rows per `POST /admin/tenants/:id/import` call (04 §3.7). */
export const RESTORE_CHUNK = 250;

export type RestorePhase =
  | 'maintenance_on'
  | 'purge'
  | 'import'
  | 'epoch'
  | 'maintenance_off'
  | 'done';

export type RestoreState = {
  phase: RestorePhase;
  aborted: boolean;
  tableIndex: number;
  rowOffset: number;
  exportedAt: number | null;
};

export type TableSlice = { tbl: string; count: number };

export type RestoreAction =
  | { type: 'maintenance_on' }
  | { type: 'purge' }
  | {
      type: 'import';
      tbl: string;
      tableIndex: number;
      from: number;
      to: number;
    }
  | { type: 'epoch' }
  | { type: 'maintenance_off' }
  | { type: 'done' }
  | { type: 'halt' };

export type RestoreEvent =
  | { type: 'maintenance_on' }
  | { type: 'purged'; remaining: number }
  | { type: 'imported'; count: number }
  | { type: 'epoch' }
  | { type: 'maintenance_off' }
  | { type: 'abort' }
  | { type: 'resume' };

export function initialRestoreState(): RestoreState {
  return {
    phase: 'maintenance_on',
    aborted: false,
    tableIndex: 0,
    rowOffset: 0,
    exportedAt: null,
  };
}

export function hasStarted(state: RestoreState): boolean {
  return (
    state.aborted ||
    state.phase !== 'maintenance_on' ||
    state.tableIndex !== 0 ||
    state.rowOffset !== 0
  );
}

function nextSlice(
  state: RestoreState,
  tables: readonly TableSlice[],
): { tbl: string; tableIndex: number; from: number; to: number } | null {
  let index = state.tableIndex;
  let offset = state.rowOffset;
  while (index < tables.length) {
    const table = tables[index];
    if (
      table === undefined ||
      table.tbl === 'devices' ||
      table.tbl === 'audit_log' ||
      table.count <= 0 ||
      offset >= table.count
    ) {
      index += 1;
      offset = 0;
      continue;
    }
    return {
      tbl: table.tbl,
      tableIndex: index,
      from: offset,
      to: Math.min(table.count, offset + RESTORE_CHUNK),
    };
  }
  return null;
}

/** The next operator call for this state. Devices, `audit_log` and empty tables are skipped. */
export function restoreAction(
  state: RestoreState,
  tables: readonly TableSlice[],
): RestoreAction {
  if (state.aborted) return { type: 'halt' };
  if (state.phase === 'done') return { type: 'done' };
  if (state.phase === 'maintenance_on') return { type: 'maintenance_on' };
  if (state.phase === 'purge') return { type: 'purge' };
  if (state.phase === 'maintenance_off') return { type: 'maintenance_off' };
  if (state.phase === 'epoch') return { type: 'epoch' };
  const slice = nextSlice(state, tables);
  if (slice === null) return { type: 'epoch' };
  return { type: 'import', ...slice };
}

/** Pure step machine. Abort keeps the position and does not leave maintenance. */
export function reduceRestore(
  state: RestoreState,
  event: RestoreEvent,
  tables: readonly TableSlice[],
): RestoreState {
  if (event.type === 'abort') {
    if (state.phase === 'done') return state;
    return { ...state, aborted: true };
  }
  if (event.type === 'resume') return { ...state, aborted: false };
  if (state.aborted) return state;
  if (event.type === 'maintenance_on' && state.phase === 'maintenance_on') {
    return { ...state, phase: 'purge' };
  }
  if (event.type === 'purged' && state.phase === 'purge') {
    if (event.remaining > 0) return state;
    return { ...state, phase: 'import', tableIndex: 0, rowOffset: 0 };
  }
  if (event.type === 'imported' && state.phase === 'import') {
    if (event.count <= 0) return state;
    const action = restoreAction(state, tables);
    if (action.type !== 'import') return state;
    const table = tables[action.tableIndex];
    if (table === undefined) return state;
    const offset = action.from + event.count;
    const next: RestoreState =
      offset >= table.count
        ? { ...state, tableIndex: action.tableIndex + 1, rowOffset: 0 }
        : { ...state, tableIndex: action.tableIndex, rowOffset: offset };
    if (restoreAction(next, tables).type === 'epoch') {
      return { ...next, phase: 'epoch' };
    }
    return next;
  }
  if (
    event.type === 'epoch' &&
    (state.phase === 'epoch' || state.phase === 'import')
  ) {
    return { ...state, phase: 'maintenance_off' };
  }
  if (event.type === 'maintenance_off' && state.phase === 'maintenance_off') {
    return { ...state, phase: 'done' };
  }
  return state;
}

const STORAGE_PREFIX = 'bikri.admin.restore.';

export function restoreStorageKey(tenantId: string): string {
  return `${STORAGE_PREFIX}${tenantId}`;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function isPhase(value: unknown): value is RestorePhase {
  return (
    value === 'maintenance_on' ||
    value === 'purge' ||
    value === 'import' ||
    value === 'epoch' ||
    value === 'maintenance_off' ||
    value === 'done'
  );
}

export function readRestoreState(
  tenantId: string,
  storage: Pick<Storage, 'getItem'>,
): RestoreState | null {
  const raw = storage.getItem(restoreStorageKey(tenantId));
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const row = parsed as Record<string, unknown>;
  if (row.v !== 1 || !isPhase(row.phase) || typeof row.aborted !== 'boolean') {
    return null;
  }
  if (
    typeof row.tableIndex !== 'number' ||
    typeof row.rowOffset !== 'number' ||
    !Number.isInteger(row.tableIndex) ||
    !Number.isInteger(row.rowOffset)
  ) {
    return null;
  }
  const exportedAt =
    typeof row.exportedAt === 'number' && Number.isFinite(row.exportedAt)
      ? row.exportedAt
      : null;
  return {
    phase: row.phase,
    aborted: row.aborted,
    tableIndex: row.tableIndex,
    rowOffset: row.rowOffset,
    exportedAt,
  };
}

export function writeRestoreState(
  tenantId: string,
  state: RestoreState,
  storage: Store,
): void {
  try {
    storage.setItem(
      restoreStorageKey(tenantId),
      JSON.stringify({ v: 1, ...state }),
    );
  } catch {
    // Private mode / quota: the in-memory state still drives this tab.
  }
}

export function clearRestoreState(tenantId: string, storage: Store): void {
  try {
    storage.removeItem(restoreStorageKey(tenantId));
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

export class ExportZipError extends Error {
  readonly code: 'bad_manifest';

  constructor() {
    super('bad_manifest');
    this.name = 'ExportZipError';
    this.code = 'bad_manifest';
  }
}

export type ParsedTable = {
  tbl: string;
  /** Present for the in-memory parser and after a lazy table is loaded. */
  rows: ExportRow[];
  /** Exact row count, known without holding `rows` for a lazy archive. */
  count?: number;
  /** Reads this table from the ZIP again; used by the operator restore. */
  loadRows?: () => Promise<ExportRow[]>;
  /** Drops the cached rows after the table has finished uploading. */
  release?: () => void;
};

export type ParsedExport = {
  tenant: { id: string; slug: string; display_name: string };
  snapshot_seq: number | null;
  exported_at: number;
  tables: ParsedTable[];
};

function exportedAtOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

type ManifestPlan = {
  tenant: ParsedExport['tenant'];
  snapshot_seq: number | null;
  exported_at: number;
  ordered: string[];
  expected: Map<string, number | null>;
};

/** Parses and validates the manifest once for both the in-memory and streaming readers. */
function parseManifestText(manifestText: string): ManifestPlan {
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    throw new ExportZipError();
  }
  if (manifest === null || typeof manifest !== 'object') {
    throw new ExportZipError();
  }
  const body = manifest as Record<string, unknown>;
  if (body.format !== 'bikri-export') throw new ExportZipError();
  const tenant = body.tenant;
  if (tenant === null || typeof tenant !== 'object') throw new ExportZipError();
  const tenantRow = tenant as Record<string, unknown>;
  if (typeof tenantRow.id !== 'string' || tenantRow.id === '') {
    throw new ExportZipError();
  }
  const exported = exportedAtOf(body.exported_at);
  if (exported === null) throw new ExportZipError();
  const order: string[] = [];
  const expected = new Map<string, number | null>();
  if (Array.isArray(body.tables)) {
    for (const item of body.tables) {
      if (item === null || typeof item !== 'object') throw new ExportZipError();
      const tbl = (item as { tbl?: unknown }).tbl;
      if (typeof tbl !== 'string' || tbl === '') throw new ExportZipError();
      order.push(tbl);
      const count = (item as { rows?: unknown }).rows;
      expected.set(tbl, typeof count === 'number' && count >= 0 ? count : null);
    }
  } else if (body.tables !== null && typeof body.tables === 'object') {
    for (const [tbl, count] of Object.entries(
      body.tables as Record<string, unknown>,
    )) {
      if (tbl === '') throw new ExportZipError();
      order.push(tbl);
      expected.set(tbl, typeof count === 'number' && count >= 0 ? count : null);
    }
  } else {
    throw new ExportZipError();
  }
  const known = new Set<string>(SYNC_EXPORT_ORDER);
  for (const tbl of order) {
    if (!known.has(tbl)) throw new ExportZipError();
  }
  if (new Set(order).size !== order.length) {
    // Two entries for one table would import one and silently drop the other.
    throw new ExportZipError();
  }
  const rank = new Map<string, number>(
    SYNC_EXPORT_ORDER.map((tbl, index) => [tbl, index]),
  );
  const ordered = [...order].sort(
    (left, right) =>
      (rank.get(left) ?? Number.MAX_SAFE_INTEGER) -
      (rank.get(right) ?? Number.MAX_SAFE_INTEGER),
  );
  return {
    tenant: {
      id: tenantRow.id,
      slug: typeof tenantRow.slug === 'string' ? tenantRow.slug : '',
      display_name:
        typeof tenantRow.display_name === 'string'
          ? tenantRow.display_name
          : '',
    },
    snapshot_seq:
      typeof body.snapshot_seq === 'number' &&
      Number.isFinite(body.snapshot_seq)
        ? body.snapshot_seq
        : null,
    exported_at: exported,
    ordered,
    expected,
  };
}

function parseTableJson(text: string): ExportRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ExportZipError();
  }
  if (!Array.isArray(parsed)) throw new ExportZipError();
  for (const row of parsed) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new ExportZipError();
    }
  }
  return parsed as ExportRow[];
}

/** Rejects an unimportable row before the operator purges the live shop. */
function validateTable(rows: readonly ExportRow[], tbl: string): void {
  // `devices` and `audit_log` are server-owned/retained; the import route rejects both.
  if (tbl === 'devices' || tbl === 'audit_log') return;
  for (const row of rows) {
    if (!importableInto(row, tbl, null)) throw new ExportZipError();
  }
}

/** Validates and counts a JSON array of rows without keeping a materialised row array. */
function countTableText(text: string, tbl: string): number {
  const rows = parseTableJson(text);
  validateTable(rows, tbl);
  return rows.length;
}

function assertNotEmpty(
  tables: readonly ParsedTable[],
  snapshotSeq: number | null,
): void {
  // The operator export used to report every table's row count as zero, and an empty
  // archive passed the per-table count check because 0 === 0. A real shop always has at
  // least its `shop` row, so an archive with no shop row is not a backup; restoring it
  // would purge the live shop and import nothing. Check `shop` directly as well as the
  // old snapshot guard: owner exports and nightly extracts omit `snapshot_seq`.
  const shop = tables.find((table) => table.tbl === 'shop');
  if (shop !== undefined && (shop.count ?? shop.rows.length) < 1)
    throw new ExportZipError();
  if (
    tables.every((table) => (table.count ?? table.rows.length) === 0) &&
    snapshotSeq !== null &&
    snapshotSeq > 0
  )
    throw new ExportZipError();
}

/**
 * Deterministic restore plan for stock movements. The shared restock trigger
 * checks each positive refund/void return against the negative sale movements
 * and any correcting entry_fix offsets already inserted. Applying sale rows
 * first, then negative adjustments/corrections, then positive returns makes the
 * plan safe regardless of ULID timestamps or the archive's row order. Ties sort
 * by id so progress/resume offsets are stable across reloads.
 */
function stockMovementRank(row: ExportRow): number {
  const reason = String(row.reason_code ?? '');
  const qty = Number(row.qty_delta_milli ?? 0);
  if (reason === 'sale' && qty < 0) return 0;
  if (
    qty < 0 &&
    (reason === 'entry_fix' ||
      reason === 'refund_return' ||
      reason === 'void_return')
  )
    return 1;
  if (reason === 'refund_return' || reason === 'void_return') return 3;
  return 2;
}

/** Self-referential parent column on ledger tables that must import parents first. */
const SELF_REFERENCE_COLUMN: Readonly<Record<string, string>> = {
  sales: 'replaces_sale_id',
  expenses: 'reverses_id',
};

function selfReferenceParent(row: ExportRow, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text === '' ? null : text;
}

/** Minimal binary min-heap on string ids for deterministic Kahn ordering. */
class IdHeap {
  private readonly items: string[] = [];

  get size(): number {
    return this.items.length;
  }

  push(id: string): void {
    const items = this.items;
    items.push(id);
    let at = items.length - 1;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      const parentId = items[parent] ?? '';
      if (parentId <= id) break;
      items[at] = parentId;
      at = parent;
    }
    items[at] = id;
  }

  pop(): string | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (top === undefined || last === undefined || items.length === 0)
      return top;
    let at = 0;
    for (;;) {
      const left = at * 2 + 1;
      const right = left + 1;
      if (left >= items.length) break;
      let child = left;
      if (right < items.length && (items[right] ?? '') < (items[left] ?? ''))
        child = right;
      const childId = items[child] ?? '';
      if (last <= childId) break;
      items[at] = childId;
      at = child;
    }
    items[at] = last;
    return top;
  }
}

/**
 * Parents-before-children topological order with id tie-breaking. Cyclic rows are
 * appended deterministically at the end so a pure ordering never loops; preflight
 * rejects archives with cycles before any destructive request.
 */
function orderSelfReferencedRows(
  rows: readonly ExportRow[],
  column: string,
): { ordered: ExportRow[]; cyclic: boolean } {
  const byId = new Map<string, ExportRow>();
  const ids: string[] = [];
  for (const row of rows) {
    const id = String(row.id ?? '');
    byId.set(id, row);
    ids.push(id);
  }
  const indegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const id of ids) indegree.set(id, 0);
  for (const id of ids) {
    const row = byId.get(id);
    if (row === undefined) continue;
    const parent = selfReferenceParent(row, column);
    if (parent === null || !byId.has(parent)) continue;
    if (parent === id) {
      indegree.set(id, (indegree.get(id) ?? 0) + 1);
      continue;
    }
    indegree.set(id, (indegree.get(id) ?? 0) + 1);
    const list = children.get(parent);
    if (list === undefined) children.set(parent, [id]);
    else list.push(id);
  }
  const ready = new IdHeap();
  for (const id of ids) if ((indegree.get(id) ?? 0) === 0) ready.push(id);
  const ordered: ExportRow[] = [];
  const emitted = new Set<string>();
  while (ready.size > 0) {
    const id = ready.pop();
    if (id === undefined) break;
    const row = byId.get(id);
    if (row === undefined) continue;
    ordered.push(row);
    emitted.add(id);
    for (const child of children.get(id) ?? []) {
      const next = (indegree.get(child) ?? 1) - 1;
      indegree.set(child, next);
      if (next === 0) ready.push(child);
    }
  }
  if (ordered.length < ids.length) {
    const cyclic = ids
      .filter((id) => !emitted.has(id))
      .sort((left, right) => left.localeCompare(right));
    for (const id of cyclic) {
      const row = byId.get(id);
      if (row !== undefined) ordered.push(row);
    }
    return { ordered, cyclic: true };
  }
  return { ordered, cyclic: false };
}

/** True when following self-references revisits a row (preflight rejects these). */
function hasSelfReferenceCycle(
  rows: readonly ExportRow[],
  column: string,
): boolean {
  const byId = new Map<string, ExportRow>();
  for (const row of rows) byId.set(String(row.id ?? ''), row);
  const state = new Map<string, 1 | 2>();
  for (const start of byId.keys()) {
    if (state.get(start) === 2) continue;
    const trail: string[] = [];
    let current = start;
    while (true) {
      const seen = state.get(current);
      if (seen === 1) return true;
      if (seen === 2) break;
      state.set(current, 1);
      trail.push(current);
      const row = byId.get(current);
      if (row === undefined) break;
      const parent = selfReferenceParent(row, column);
      if (parent === null || !byId.has(parent)) break;
      current = parent;
    }
    for (const id of trail) state.set(id, 2);
  }
  return false;
}

export function orderRestoreRows(tbl: string, rows: ExportRow[]): ExportRow[] {
  if (tbl === 'stock_movements') {
    return [...rows].sort((left, right) => {
      const rank = stockMovementRank(left) - stockMovementRank(right);
      if (rank !== 0) return rank;
      return String(left.id ?? '').localeCompare(String(right.id ?? ''));
    });
  }
  const selfColumn = SELF_REFERENCE_COLUMN[tbl];
  if (selfColumn !== undefined)
    return orderSelfReferencedRows(rows, selfColumn).ordered;
  return rows;
}

/**
 * Reads a bikri-export manifest and validates every table. Version 1 lists
 * `tables: [{tbl, rows}]` and `<tbl>.json`; version 2 (owner export) lists
 * `tables: {name: count}` and `json/<tbl>.json`.
 *
 * The archive is read through `Blob.slice`, one table at a time, so a 500 MB
 * export never sits in the heap with every parsed table at once.
 */
export async function parseExportFile(file: Blob): Promise<ParsedExport> {
  const reader = await new ZipFileReader(file).open();
  const names = reader.names();
  const manifestName = names.includes('manifest.json')
    ? 'manifest.json'
    : names.find((name) => name.endsWith('/manifest.json'));
  if (manifestName === undefined) throw new ExportZipError();
  // A backup unpacked and re-zipped inside a folder keeps the manifest at
  // `bikri-export/manifest.json` and its tables at `bikri-export/json/<tbl>.json`.
  // Use the manifest's directory for every entry probe, with the old unprefixed
  // paths as a fallback for hand-built archives.
  const prefix =
    manifestName === 'manifest.json'
      ? ''
      : manifestName.slice(0, -'manifest.json'.length);
  const decoder = new TextDecoder();
  const plan = parseManifestText(
    decoder.decode(await reader.read(manifestName)),
  );
  const tables: ParsedTable[] = [];
  for (const tbl of plan.ordered) {
    if (tables.length > 0)
      await new Promise((resolve) => setTimeout(resolve, 0));
    const entryName =
      [
        `${prefix}${tbl}.json`,
        `${prefix}json/${tbl}.json`,
        `${tbl}.json`,
        `json/${tbl}.json`,
      ].find((name) => reader.has(name)) ?? null;
    if (entryName === null) {
      if (plan.expected.get(tbl) === 0) {
        tables.push({ tbl, rows: [], count: 0 });
        continue;
      }
      throw new ExportZipError();
    }
    const count = countTableText(
      decoder.decode(await reader.read(entryName)),
      tbl,
    );
    const want = plan.expected.get(tbl);
    if (want !== null && want !== undefined && count !== want)
      throw new ExportZipError();
    let cached: ExportRow[] | null = null;
    tables.push({
      tbl,
      rows: [],
      count,
      loadRows: async () => {
        cached ??= orderRestoreRows(
          tbl,
          parseTableJson(decoder.decode(await reader.read(entryName))),
        );
        return cached;
      },
      release: () => {
        cached = null;
      },
    });
  }
  assertNotEmpty(tables, plan.snapshot_seq);
  return {
    tenant: plan.tenant,
    snapshot_seq: plan.snapshot_seq,
    exported_at: plan.exported_at,
    tables,
  };
}

/**
 * A restore purges before it imports, so a manifest that omits a table would silently delete
 * that table's data. The UI refuses such an archive before starting maintenance.
 */
export function missingRestoreTables(
  parsed: Pick<ParsedExport, 'tables'>,
): string[] {
  const present = new Set(parsed.tables.map((table) => table.tbl));
  return SYNC_IMPORT_ORDER.filter((tbl) => !present.has(tbl));
}

/**
 * Composite foreign keys enforced by D1 for the restored tables. `devices` and
 * `audit_log` are server-owned and skipped by the restore importer; every other
 * relationship is checked before the wizard allows maintenance/purge/import.
 */
const RESTORE_REFERENCES: Readonly<
  Record<string, readonly { column: string; table: string }[]>
> = {
  products: [{ column: 'category_id', table: 'categories' }],
  bundle_items: [
    { column: 'bundle_id', table: 'products' },
    { column: 'component_product_id', table: 'products' },
  ],
  product_barcodes: [{ column: 'product_id', table: 'products' }],
  promises: [{ column: 'customer_id', table: 'customers' }],
  sales: [
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
    { column: 'customer_id', table: 'customers' },
    { column: 'replaces_sale_id', table: 'sales' },
  ],
  quotations: [
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
    { column: 'customer_id', table: 'customers' },
    { column: 'converted_sale_id', table: 'sales' },
  ],
  quotation_lines: [
    { column: 'quote_id', table: 'quotations' },
    { column: 'product_id', table: 'products' },
  ],
  sale_lines: [
    { column: 'sale_id', table: 'sales' },
    { column: 'product_id', table: 'products' },
  ],
  refunds: [
    { column: 'sale_id', table: 'sales' },
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
  ],
  refund_lines: [
    { column: 'refund_id', table: 'refunds' },
    { column: 'sale_line_id', table: 'sale_lines' },
  ],
  sale_voids: [
    { column: 'sale_id', table: 'sales' },
    { column: 'replacement_sale_id', table: 'sales' },
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
  ],
  purchases: [
    { column: 'supplier_id', table: 'suppliers' },
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
  ],
  purchase_lines: [
    { column: 'purchase_id', table: 'purchases' },
    { column: 'product_id', table: 'products' },
  ],
  supplier_returns: [
    { column: 'purchase_id', table: 'purchases' },
    { column: 'supplier_id', table: 'suppliers' },
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
  ],
  supplier_return_lines: [
    { column: 'return_id', table: 'supplier_returns' },
    { column: 'product_id', table: 'products' },
    { column: 'purchase_line_id', table: 'purchase_lines' },
  ],
  payments: [
    { column: 'sale_id', table: 'sales' },
    { column: 'refund_id', table: 'refunds' },
    { column: 'purchase_id', table: 'purchases' },
    { column: 'supplier_return_id', table: 'supplier_returns' },
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
  ],
  ledger_entries: [
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
  ],
  stock_movements: [
    { column: 'product_id', table: 'products' },
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
  ],
  expenses: [
    { column: 'category_id', table: 'expense_categories' },
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
    { column: 'reverses_id', table: 'expenses' },
  ],
  cash_moves: [
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
  ],
  day_closes: [
    { column: 'branch_id', table: 'branches' },
    { column: 'staff_id', table: 'staff' },
  ],
};

/**
 * Disk-backed id index (temporary IndexedDB database) for validating an archive's
 * foreign keys without keeping every parent id set in memory. Removed when closed.
 */
class RestoreReferenceIndex {
  private db: IDBDatabase | null = null;
  private readonly name =
    `bikri-restore-check-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  async open(): Promise<void> {
    const request = indexedDB.open(this.name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('refs');
    };
    this.db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('idb'));
      request.onblocked = () => reject(new Error('idb blocked'));
    });
  }

  private key(table: string, id: string): string {
    return `${table}\u0000${id}`;
  }

  async add(table: string, ids: readonly string[]): Promise<void> {
    const db = this.db;
    if (!db) throw new Error('reference index is closed');
    for (let at = 0; at < ids.length; at += 200) {
      const chunk = ids.slice(at, at + 200);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('refs', 'readwrite');
        const store = tx.objectStore('refs');
        for (const id of chunk) store.put(1, this.key(table, id));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('idb write'));
        tx.onabort = () => reject(tx.error ?? new Error('idb abort'));
      });
    }
  }

  async putValues(entries: readonly [string, string][]): Promise<void> {
    const db = this.db;
    if (!db) throw new Error('reference index is closed');
    for (let at = 0; at < entries.length; at += 200) {
      const chunk = entries.slice(at, at + 200);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('refs', 'readwrite');
        const store = tx.objectStore('refs');
        for (const [key, value] of chunk) store.put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('idb write'));
        tx.onabort = () => reject(tx.error ?? new Error('idb abort'));
      });
    }
  }

  async getValues(keys: readonly string[]): Promise<Map<string, string>> {
    const db = this.db;
    const out = new Map<string, string>();
    if (!db) return out;
    for (let at = 0; at < keys.length; at += 200) {
      const chunk = keys.slice(at, at + 200);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('refs', 'readonly');
        const store = tx.objectStore('refs');
        let pending = chunk.length;
        for (const key of chunk) {
          const request = store.get(key);
          request.onsuccess = () => {
            if (typeof request.result === 'string')
              out.set(key, request.result);
            pending -= 1;
            if (pending === 0) resolve();
          };
          request.onerror = () =>
            reject(request.error ?? new Error('idb read'));
        }
        tx.onerror = () => reject(tx.error ?? new Error('idb read'));
        if (pending === 0) resolve();
      });
    }
    return out;
  }

  async hasAll(table: string, ids: readonly string[]): Promise<boolean> {
    const db = this.db;
    if (!db) return false;
    for (let at = 0; at < ids.length; at += 200) {
      const chunk = ids.slice(at, at + 200);
      const ok = await new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction('refs', 'readonly');
        const store = tx.objectStore('refs');
        let pending = chunk.length;
        let all = true;
        for (const id of chunk) {
          const request = store.count(this.key(table, id));
          request.onsuccess = () => {
            if (request.result === 0) all = false;
            pending -= 1;
            if (pending === 0) resolve(all);
          };
          request.onerror = () =>
            reject(request.error ?? new Error('idb read'));
        }
        tx.onerror = () => reject(tx.error ?? new Error('idb read'));
      });
      if (!ok) return false;
    }
    return true;
  }

  close(): void {
    this.db?.close();
    this.db = null;
    indexedDB.deleteDatabase(this.name);
  }
}

const saleRefKey = (tbl: 'refunds' | 'sale_voids', id: string) =>
  `\u0000sale_ref\u0000${tbl}\u0000${id}`;

/**
 * Verify archive restock rows can pass the shared refund/void cap trigger in the
 * deterministic plan order. The trigger compares signed positive returns and
 * negative correcting entry_fix rows across both refund and void documents for
 * the same sale/product against the sale's actual negative movements.
 */
async function validateRestockCompatibility(
  index: RestoreReferenceIndex,
  rows: readonly ExportRow[],
): Promise<void> {
  const needed = new Set<string>();
  for (const row of rows) {
    const reason = String(row.reason_code ?? '');
    const qty = Number(row.qty_delta_milli ?? 0);
    const refId = typeof row.ref_id === 'string' ? row.ref_id : '';
    if (refId === '') continue;
    if (reason === 'refund_return') needed.add(saleRefKey('refunds', refId));
    else if (reason === 'void_return')
      needed.add(saleRefKey('sale_voids', refId));
    else if (
      reason === 'entry_fix' &&
      qty < 0 &&
      (row.ref_type === 'refund' || row.ref_type === 'void')
    ) {
      needed.add(
        saleRefKey(row.ref_type === 'refund' ? 'refunds' : 'sale_voids', refId),
      );
    }
  }
  const resolved = await index.getValues([...needed]);
  const sold = new Map<string, number>();
  const returns = new Map<string, number>();
  const key = (saleId: string, productId: string) =>
    `${saleId}\u0000${productId}`;
  const add = (map: Map<string, number>, id: string, value: number) => {
    map.set(id, (map.get(id) ?? 0) + value);
  };
  for (const row of rows) {
    const productId = typeof row.product_id === 'string' ? row.product_id : '';
    if (productId === '') continue;
    const reason = String(row.reason_code ?? '');
    const qty = Number(row.qty_delta_milli ?? 0);
    if (!Number.isSafeInteger(qty)) continue;
    const refId = typeof row.ref_id === 'string' ? row.ref_id : '';
    if (reason === 'sale') {
      if (qty < 0 && refId !== '') add(sold, key(refId, productId), -qty);
      continue;
    }
    if (reason === 'refund_return' || reason === 'void_return') {
      if (refId === '') continue;
      const saleId = resolved.get(
        saleRefKey(
          reason === 'refund_return' ? 'refunds' : 'sale_voids',
          refId,
        ),
      );
      if (saleId !== undefined) add(returns, key(saleId, productId), qty);
      continue;
    }
    if (
      reason === 'entry_fix' &&
      qty < 0 &&
      refId !== '' &&
      (row.ref_type === 'refund' || row.ref_type === 'void')
    ) {
      const saleId = resolved.get(
        saleRefKey(row.ref_type === 'refund' ? 'refunds' : 'sale_voids', refId),
      );
      if (saleId !== undefined) add(returns, key(saleId, productId), qty);
    }
  }
  for (const [saleProduct, net] of returns) {
    if (net > (sold.get(saleProduct) ?? 0)) throw new ExportZipError();
  }
}

/**
 * Pre-purge dependency validation (review R17): parse every imported table lazily,
 * index its ids on disk, and reject any non-null reference that has no parent row in
 * the same archive before the wizard may enable maintenance or purge.
 */
export async function validateRestoreReferences(
  parsed: Pick<ParsedExport, 'tables'>,
): Promise<void> {
  const byTable = new Map(
    parsed.tables.map((table) => [table.tbl, table] as const),
  );
  const index = new RestoreReferenceIndex();
  await index.open();
  try {
    for (const tbl of SYNC_IMPORT_ORDER) {
      if (tbl === 'audit_log') continue;
      const table = byTable.get(tbl);
      if (!table) continue;
      try {
        const rows = table.loadRows
          ? await table.loadRows()
          : orderRestoreRows(tbl, table.rows);
        const selfColumn = SELF_REFERENCE_COLUMN[tbl];
        if (selfColumn !== undefined && hasSelfReferenceCycle(rows, selfColumn))
          throw new ExportZipError();
        const ids: string[] = [];
        for (const row of rows) {
          if (typeof row.id === 'string' && row.id !== '') ids.push(row.id);
        }
        await index.add(tbl, ids);
        if (tbl === 'refunds' || tbl === 'sale_voids') {
          const entries: [string, string][] = [];
          for (const row of rows) {
            if (typeof row.id === 'string' && typeof row.sale_id === 'string')
              entries.push([saleRefKey(tbl, row.id), row.sale_id]);
          }
          if (entries.length > 0) await index.putValues(entries);
        }
        if (tbl === 'stock_movements')
          await validateRestockCompatibility(index, rows);
        const refs = RESTORE_REFERENCES[tbl] ?? [];
        if (refs.length > 0) {
          for (const ref of refs) {
            const keys: string[] = [];
            for (const row of rows) {
              const value = row[ref.column];
              if (value === null || value === undefined) continue;
              keys.push(String(value));
            }
            const missing = new Set<string>();
            for (let at = 0; at < keys.length; at += 200) {
              const chunk = keys.slice(at, at + 200);
              const present = await index.hasAll(ref.table, chunk);
              if (!present) {
                // Narrow down to report up to one broken value for tests/debugging.
                for (const key of chunk) {
                  if (!(await index.hasAll(ref.table, [key]))) missing.add(key);
                }
                if (missing.size > 0) break;
              }
            }
            if (missing.size > 0) throw new ExportZipError();
          }
        }
      } finally {
        // Keep memory bounded: parseExportFile caches rows lazily and import
        // reparses/releases one table at a time. The id index above is already
        // on disk, so the in-memory rows are no longer needed after this table.
        table.release?.();
      }
    }
  } finally {
    index.close();
  }
}

const ALLOWED_COLUMNS = new Map<string, ReadonlySet<string>>();
/** Mirror the server import allowlist: client columns plus JSON-only restore fields. */
function allowedColumnsFor(tbl: string): ReadonlySet<string> {
  let set = ALLOWED_COLUMNS.get(tbl);
  if (set !== undefined) return set;
  const hidden = new Set(['tenant_id', ...(EXPORT_HIDDEN_COLUMNS[tbl] ?? [])]);
  const keepJson = new Set(EXPORT_JSON_SERVER_COLUMNS[tbl] ?? []);
  set = new Set(
    ((TABLE_COLUMNS as Record<string, readonly string[]>)[tbl] ?? []).filter(
      (column) => !hidden.has(column) || keepJson.has(column),
    ),
  );
  ALLOWED_COLUMNS.set(tbl, set);
  return set;
}

const LOCAL_ONLY_SETS = new Map<string, ReadonlySet<string>>();
const NO_LOCAL_ONLY: ReadonlySet<string> = new Set();

function localOnlyFor(tbl: string | undefined): ReadonlySet<string> {
  if (tbl === undefined) return NO_LOCAL_ONLY;
  let set = LOCAL_ONLY_SETS.get(tbl);
  if (set === undefined) {
    set = new Set(LOCAL_ONLY_COLUMNS[tbl] ?? []);
    LOCAL_ONLY_SETS.set(tbl, set);
  }
  return set;
}

/**
 * Checks (and optionally writes) the scalar form of one export row. Passing a null
 * `out` validates without allocating the coerced object, which is what the pre-purge
 * pass over a large table needs.
 */
function importableInto(
  row: ExportRow,
  tbl: string | undefined,
  out: Record<string, string | number | null> | null,
): boolean {
  const localOnly = localOnlyFor(tbl);
  const allowed = tbl === undefined ? null : allowedColumnsFor(tbl);
  for (const key in row) {
    if (!Object.hasOwn(row, key)) continue;
    if (key === 'tenant_id' || localOnly.has(key)) continue;
    if (allowed !== null && !allowed.has(key)) return false;
    const value = row[key];
    if (value === null) {
      if (out !== null) out[key] = value;
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) return false;
      if (out !== null) out[key] = value;
      continue;
    }
    if (typeof value === 'string') {
      if (value.length > 4_000) return false;
      if (key === 'id' && (value.length === 0 || value.length > 64))
        return false;
      if (out !== null) out[key] = value;
      continue;
    }
    if (typeof value === 'boolean') {
      if (out !== null) out[key] = value ? 1 : 0;
      continue;
    }
    return false;
  }
  const values = out ?? row;
  if (
    typeof values.id !== 'string' ||
    values.id.length === 0 ||
    values.id.length > 64
  )
    return false;
  // Mirror the table-specific checks in `POST /admin/tenants/:id/import` so a
  // corrupted archive is rejected before the operator purges the live shop. The
  // pre-purge pass passes `out = null`, so read the raw scalar values there.
  if (tbl === 'staff') {
    if (values.pin_hash !== undefined || values.pin_salt !== undefined) {
      if (
        !isPinVerifierValid({
          pin_hash: values.pin_hash as string | undefined,
          pin_salt: values.pin_salt as string | undefined,
          pin_iterations: values.pin_iterations as number | undefined,
        })
      )
        return false;
    } else if (values.pin_iterations !== undefined) {
      if (
        !Number.isSafeInteger(values.pin_iterations) ||
        Number(values.pin_iterations) < 100_000 ||
        Number(values.pin_iterations) > 1_000_000
      )
        return false;
    }
  }
  if (
    tbl === 'shop' &&
    values.timezone !== undefined &&
    !isTimeZone(values.timezone)
  )
    return false;
  return true;
}

/** Coerce an export row into the scalars `POST …/import` accepts. */
export function importableRow(
  row: ExportRow,
  tbl?: string,
): Record<string, string | number | null> | null {
  const out: Record<string, string | number | null> = {};
  return importableInto(row, tbl, out) ? out : null;
}
