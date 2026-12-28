import { addDays, businessDate } from '@bikri/core';
import type { BikriDb, PartyType, SyncedRow } from '@bikri/db';
import { loadCatalogueMaster, loadStockLevels } from '../state/catalogue.ts';
import { heldExpiringCount } from './cart.ts';
import { readDataRevision } from './exportRevision.ts';
import { unresolvedFailedCount } from './printJobs.ts';

export type AttentionItem =
  | { kind: 'low_stock'; count: number }
  | { kind: 'promises_due'; count: number }
  | { kind: 'over_limit'; count: number }
  | { kind: 'failed_prints'; count: number }
  | { kind: 'conflicts'; count: number }
  | { kind: 'held_expiring'; count: number }
  | { kind: 'day_not_closed'; dates: string[] }
  | { kind: 'post_close_sales'; dates: string[] }
  | { kind: 'sync_stale'; days: number; severe: boolean }
  | { kind: 'sync_pending_old'; since: number }
  | { kind: 'clock_wrong' };

const DAY = 86_400_000;
export const CLOCK_WARN_MS = 5 * 60_000;

/** Sync warnings for an enrolled till (03 §4.4, §6, §7; T-037). */
export async function syncAttention(
  db: BikriDb,
  now = Date.now(),
): Promise<AttentionItem[]> {
  const kv = async <T>(key: string) =>
    (await db.kv.get(key))?.value as T | undefined;
  const runtimeKv = async <T>(key: string) =>
    (await db.kv_runtime.get(key))?.value as T | undefined;
  if (!(await kv<string>('device_token'))) return [];
  const items: AttentionItem[] = [];
  const skew = (await runtimeKv<number>('clock_skew_ms')) ?? 0;
  if (Math.abs(skew) > CLOCK_WARN_MS) items.push({ kind: 'clock_wrong' });
  // The stale warning is about received updates. A push-only cycle also stamps
  // last_sync_at, so use the last successful pull/snapshot instead.
  const last =
    (await runtimeKv<number>('last_pull_at')) ??
    (await runtimeKv<number>('last_sync_at')) ??
    (await kv<number>('enrolled_at'));
  if (last !== undefined) {
    const days = Math.floor((now - last) / DAY);
    if (days >= 7) items.push({ kind: 'sync_stale', days, severe: days >= 25 });
  }
  const oldest = await db.outbox.where('status').equals('pending').first();
  if (oldest && now - oldest.created_at > DAY)
    items.push({ kind: 'sync_pending_old', since: oldest.created_at });
  return items;
}

/** Tracked products that are low (at/below alert) or out of stock (screens/04 AC 4). */
export async function lowStockCount(db: BikriDb): Promise<number> {
  const [master, levels] = await Promise.all([
    loadCatalogueMaster(db),
    loadStockLevels(db),
  ]);
  let count = 0;
  for (const p of master.products) {
    if (p.deleted_at || p.track_stock !== 1) continue;
    const min = Number(p.min_stock_milli ?? 0);
    const level = levels.get(p.id) ?? 0;
    if (level <= 0 || (min > 0 && level <= min)) count += 1;
  }
  return count;
}

type AttentionOptions = {
  today: string;
  yesterday: string;
  deviceId: string;
  isOwner: boolean;
  now?: number;
  timeZone?: string;
};

type Wants = (...tables: string[]) => boolean;

type AttentionBaseCache = { key: string; items: AttentionItem[] };
const attentionBaseCache = new WeakMap<BikriDb, AttentionBaseCache>();

function combineAttention(
  sync: readonly AttentionItem[],
  base: readonly AttentionItem[],
  failedPrints: AttentionItem | null,
  held: AttentionItem | null,
): AttentionItem[] {
  const beforeFailed = base.filter(
    (item) =>
      item.kind !== 'conflicts' &&
      item.kind !== 'day_not_closed' &&
      item.kind !== 'post_close_sales',
  );
  const conflicts = base.filter((item) => item.kind === 'conflicts');
  const afterHeld = base.filter(
    (item) =>
      item.kind === 'day_not_closed' || item.kind === 'post_close_sales',
  );
  return [
    ...sync,
    ...beforeFailed,
    ...(failedPrints === null ? [] : [failedPrints]),
    ...conflicts,
    ...(held === null ? [] : [held]),
    ...afterHeld,
  ].slice(0, 5);
}

