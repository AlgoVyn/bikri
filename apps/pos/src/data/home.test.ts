import type { SyncedRow } from '@bikri/db';
import { afterEach, describe, expect, it } from 'vitest';
import { attentionItems, lowStockCount } from './home.ts';
import { dropTestDbs } from './testDb.ts';
import { NOW, readyDb } from './testShop.ts';

afterEach(dropTestDbs);

describe('home attention data', () => {
  it('counts low and out-of-stock tracked products, ignoring untracked and deleted rows', async () => {
    const db = await readyDb('home-low');
    const row = { created_at: NOW, updated_at: NOW, deleted_at: null, rev: 1 };
    await db.products.bulkAdd([
      {
        id: 'low',
        ...row,
        name_en: 'Low',
        min_stock_milli: 5000,
        track_stock: 1,
      },
      {
        id: 'fine',
        ...row,
        name_en: 'Fine',
        min_stock_milli: 5000,
        track_stock: 1,
      },
      {
        id: 'untracked',
        ...row,
        name_en: 'Service',
        min_stock_milli: 5000,
        track_stock: 0,
      },
      {
        id: 'deleted',
        ...row,
        name_en: 'Gone',
        min_stock_milli: 5000,
        track_stock: 1,
        deleted_at: 1,
      },
      {
        id: 'out',
        ...row,
        name_en: 'No alert',
        min_stock_milli: 0,
        track_stock: 1,
      },
    ]);
    await db.stock_levels.bulkPut([
      { product_id: 'low', on_hand_milli: 1000 },
      { product_id: 'fine', on_hand_milli: 9000 },
      { product_id: 'untracked', on_hand_milli: 0 },
      { product_id: 'deleted', on_hand_milli: 0 },
      { product_id: 'out', on_hand_milli: 0 },
    ]);
    expect(await lowStockCount(db)).toBe(2);
  });

  it('reports low stock and over-limit customers from bulk reads', async () => {
    const db = await readyDb('home-attention');
    await db.customers.add({
      id: 'c-over',
      name: 'Over',
      credit_limit: 1000,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    });
    await db.party_balances.put({
      party_type: 'customer',
      party_id: 'c-over',
      balance: 2000,
      last_activity_at: NOW,
      oldest_unpaid_at: NOW,
    });
    await db.products.add({
      id: 'p-low',
      name_en: 'Low',
      min_stock_milli: 5000,
      track_stock: 1,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    });
    await db.stock_levels.put({ product_id: 'p-low', on_hand_milli: 1000 });
    const items = await attentionItems(db, {
      today: '2026-10-27',
      yesterday: '2026-10-26',
      deviceId: 'dev-1',
      isOwner: false,
      now: NOW,
    });
    expect(items).toContainEqual({ kind: 'low_stock', count: 1 });
    expect(items).toContainEqual({ kind: 'over_limit', count: 1 });
  });

  it('reports sync and clock attention for an enrolled till', async () => {
    const db = await readyDb('home-sync');
    await db.kv.put({ key: 'device_token', value: 'token' });
    await db.kv_runtime.put({ key: 'clock_skew_ms', value: 10 * 60_000 });
    await db.kv_runtime.put({
      key: 'last_pull_at',
      value: NOW - 8 * 86_400_000,
    });
    const items = await attentionItems(db, {
      today: '2026-10-27',
      yesterday: '2026-10-26',
      deviceId: 'dev-1',
      isOwner: true,
      now: NOW,
    });
    expect(items).toContainEqual({ kind: 'clock_wrong' });
    expect(items).toContainEqual({
      kind: 'sync_stale',
      days: 8,
      severe: false,
    });
  });

  it('reports all past open days with sales and clears them after a close', async () => {
    const db = await readyDb('home-open-days');
    const day = 86_400_000;
    await db.sales.bulkAdd([
      {
        id: 'open-1',
        status: 'paid',
        device_id: 'dev-1',
        business_date: '2026-10-25',
        created_at: NOW - 2 * day,
      } as SyncedRow,
      {
        id: 'open-2',
        status: 'paid',
        device_id: 'dev-1',
        business_date: '2026-10-26',
        created_at: NOW - day,
      } as SyncedRow,
      {
        id: 'open-void',
        status: 'void',
        device_id: 'dev-1',
        business_date: '2026-10-24',
        created_at: NOW - 3 * day,
      } as SyncedRow,
    ]);
    const opts = {
      today: '2026-10-27',
      yesterday: '2026-10-26',
      deviceId: 'dev-1',
      isOwner: false,
      now: NOW,
      timeZone: 'Asia/Karachi',
    };
    const items = await attentionItems(db, opts);
    expect(items).toContainEqual({
      kind: 'day_not_closed',
      dates: ['2026-10-25', '2026-10-26'],
    });
    await db.day_closes.add({
      id: 'close-all',
      device_id: 'dev-1',
      business_date: '2026-10-27',
      period_end: NOW,
      created_at: NOW,
    } as never);
    const after = await attentionItems(db, opts);
    expect(after.some((item) => item.kind === 'day_not_closed')).toBe(false);
  });

  it('only recomputes attention sections whose tables changed', async () => {
    const db = await readyDb('home-scope');
    await db.customers.add({
      id: 'c-over',
      name: 'Over',
      credit_limit: 1000,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    });
    await db.party_balances.put({
      party_type: 'customer',
      party_id: 'c-over',
      balance: 2000,
      last_activity_at: NOW,
      oldest_unpaid_at: NOW,
    });
    await db.products.add({
      id: 'p-low',
      name_en: 'Low',
      min_stock_milli: 5000,
      track_stock: 1,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    });
    await db.stock_levels.put({ product_id: 'p-low', on_hand_milli: 1000 });
    const opts = {
      today: '2026-10-27',
      yesterday: '2026-10-26',
      deviceId: 'dev-1',
      isOwner: true,
      now: NOW,
    };
    expect(
      (await attentionItems(db, opts, new Set(['products']))).map(
        (item) => item.kind,
      ),
    ).toEqual(['low_stock']);
    expect(
      (await attentionItems(db, opts, new Set(['customers']))).map(
        (item) => item.kind,
      ),
    ).toEqual(['over_limit']);
    expect(await attentionItems(db, opts, new Set(['print_jobs']))).toEqual([]);
    expect(await attentionItems(db, opts, new Set(['promises']))).toEqual([]);
    expect(await attentionItems(db, opts, new Set(['held_bills']))).toEqual([]);
    expect(await attentionItems(db, opts, new Set(['sync_conflicts']))).toEqual(
      [],
    );
    expect(await attentionItems(db, opts, new Set(['sales']))).toEqual([]);
    expect(await attentionItems(db, opts, new Set(['outbox']))).toEqual([]);
  });
});

