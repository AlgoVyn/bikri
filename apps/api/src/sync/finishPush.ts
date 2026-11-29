import type { TenantDb } from '../db/tenantDb.ts';
import { takeRowsRead } from '../platform/readCounter.ts';
import { usageStatement } from '../platform/tenants.ts';
import type { TenantRow } from '../types.ts';
import type { ApplyOutcome } from './applyOpsShared.ts';

/** Close a push/import batch: usage, latest seq and any caller statements in one call. */
export async function finishPush(
  db: TenantDb,
  env: Env,
  tenant: TenantRow,
  outcome: Pick<ApplyOutcome, 'tail' | 'rowsWritten' | 'rowsRead'>,
  now: number,
  prefix: D1PreparedStatement[] = [],
): Promise<number> {
  const results = await db.batch([
    ...prefix,
    ...outcome.tail,
    usageStatement(env, tenant.id, now, {
      pushes: 1,
      rows_written: outcome.rowsWritten,
      rows_read: outcome.rowsRead + takeRowsRead(tenant.id),
    }),
    db.prepare('SELECT MAX(seq) AS seq FROM change_log WHERE tenant_id = ?1'),
  ]);
  return (
    (results.at(-1)?.results?.[0] as { seq?: number | null } | undefined)
      ?.seq ?? tenant.change_log_floor
  );
}