async function baseAttentionItems(
  db: BikriDb,
  opts: AttentionOptions,
  lastClose: SyncedRow | null,
  timeZone: string,
  wants: Wants,
): Promise<AttentionItem[]> {
  const items: AttentionItem[] = [];
  if (wants('products', 'stock_levels')) {
    const low = await lowStockCount(db);
    if (low > 0) items.push({ kind: 'low_stock', count: low });
  }
  if (wants('promises')) {
    const promises = await db.promises
      .where('[status+promised_on]')
      .equals(['open', opts.today])
      .filter((p) => !p.deleted_at)
      .count();
    if (promises > 0) items.push({ kind: 'promises_due', count: promises });
  }
  if (wants('customers', 'party_balances')) {
    const customers = (
      await db.customers.where('credit_limit').above(-Infinity).toArray()
    ).filter((c) => !c.deleted_at);
    const balances = await db.party_balances.bulkGet(
      customers.map((c) => ['customer', c.id] as [PartyType, string]),
    );
    const over = balances.reduce(
      (count, balance, index) =>
        (balance?.balance ?? 0) > Number(customers[index]?.credit_limit ?? 0)
          ? count + 1
          : count,
      0,
    );
    if (over > 0) items.push({ kind: 'over_limit', count: over });
  }
  if (opts.isOwner && wants('sync_conflicts')) {
    const conflicts = await db.sync_conflicts
      .where('resolution')
      .equals('needs_owner')
      .count();
    if (conflicts > 0) items.push({ kind: 'conflicts', count: conflicts });
  }
  if (wants('sales', 'day_closes', 'devices')) {
    const lastCloseDate = lastClose
      ? typeof lastClose.business_date === 'string' &&
        lastClose.business_date !== ''
        ? lastClose.business_date
        : businessDate(Number(lastClose.period_end), timeZone)
      : null;
    let fromDate = '0000-01-01';
    if (lastCloseDate !== null) {
      // The day of the last close is closed; sales recorded after it on that same
      // business date are post-close activity for the next period, not an unclosed day.
      fromDate = addDays(lastCloseDate, 1);
    } else {
      const device = await db.devices.get(opts.deviceId);
      if (device && Number(device.created_at) > 0) {
        fromDate = businessDate(Number(device.created_at), timeZone);
      }
    }
    const dates: string[] = [];
    if (fromDate <= opts.yesterday) {
      // Date-hopping probe: find the earliest open bill after the cursor, then jump
      // to the next business date. Reads at most one row per unclosed day instead of
      // materialising every open sale (up to 20k rows after weeks without a close).
      let cursor = fromDate;
      while (cursor <= opts.yesterday) {
        const found = await db.sales
          .where('[device_id+business_date]')
          .between(
            [opts.deviceId, cursor],
            [opts.deviceId, opts.yesterday],
            true,
            true,
          )
          .filter(
            (sale) =>
              sale.status !== 'void' &&
              (!lastClose ||
                Number(sale.created_at) > Number(lastClose.period_end)),
          )
          .first();
        if (found === undefined) break;
        const foundDate = String(found.business_date);
        dates.push(foundDate);
        const next = addDays(foundDate, 1);
        if (next <= cursor) break;
        cursor = next;
      }
    }
    if (dates.length > 0) items.push({ kind: 'day_not_closed', dates });
    if (lastClose && lastCloseDate !== null) {
      // Recording-date grouping matches the Day close breakdown: activity recorded
      // after the close on an already-closed business date is shown under the same
      // explicit post-close label on both screens.
      const postClose = (
        await db.sales
          .where('[device_id+created_at]')
          .between(
            [opts.deviceId, Number(lastClose.period_end)],
            [opts.deviceId, Number(lastClose.period_end) + 2 * DAY],
            false,
            true,
          )
          .toArray()
      ).filter(
        (sale) =>
          sale.status !== 'void' &&
          businessDate(Number(sale.created_at), timeZone) <= lastCloseDate,
      );
      const postDates = [
        ...new Set(
          postClose.map((sale) =>
            businessDate(Number(sale.created_at), timeZone),
          ),
        ),
      ].sort();
      if (postDates.length > 0)
        items.push({ kind: 'post_close_sales', dates: postDates });
    }
  }
  return items;
}

async function failedPrintAttention(
  db: BikriDb,
): Promise<AttentionItem | null> {
  const failed = await unresolvedFailedCount(db);
  return failed > 0 ? { kind: 'failed_prints', count: failed } : null;
}

async function heldAttention(
  db: BikriDb,
  now: number | undefined,
): Promise<AttentionItem | null> {
  const held = await heldExpiringCount(db, now);
  return held > 0 ? { kind: 'held_expiring', count: held } : null;
}

