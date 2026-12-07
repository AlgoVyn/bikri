import type { BikriDb, PartyType, SyncedRow } from '@bikri/db';
import { loadCatalogueMaster, loadStockLevels } from '../state/catalogue.ts';
import { heldExpiringCount } from './cart.ts';
import { unresolvedFailedCount } from './printJobs.ts';

export type AttentionItem =
  | { kind: 'low_stock'; count: number }
  | { kind: 'promises_due'; count: number }
  | { kind: 'over_limit'; count: number }
  | { kind: 'failed_prints'; count: number }
  | { kind: 'conflicts'; count: number }
  | { kind: 'held_expiring'; count: number }
  | { kind: 'day_not_closed'; date: string }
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

/** Products with track_stock = 1 at or below their low-stock alert (min 0 = off; screens/04 AC 4). */
export async function lowStockCount(db: BikriDb): Promise<number> {
  const [master, levels] = await Promise.all([
    loadCatalogueMaster(db),
    loadStockLevels(db),
  ]);
  let count = 0;
  for (const p of master.products) {
    if (p.deleted_at || p.track_stock !== 1) continue;
    const min = Number(p.min_stock_milli ?? 0);
    if (min <= 0) continue;
    const level = levels.get(p.id) ?? 0;
    if (level <= min) count += 1;
  }
  return count;
}

/** screens/04 attention list, at most 5 items, in the spec's order. */
export async function attentionItems(
  db: BikriDb,
  opts: {
    today: string;
    yesterday: string;
    deviceId: string;
    isOwner: boolean;
    now?: number;
  },
  /** Tables changed by the write that triggered the refresh; undefined = all. */
  changed?: ReadonlySet<string>,
): Promise<AttentionItem[]> {
  const wants = (...tables: string[]) =>
    changed === undefined || tables.some((table) => changed.has(table));
  const items: AttentionItem[] = wants('outbox', 'kv')
    ? await syncAttention(db, opts.now)
    : [];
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
  if (wants('print_jobs')) {
    const failed = await unresolvedFailedCount(db);
    if (failed > 0) items.push({ kind: 'failed_prints', count: failed });
  }
  if (opts.isOwner && wants('sync_conflicts')) {
    const conflicts = await db.sync_conflicts
      .where('resolution')
      .equals('needs_owner')
      .count();
    if (conflicts > 0) items.push({ kind: 'conflicts', count: conflicts });
  }
  if (wants('held_bills')) {
    const held = await heldExpiringCount(db, opts.now);
    if (held > 0) items.push({ kind: 'held_expiring', count: held });
  }
  if (wants('sales', 'day_closes')) {
    const [soldYesterday, closedYesterday] = await Promise.all([
      db.sales
        .where('[device_id+business_date]')
        .equals([opts.deviceId, opts.yesterday])
        .first()
        .then((row) => row !== undefined),
      db.day_closes
        .where('business_date')
        .equals(opts.yesterday)
        .filter((close) => close.device_id === opts.deviceId)
        .first()
        .then((row) => row !== undefined),
    ]);
    if (soldYesterday && !closedYesterday)
      items.push({ kind: 'day_not_closed', date: opts.yesterday });
  }
  return items.slice(0, 5);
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
