import { afterEach, describe, expect, it } from 'vitest';
import {
  CACHE_CHECK_KEY,
  checkCachesIfDue,
  rebuildLocalData,
} from './cacheMaintenance.ts';
import { setKv } from './kv.ts';
import { dropTestDbs, freshDb } from './testDb.ts';
import { NOW } from './testShop.ts';
import { writeAction } from './write.ts';

const DAY = 86_400_000;

const move = (id: string, product: string, delta: number) => ({
  id,
  product_id: product,
  qty_delta_milli: delta,
  reason_code: 'sale',
  note: '',
  branch_id: 'b1',
  device_id: 'd1',
  staff_id: 's1',
  business_date: '2026-10-27',
  created_at: NOW,
});

async function shopWithMovement(prefix: string) {
  const db = freshDb(prefix);
  await writeAction(db, async (w) => {
    await w.create('products', { id: 'p1', name_en: 'Cable' });
    await w.insert('stock_movements', move('m1', 'p1', 4000));
  });
  return db;
}

afterEach(dropTestDbs);

describe('derived cache maintenance (POS-L1)', () => {
  it('runs the daily sample at most once a day and audits a repair', async () => {
    const db = await shopWithMovement('cache-daily');
    expect(
      await checkCachesIfDue(db, {
        deviceId: 'dev-1',
        staffId: 'st-1',
        now: NOW,
      }),
    ).toBe(true);
    expect(await db.kv_runtime.get(CACHE_CHECK_KEY)).toEqual({
      key: CACHE_CHECK_KEY,
      value: NOW,
    });
    expect(await db.audit_log.count()).toBe(0);

    // Within the same day the job is a no-op even if the cache drifted meanwhile.
    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 9 });
    expect(
      await checkCachesIfDue(db, {
        deviceId: 'dev-1',
        staffId: 'st-1',
        now: NOW + 1000,
      }),
    ).toBeNull();
    expect((await db.stock_levels.get('p1'))?.on_hand_milli).toBe(9);

    expect(
      await checkCachesIfDue(db, {
        deviceId: 'dev-1',
        staffId: 'st-1',
        now: NOW + DAY,
      }),
    ).toBe(false);
    expect((await db.stock_levels.get('p1'))?.on_hand_milli).toBe(4000);
    const audits = await db.audit_log.toArray();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'cache_rebuilt',
      entity: 'device',
      entity_id: 'dev-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
    });
  });

  it('rebuilds both caches and records cache_rebuilt on the owner action', async () => {
    const db = await shopWithMovement('cache-manual');
    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 9 });
    await rebuildLocalData(db, {
      deviceId: 'dev-1',
      staffId: 'st-1',
      now: NOW,
    });
    expect((await db.stock_levels.get('p1'))?.on_hand_milli).toBe(4000);
    const audits = await db.audit_log.toArray();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'cache_rebuilt',
      entity_id: 'dev-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
    });
  });

  it('still repairs a read-only shop locally without queueing an audit op', async () => {
    const db = await shopWithMovement('cache-readonly');
    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 9 });
    await setKv(db, 'tenant_status', { status: 'read_only', since: 1 });
    await rebuildLocalData(db, {
      deviceId: 'dev-1',
      staffId: 'st-1',
      now: NOW,
    });
    expect((await db.stock_levels.get('p1'))?.on_hand_milli).toBe(4000);
    expect(await db.audit_log.count()).toBe(0);
  });
});
