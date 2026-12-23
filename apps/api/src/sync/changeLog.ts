import type { D1Table } from '@bikri/db/tables';
import type { SqlValue, TenantDb } from '../db/tenantDb.ts';
import { rowJsonExpr } from './tables.ts';

/**
 * Appends a `change_log` row with the row **as stored** (03 §4.1 step 4), built inside the same
 * batch so it sees the write before it.
 */
export function changeLogStatement(
  db: TenantDb,
  tbl: D1Table,
  rowId: string,
  op: 'upsert' | 'delete',
  deviceId: string | null,
  at: number,
  onlyIfChanged = false,
): D1PreparedStatement {
  const params: SqlValue[] = [tbl, op, deviceId, at, rowId];
  const guard = onlyIfChanged ? ' AND changes() = 1' : '';
  return db.prepare(
    `INSERT INTO change_log (tenant_id, tbl, row_id, op, row_json, device_id, at) SELECT ?1, ?2, id, ?3, ${rowJsonExpr(tbl)}, ?4, ?5 FROM ${tbl} WHERE tenant_id = ?1 AND id = ?6${guard}`,
    ...params,
  );
}

/** Highest change_log seq of the tenant, or its prune floor when it has no rows. */
export async function latestSeq(db: TenantDb, floor: number): Promise<number> {
  const row = await db.first<{ seq: number | null }>(
    'SELECT MAX(seq) AS seq FROM change_log WHERE tenant_id = ?1',
  );
  return row?.seq ?? floor;
}

/** Highest change_log seq excluding audit-only rows (export start audits do not mutate data). */
export async function latestDataSeq(
  db: TenantDb,
  floor: number,
): Promise<number> {
  const row = await db.first<{ seq: number | null }>(
    "SELECT MAX(seq) AS seq FROM change_log WHERE tenant_id = ?1 AND tbl <> 'audit_log'",
  );
  return row?.seq ?? floor;
}

/** Latest non-audit change_log row, used to bound an owner export restart idempotently. */
export async function latestDataChange(
  db: TenantDb,
  floor: number,
): Promise<{ seq: number; at: number }> {
  const row = await db.first<{ seq: number | null; at: number | null }>(
    "SELECT seq, at FROM change_log WHERE tenant_id = ?1 AND tbl <> 'audit_log' ORDER BY seq DESC LIMIT 1",
  );
  return {
    seq: Number(row?.seq ?? floor),
    at: Number(row?.at ?? 0),
  };
}
