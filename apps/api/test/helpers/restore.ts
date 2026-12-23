import { env } from 'cloudflare:workers';
import { SYNC_IMPORT_ORDER } from '@bikri/core';
import { api, json, type Shop } from './fixtures.ts';

export const RESTORE_CHUNK = 250;
export const RESTORE_TABLES = SYNC_IMPORT_ORDER.filter(
  (tbl) => tbl !== 'audit_log',
);

type Row = Record<string, unknown>;

function movementRank(row: Row): number {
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

function orderSelfRefs(rows: readonly Row[], column: string): Row[] {
  const byId = new Map<string, Row>();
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
    const raw = row?.[column];
    const parent =
      raw === null || raw === undefined || raw === '' ? null : String(raw);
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
  const ready = ids.filter((id) => (indegree.get(id) ?? 0) === 0).sort();
  const out: Row[] = [];
  const emitted = new Set<string>();
  while (ready.length > 0) {
    const id = ready.shift() ?? '';
    const row = byId.get(id);
    if (row === undefined) continue;
    out.push(row);
    emitted.add(id);
    for (const child of children.get(id) ?? []) {
      const next = (indegree.get(child) ?? 1) - 1;
      indegree.set(child, next);
      if (next === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }
  if (out.length < ids.length) {
    for (const id of ids
      .filter((id) => !emitted.has(id))
      .sort((left, right) => left.localeCompare(right))) {
      const row = byId.get(id);
      if (row !== undefined) out.push(row);
    }
  }
  return out;
}

/** Mirrors apps/pos/src/admin/restore.ts orderRestoreRows for the Worker restore test. */
export function orderRowsForRestore(tbl: string, rows: readonly Row[]): Row[] {
  if (tbl === 'stock_movements')
    return [...rows].sort((left, right) => {
      const rank = movementRank(left) - movementRank(right);
      if (rank !== 0) return rank;
      return String(left.id ?? '').localeCompare(String(right.id ?? ''));
    });
  if (tbl === 'sales') return orderSelfRefs(rows, 'replaces_sale_id');
  if (tbl === 'expenses') return orderSelfRefs(rows, 'reverses_id');
  return [...rows];
}

export async function insertD1Rows(
  tenantId: string,
  tbl: string,
  rows: readonly Row[],
): Promise<void> {
  for (let index = 0; index < rows.length; index += 200) {
    const chunk = rows.slice(index, index + 200);
    const stmts = chunk.map((row) => {
      const cols = Object.keys(row).filter((key) => key !== 'tenant_id');
      const sql = `INSERT INTO ${tbl} (tenant_id${cols.map((col) => `, ${col}`).join('')}) VALUES (?1${cols.map((_, i) => `, ?${i + 2}`).join('')})`;
      return env.DB.prepare(sql).bind(
        tenantId,
        ...cols.map((col) => row[col] as string | number | null),
      );
    });
    await env.DB.batch(stmts);
  }
}

export async function snapshotTenantRows(
  shop: Shop,
  tables: readonly string[] = RESTORE_TABLES,
): Promise<{
  exportedAt: number;
  snapshotSeq: number;
  rows: Record<string, Row[]>;
}> {
  const start = await json<{ exported_at: number; snapshot_seq: number }>(
    await api(`/admin/tenants/${shop.tenantId}/export`),
  );
  const rows: Record<string, Row[]> = {};
  for (const tbl of tables) {
    const collected: Row[] = [];
    let after = '';
    for (;;) {
      const res = await api(
        `/admin/tenants/${shop.tenantId}/export?tbl=${encodeURIComponent(tbl)}&after=${encodeURIComponent(after)}&limit=1000&before=${start.exported_at}&snapshot_seq=${start.snapshot_seq}`,
      );
      if (res.status !== 200)
        throw new Error(`export ${tbl}: ${res.status} ${await res.text()}`);
      const page = await json<{
        rows: Row[];
        has_more: boolean;
        next_after: string;
      }>(res);
      collected.push(...page.rows);
      if (!page.has_more) break;
      after = page.next_after;
    }
    rows[tbl] = collected;
  }
  return {
    exportedAt: start.exported_at,
    snapshotSeq: start.snapshot_seq,
    rows,
  };
}

export async function restoreTenantRows(
  shop: Shop,
  snapshot: { exportedAt: number; rows: Record<string, Row[]> },
  options: { reason?: string; tables?: readonly string[] } = {},
): Promise<void> {
  const reason = options.reason ?? 'restore integration test';
  const on = await api(`/admin/tenants/${shop.tenantId}/maintenance`, {
    method: 'POST',
    json: { on: true, reason },
  });
  if (on.status !== 200)
    throw new Error(`maintenance on: ${on.status} ${await on.text()}`);
  let remaining = 1;
  for (let guard = 0; guard < 20 && remaining > 0; guard += 1) {
    const res = await api(`/admin/tenants/${shop.tenantId}/purge`, {
      method: 'POST',
      json: {},
    });
    if (res.status !== 200)
      throw new Error(`purge: ${res.status} ${await res.text()}`);
    remaining = (await json<{ remaining: number }>(res)).remaining;
  }
  if (remaining > 0) throw new Error('purge did not finish');
  const tables = options.tables ?? RESTORE_TABLES;
  for (const tbl of tables) {
    const ordered = orderRowsForRestore(tbl, snapshot.rows[tbl] ?? []);
    for (let at = 0; at < ordered.length; at += RESTORE_CHUNK) {
      const rows = ordered.slice(at, at + RESTORE_CHUNK);
      const res = await api(`/admin/tenants/${shop.tenantId}/import`, {
        method: 'POST',
        json: { tbl, rows, reason },
      });
      if (res.status !== 200)
        throw new Error(
          `import ${tbl} rows ${at}-${at + rows.length}: ${res.status} ${await res.text()}`,
        );
    }
  }
  const epoch = await api(`/admin/tenants/${shop.tenantId}/restore-epoch`, {
    method: 'POST',
    json: { restore_point_at: snapshot.exportedAt, reason },
  });
  if (epoch.status !== 200)
    throw new Error(`restore-epoch: ${epoch.status} ${await epoch.text()}`);
  const off = await api(`/admin/tenants/${shop.tenantId}/maintenance`, {
    method: 'POST',
    json: { on: false, reason },
  });
  if (off.status !== 200)
    throw new Error(`maintenance off: ${off.status} ${await off.text()}`);
}
