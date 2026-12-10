/** Device enrolment and "Leave this shop" (screens/02, 05 §2, D-073). */
import { APP_VERSION } from '@bikri/core';
import { type BikriDb, clearTenantDb, openTenantDb } from '@bikri/db';
import { clearSoldCache, clearWarmCatalogue } from '../state/catalogue.ts';
import { resetListFilters } from '../state/listFilters.ts';
import { request } from '../sync/client.ts';
import { applyStatus, type StatusPayload } from '../sync/status.ts';
import { closeDb, getDb } from './db.ts';
import { clearTenantFiles } from './fileCache.ts';
import type { DeviceInfo, TenantInfo } from './localTenant.ts';
import { clearSearchCache } from './search.ts';
import { activeTenantId, setActiveTenantId } from './tenant.ts';

export type EnrolResponse = {
  tenant: { id: string; display_name: string };
  device: {
    id: string;
    name: string;
    branch_id: string;
    device_code: string;
    is_admin: boolean;
    kind: 'till' | 'support';
    last_invoice_seq: number;
    last_quote_seq: number;
  };
  token: string;
  shop_setup_completed: boolean;
} & StatusPayload;

/** `abcd-efgh`, `ABCD EFGH` → `ABCDEFGH` (the generator never uses 0 O 1 I L U). */
export function normaliseCodeInput(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .slice(0, 8);
}

export const CODE_RE = /^[2-9A-HJKMNP-TV-Z]{8}$/;

/**
 * Set by `enrolDevice`, cleared only when the enrolment's first snapshot completes
 * (SYNC-H4). While set the app gate stays on the enrol screen and `SyncEngine.start`
 * refuses to run, so two downloads never race on a freshly cleared database.
 */
export const INITIAL_SYNC_PENDING_KEY = 'initial_sync_pending';

/** The first snapshot finished: let the gate open the app on the next reload. */
export async function finishInitialSync(db: BikriDb): Promise<void> {
  await db.kv.delete(INITIAL_SYNC_PENDING_KEY);
}

