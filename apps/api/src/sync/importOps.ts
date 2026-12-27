/** Unsynced-ops import for a revoked device (03 §8; 04 §3.7–3.8). */
import type { TenantDb } from '../db/tenantDb.ts';
import { ApiError } from '../errors.ts';
import { usageTodayStatement } from '../platform/tenants.ts';
import { assertQuota, readOnlyEligible } from '../routes/sync.ts';
import type { DeviceRow, TenantRow } from '../types.ts';
import { applyOps, CallBudget } from './applyOps.ts';
import { finishPush } from './finishPush.ts';
import type { PushOp } from './opSchema.ts';
import { supportPayload, tenantStatusPayload } from './status.ts';

export async function importOps(
  env: Env,
  db: TenantDb,
  tenant: TenantRow,
  deviceId: string,
  ops: PushOp[],
  now: number,
  options: { rejectEmptyReadOnly?: boolean } = {},
) {
  const budget = new CallBudget();
  budget.take(3);
  // The device and today's usage are independent: one batch replaces two round trips.
  const [deviceRow, usageRow] = await db.batch([
    db.prepare(
      'SELECT * FROM devices WHERE tenant_id = ?1 AND id = ?2',
      deviceId,
    ),
    usageTodayStatement(env, tenant.id, now),
  ]);
  const device = (deviceRow?.results?.[0] as DeviceRow | undefined) ?? null;
  if (!device)
    throw new ApiError('NOT_FOUND', 404, 'No such device in this shop');
  if (device.revoked_at === null)
    throw new ApiError(
      'FORBIDDEN',
      403,
      'Only a revoked device’s ops can be imported',
    );
  if (device.kind === 'support')
    throw new ApiError(
      'FORBIDDEN',
      403,
      'Support access is view-only; its ops cannot be imported',
    );
  const usage = (usageRow?.results?.[0] as
    | { rows_written: number }
    | undefined) ?? { rows_written: 0 };
  const eligible =
    tenant.status === 'read_only' && tenant.status_changed_at !== null
      ? readOnlyEligible(
          ops,
          device.read_only_seen_at,
          tenant.status_changed_at,
          now,
        )
      : ops;
  if (
    tenant.status === 'read_only' &&
    tenant.status_changed_at !== null &&
    eligible.length === 0 &&
    options.rejectEmptyReadOnly
  )
    throw new ApiError('TENANT_READ_ONLY', 403, 'This shop is read-only', {
      since: tenant.status_changed_at,
    });
  assertQuota(tenant, usage, now);
  const outcome =
    eligible.length > 0
      ? await applyOps(
          {
            db,
            tenant,
            device,
            now,
            budget,
            deviceSeenAt: Number(device.last_seen_at ?? 0),
            devicePrevSeenAt: Number(device.prev_seen_at ?? 0),
          },
          eligible,
        )
      : { results: [], rowsWritten: 0, rowsRead: 0, tail: [] };
  // The usage row and the latest seq close in one batch instead of two round trips.
  return {
    results: outcome.results,
    server_time: now,
    latest_seq: await finishPush(db, env, tenant, outcome, now),
    tenant_status: tenantStatusPayload(tenant),
    support: supportPayload(tenant, now),
  };
}