describe('post-close day attention (R12)', () => {
  it('separates missed close dates from post-close activity on a closed date', async () => {
    const db = await readyDb('home-post-close');
    await db.day_closes.add({
      id: 'close-27',
      device_id: 'dev-1',
      branch_id: 'br-1',
      business_date: '2026-10-27',
      period_start: 0,
      period_end: NOW,
      counted_cash: 0,
      created_at: NOW,
    } as never);
    await db.sales.add({
      id: 'sale-after-close',
      status: 'paid',
      total: 4200000,
      udhaar_amount: 0,
      device_id: 'dev-1',
      business_date: '2026-10-27',
      created_at: NOW + 5000,
    } as never);
    const items = await attentionItems(db, {
      today: '2026-10-28',
      yesterday: '2026-10-27',
      deviceId: 'dev-1',
      isOwner: true,
      now: NOW + 86_400_000,
      timeZone: 'Asia/Karachi',
    });
    expect(items).toContainEqual({
      kind: 'post_close_sales',
      dates: ['2026-10-27'],
    });
    expect(items.some((item) => item.kind === 'day_not_closed')).toBe(false);
    await db.sales.add({
      id: 'sale-next-day',
      status: 'paid',
      total: 1000,
      udhaar_amount: 0,
      device_id: 'dev-1',
      business_date: '2026-10-28',
      created_at: NOW + 86_400_000 + 1000,
    } as never);
    const later = await attentionItems(db, {
      today: '2026-10-29',
      yesterday: '2026-10-28',
      deviceId: 'dev-1',
      isOwner: true,
      now: NOW + 2 * 86_400_000,
      timeZone: 'Asia/Karachi',
    });
    expect(later).toContainEqual({
      kind: 'day_not_closed',
      dates: ['2026-10-28'],
    });
    expect(later).toContainEqual({
      kind: 'post_close_sales',
      dates: ['2026-10-27'],
    });
  });
});