export function formatCode(code: string): string {
  const c = normaliseCodeInput(code);
  return c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

/** "Chrome on Windows" from the user agent (screens/02 default device name). */
export function defaultDeviceName(
  ua = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): string {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad/.test(ua)
        ? 'iOS'
        : /Mac OS X/.test(ua)
          ? 'Mac'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}

/** Exchanges a code for a device token and stores everything in the new tenant database. */
export async function enrolDevice(
  code: string,
  deviceName: string,
): Promise<{ db: BikriDb; res: EnrolResponse }> {
  const previousTenant = activeTenantId();
  if (previousTenant) {
    // getDb() opens the active shop; never delete it while changes are waiting.
    const current = getDb();
    const count = await unexportedOps(current);
    if (count > 0) throw new UnsyncedOpsError(count);
    const files = await pendingFileCount(current);
    if (files > 0) throw new PendingFilesError(files);
  }
  const res = await request<EnrolResponse>('/devices/enrol', {
    method: 'POST',
    json: {
      code: normaliseCodeInput(code),
      user_agent: (typeof navigator === 'undefined'
        ? ''
        : navigator.userAgent
      ).slice(0, 400),
      device_name: deviceName.trim().slice(0, 40) || undefined,
      app_version: APP_VERSION,
    },
  });
  closeDb();
  resetListFilters();
  clearSearchCache();
  clearSoldCache();
  clearWarmCatalogue();
  // A fresh device starts from a fresh database (a revoked device's old data was exported first).
  // Clear instead of delete: indexedDB.deleteDatabase waits forever while another tab holds
  // the database, and a shared tablet must not strand a consumed one-time code.
  await clearTenantDb(res.tenant.id);
  const db = openTenantDb(res.tenant.id);
  // Persist the token before any destructive work on the previous shop. The code is
  // single-use, so losing this write would orphan the device.
  await db.kv.bulkPut([
    { key: 'device_token', value: res.token },
    {
      key: 'device',
      value: {
        id: res.device.id,
        name: res.device.name,
        code: res.device.device_code,
        branch_id: res.device.branch_id,
        is_admin: res.device.is_admin,
      } satisfies DeviceInfo,
    },
    { key: 'device_kind', value: res.device.kind },
    {
      key: 'tenant',
      value: {
        id: res.tenant.id,
        display_name: res.tenant.display_name,
      } satisfies TenantInfo,
    },
    { key: 'invoice_seq', value: res.device.last_invoice_seq },
    { key: 'quote_seq', value: res.device.last_quote_seq },
    { key: 'pull_cursor', value: 0 },
    // The gate and the sync engine stay out of the way until the first snapshot has
    // finished (SYNC-H4): otherwise the new token flips the gate out of `enrol` mid-download,
    // unmounting the progress screen and starting a competing engine on a partial database.
    { key: INITIAL_SYNC_PENDING_KEY, value: true },
    // The server tells a fresh device whether this shop is already live. Keep it even
    // if the first snapshot is interrupted, so the gate resumes the download instead
    // of showing the setup wizard for an existing shop.
    { key: 'shop_setup_completed', value: res.shop_setup_completed },
    { key: 'enrolled_at', value: Date.now() },
  ]);
  await clearTenantFiles(res.tenant.id).catch(() => undefined);
  await applyStatus(db, res);
  setActiveTenantId(res.tenant.id);
  // The new token is safe; now drop the previous shop's local copy. Clearing (not
  // deleting) cannot hang on a second tab and leaves no sales/customers/PIN hashes.
  if (previousTenant && previousTenant !== res.tenant.id) {
    await clearTenantDb(previousTenant).catch(() => undefined);
    await clearTenantFiles(previousTenant);
  }
  try {
    await navigator.storage?.persist?.();
  } catch {
    /* best effort */
  }
  return { db, res };
}

export class UnsyncedOpsError extends Error {
  readonly count: number;
  constructor(count: number) {
    super(`${count} changes are not synced`);
    this.name = 'UnsyncedOpsError';
    this.count = count;
  }
}

/** Photos/logos still waiting for upload; deleting the shop DB would lose them. */
export class PendingFilesError extends Error {
  readonly count: number;
  constructor(count: number) {
    super(`${count} files are not uploaded`);
    this.name = 'PendingFilesError';
    this.count = count;
  }
}

export async function pendingFileCount(db: BikriDb): Promise<number> {
  const pending = await db.file_queue.where('status').equals('pending').count();
  const failed = await db.file_queue.where('status').equals('failed').count();
  const uploading = await db.file_queue
    .where('status')
    .equals('uploading')
    .count();
  return pending + failed + uploading;
}

export type UnsyncedSnapshot = { seq: number; fingerprint: string };

/** Unsynced ops file (03 §8). */
export async function unsyncedExport(db: BikriDb, now = Date.now()) {
  const device = (await db.kv.get('device'))?.value as DeviceInfo | undefined;
  const ops = await db.outbox.orderBy('seq').toArray();
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return {
    filename: `bikri-unsynced-${device?.code ?? 'X'}-${stamp}.json`,
    snapshot: {
      seq: ops.at(-1)?.seq ?? 0,
      fingerprint: await outboxFingerprint(ops),
    } satisfies UnsyncedSnapshot,
    data: {
      format: 'bikri-unsynced',
      version: 2,
      tenant_id: db.tenantId,
      device_id: device?.id ?? '',
      exported_at: now,
      ops: ops.map(
        ({ seq: _seq, status: _s, attempts: _a, last_error: _e, ...op }) => op,
      ),
    },
  };
}

async function outboxFingerprint(
  ops: readonly { seq?: number; op_id: string; row?: unknown }[],
): Promise<string> {
  const text = ops
    .map(
      ({ seq, op_id, row }) => `${seq ?? ''}:${op_id}:${JSON.stringify(row)}`,
    )
    .join('\n');
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/** Marks the exact snapshot the user downloaded; returns false if the outbox moved. */
export async function markUnsyncedExported(
  db: BikriDb,
  snapshot: UnsyncedSnapshot,
  now = Date.now(),
): Promise<boolean> {
  const ops = await db.outbox.orderBy('seq').toArray();
  const current = {
    seq: ops.at(-1)?.seq ?? 0,
    fingerprint: await outboxFingerprint(ops),
  };
  if (
    current.seq !== snapshot.seq ||
    current.fingerprint !== snapshot.fingerprint
  )
    return false;
  await db.kv.put({
    key: 'unsynced_exported',
    value: { at: now, seq: current.seq, fingerprint: current.fingerprint },
  });
  return true;
}

/** Leave this shop: blocked while ops are unsynced unless they were exported (screens/17 This device). */
export async function unexportedOps(db: BikriDb): Promise<number> {
  const count = await db.outbox.count();
  if (count === 0) return 0;
  const exported = (await db.kv.get('unsynced_exported'))?.value as
    | { seq: number; fingerprint?: string }
    | undefined;
  if (!exported) return count;
  const last = await db.outbox.orderBy('seq').last();
  if ((last?.seq ?? 0) > exported.seq) return count;
  // A coalesced edit changes the last row without changing its sequence.
  if (exported.fingerprint !== undefined)
    return (await outboxFingerprint(
      await db.outbox.orderBy('seq').toArray(),
    )) === exported.fingerprint
      ? 0
      : count;
  return 0;
}

export async function leaveShop(db: BikriDb): Promise<void> {
  const count = await unexportedOps(db);
  if (count > 0) throw new UnsyncedOpsError(count);
  const files = await pendingFileCount(db);
  if (files > 0) throw new PendingFilesError(files);
  const id = db.tenantId;
  db.close();
  closeDb();
  resetListFilters();
  clearSearchCache();
  clearSoldCache();
  clearWarmCatalogue();
  // Broadcast first so other tabs reload away from this shop and close their DB,
  // then clear instead of waiting forever on deleteDatabase.
  if (activeTenantId() === id) setActiveTenantId(null);
  await clearTenantDb(id);
  await clearTenantFiles(id);
}
