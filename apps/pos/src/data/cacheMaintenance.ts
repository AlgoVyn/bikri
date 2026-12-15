/**
 * Derived-cache maintenance (02 §3.2): once-a-day consistency sample and the owner's
 * Settings → Sync "Rebuild local data" action. Both record `cache_rebuilt` in the local
 * audit log when the shop is writable; a read-only/support till still repairs its caches
 * locally but cannot queue a synced audit row.
 */
import type { BikriDb } from '@bikri/db';
import { checkCaches, rebuildCaches } from './caches.ts';
import { auditLog, writeAction, writeScope } from './write.ts';

const DAY = 86_400_000;
export const CACHE_CHECK_KEY = 'local_cache_check_at';

export type CacheAuditContext = {
  deviceId?: string | null;
  staffId?: string | null;
  now?: number;
};

async function recordRebuilt(
  db: BikriDb,
  ctx: CacheAuditContext,
  now: number,
): Promise<void> {
  try {
    await writeAction(
      db,
      (w) =>
        auditLog(w, {
          action: 'cache_rebuilt',
          entity: 'device',
          entity_id: ctx.deviceId ?? 'device',
          before_json: null,
          after_json: null,
          device_id: ctx.deviceId ?? '',
          staff_id: ctx.staffId ?? '',
          created_at: now,
        }),
      {
        now,
        actor: ctx.staffId ?? null,
        tables: writeScope('audit_log'),
      },
    );
  } catch {
    // Read-only, support or a closing database: the local repair still succeeded.
  }
}

/** Runs the daily sample at most once per day; rebuilds + audits on mismatch. */
export async function checkCachesIfDue(
  db: BikriDb,
  ctx: CacheAuditContext = {},
): Promise<boolean | null> {
  const now = ctx.now ?? Date.now();
  const last = (await db.kv_runtime.get(CACHE_CHECK_KEY))?.value;
  if (typeof last === 'number' && now - last < DAY) return null;
  const ok = await checkCaches(db);
  if (!ok) await recordRebuilt(db, ctx, now);
  await db.kv_runtime.put({ key: CACHE_CHECK_KEY, value: now });
  return ok;
}

/** Settings → Sync: after pushing waiting ops, recompute both caches from local rows. */
export async function rebuildLocalData(
  db: BikriDb,
  ctx: CacheAuditContext = {},
): Promise<void> {
  await rebuildCaches(db);
  await recordRebuilt(db, ctx, ctx.now ?? Date.now());
}