async function latestCloseFor(
  db: BikriDb,
  deviceId: string,
): Promise<SyncedRow | null> {
  const last = await db.day_closes
    .where('[device_id+period_end]')
    .between([deviceId, 0], [deviceId, Number.MAX_SAFE_INTEGER])
    .last();
  return last ?? null;
}

/** screens/04 attention list, at most 5 items, in the spec's order. */
export async function attentionItems(
  db: BikriDb,
  opts: AttentionOptions,
  /** Tables changed by the write that triggered the refresh; undefined = all. */
  changed?: ReadonlySet<string>,
): Promise<AttentionItem[]> {
  const wants: Wants = (...tables) =>
    changed === undefined || tables.some((table) => changed.has(table));
  const timeZone = opts.timeZone ?? 'Asia/Karachi';
  const needsClose = wants('sales', 'day_closes', 'devices');
  const lastClose = needsClose ? await latestCloseFor(db, opts.deviceId) : null;
  if (changed !== undefined) {
    const sync = wants('outbox', 'kv') ? await syncAttention(db, opts.now) : [];
    const base = await baseAttentionItems(db, opts, lastClose, timeZone, wants);
    const failed = wants('print_jobs') ? await failedPrintAttention(db) : null;
    const held = wants('held_bills') ? await heldAttention(db, opts.now) : null;
    return combineAttention(sync, base, failed, held);
  }
  const revision = await readDataRevision(db);
  const key = JSON.stringify({
    tenant: db.tenantId,
    deviceId: opts.deviceId,
    isOwner: opts.isOwner,
    today: opts.today,
    yesterday: opts.yesterday,
    timeZone,
    revision,
    lastClose: lastClose
      ? [
          String(lastClose.id),
          Number(lastClose.period_end ?? 0),
          String(lastClose.business_date ?? ''),
        ]
      : null,
  });
  let cached = attentionBaseCache.get(db);
  if (cached?.key !== key) {
    cached = {
      key,
      items: await baseAttentionItems(
        db,
        opts,
        lastClose,
        timeZone,
        () => true,
      ),
    };
    attentionBaseCache.set(db, cached);
  }
  // Sync warnings, failed prints and held-bill expiry are cheap and can change
  // without a data write; recompute them even on a cache hit so a 24-hour threshold,
  // print completion/retry, or sync-stale day advances on the next refresh.
  const [sync, failed, held] = await Promise.all([
    syncAttention(db, opts.now),
    failedPrintAttention(db),
    heldAttention(db, opts.now),
  ]);
  return combineAttention(sync, cached.items, failed, held);
}

export type RecentBill = { sale: SyncedRow; methods: string[] };

/** Last 5 bills of the shop, newest first, with their payment methods. */
export async function recentBills(
  db: BikriDb,
  limit = 5,
): Promise<RecentBill[]> {
  // Shop-wide, newest first. Fetch a small window from the created_at index,
  // then sort by the invoice sequence too: two tills (or two quick bills) can
  // share a timestamp, and the higher sequence is the later bill.
  const window = await db.sales
    .orderBy('created_at')
    .reverse()
    .limit(50)
    .toArray();
  const sales = window
    .sort(
      (a, b) =>
        Number(b.created_at) - Number(a.created_at) ||
        Number(b.invoice_seq) - Number(a.invoice_seq) ||
        String(b.id).localeCompare(String(a.id)),
    )
    .slice(0, limit);
  const out: RecentBill[] = [];
  const payments = await Promise.all(
    sales.map((sale) => db.payments.where('sale_id').equals(sale.id).toArray()),
  );
  for (const [index, sale] of sales.entries()) {
    const pays = payments[index] ?? [];
    const methods = [
      ...new Set(
        pays.filter((p) => p.direction === 'in').map((p) => String(p.method)),
      ),
    ];
    if (Number(sale.udhaar_amount) > 0) methods.push('udhaar');
    out.push({ sale, methods });
  }
  return out;
}

/** A small starter catalogue for a brand-new shop (Home onboarding, D-151). */
export async function addSampleProducts(
  db: BikriDb,
  staffId: string,
): Promise<number> {
  // Keep the sample catalogue's dependency on the full product repository in its
  // own lazy chunk; importing it directly from home.ts made the dynamic import
  // ineffective because other screens already import catalog.ts statically.
  const { addSampleProducts: run } = await import('./homeSamples.ts');
  return run(db, staffId);
}
