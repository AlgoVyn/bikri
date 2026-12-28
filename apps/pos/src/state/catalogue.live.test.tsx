import type { MasterRow } from '@bikri/db';
import { openTenantDb } from '@bikri/db';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../data/db.ts';
import { dropTestDbs } from '../data/testDb.ts';
import { writeAction, writeScope } from '../data/write.ts';
import {
  buildCatalogueIndex,
  clearWarmCatalogue,
  loadCatalogueMaster,
  loadStockLevels,
  patchCatalogueIndex,
  useCatalogueMaster,
  useCatalogueRows,
  useStockLevels,
} from './catalogue.ts';

const row = (id: string, name: string): MasterRow =>
  ({
    id,
    name_en: name,
    name_ur: '',
    sku: id,
    price: 1000,
    avg_cost: 0,
    last_cost: 0,
    track_stock: 0,
    kind: 'simple',
    created_at: 1,
    updated_at: 1,
    deleted_at: null,
    rev: 1,
  }) as MasterRow;

afterEach(async () => {
  vi.restoreAllMocks();
  clearWarmCatalogue();
  const db = getDb();
  await db.products.clear();
  await db.stock_levels.clear();
  await dropTestDbs();
});

describe('live catalogue hooks', () => {
  it('re-reads after a direct Dexie write even when the module cache was warm', async () => {
    clearWarmCatalogue();
    const db = getDb();
    await db.products.put(row('p1', 'Phone'));
    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 1000 });
    const { result } = renderHook(() => ({
      master: useCatalogueMaster(),
      levels: useStockLevels(),
    }));
    await waitFor(() => {
      expect(result.current.master?.products.map((p) => p.id)).toEqual(['p1']);
      expect(result.current.levels?.get('p1')).toBe(1000);
    });
    await db.products.put(row('p2', 'Cover'));
    await db.stock_levels.put({ product_id: 'p2', on_hand_milli: 2000 });
    await waitFor(() => {
      expect(result.current.master?.products.map((p) => p.id)).toEqual([
        'p1',
        'p2',
      ]);
      expect(result.current.levels?.get('p2')).toBe(2000);
    });
  });

  it('re-reads after a write from another Dexie connection', async () => {
    clearWarmCatalogue();
    const db = getDb();
    await db.products.put(row('p1', 'Phone'));
    const { result } = renderHook(() => useCatalogueMaster());
    await waitFor(() => expect(result.current?.products).toHaveLength(1));
    const other = openTenantDb(db.tenantId);
    try {
      await other.products.put(row('p2', 'Cover'));
      await waitFor(() =>
        expect(result.current?.products.map((p) => p.id)).toEqual(['p1', 'p2']),
      );
    } finally {
      other.close();
    }
  });

  it('applies an idle local catalogue write without waiting for the coalescing window', async () => {
    clearWarmCatalogue();
    const db = getDb();
    await db.products.put(row('p1', 'Phone'));
    // Let the initial event and its 250 ms trailing window settle.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { result } = renderHook(() => useCatalogueMaster());
    await waitFor(() => expect(result.current?.products).toHaveLength(1));
    const started = Date.now();
    await db.products.put(row('p2', 'Cover'));
    await waitFor(() => expect(result.current?.products).toHaveLength(2), {
      timeout: 150,
    });
    expect(Date.now() - started).toBeLessThan(220);
  });

  it('applies a local writeAction inside an active coalescing window immediately', async () => {
    clearWarmCatalogue();
    const db = getDb();
    await db.products.put(row('p1', 'Phone'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { result } = renderHook(() => useCatalogueMaster());
    await waitFor(() => expect(result.current?.products).toHaveLength(1));

    // A direct write opens the 250 ms coalescing window; the next repository write
    // must still reach the UI immediately instead of waiting for the timer.
    await db.products.put(row('p2', 'Cover'));
    await waitFor(() => expect(result.current?.products).toHaveLength(2));
    const started = Date.now();
    await writeAction(
      db,
      async (w) => {
        await w.table('products').put(row('p3', 'Glass'));
        w.markMutated();
      },
      { tables: writeScope('products') },
    );
    await waitFor(() => expect(result.current?.products).toHaveLength(3), {
      timeout: 150,
    });
    expect(Date.now() - started).toBeLessThan(220);
  });

  it('patches stock levels from the changed keys instead of re-reading all rows', async () => {
    clearWarmCatalogue();
    const db = getDb();
    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 1000 });
    const { result } = renderHook(() => useStockLevels());
    await waitFor(() => expect(result.current?.get('p1')).toBe(1000));
    // Let the debounced revision from the setup write settle first.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const loads = vi.spyOn(db.stock_levels, 'toArray');
    const patches = vi.spyOn(db.stock_levels, 'bulkGet');
    await db.stock_levels.put({ product_id: 'p2', on_hand_milli: 2000 });
    await waitFor(() => expect(result.current?.get('p2')).toBe(2000));
    // Let a second scheduled effect finish before counting.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(loads).not.toHaveBeenCalled();
    expect(patches).toHaveBeenCalledWith(['p2']);
  });

  it('does not drop an older patch when a newer patch finishes first', async () => {
    clearWarmCatalogue();
    const db = getDb();
    await db.stock_levels.bulkPut([
      { product_id: 'p1', on_hand_milli: 1000 },
      { product_id: 'p2', on_hand_milli: 2000 },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const initial = await loadStockLevels(db);
    expect(initial.get('p1')).toBe(1000);

    const real = db.stock_levels.bulkGet;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const spy = vi
      .spyOn(db.stock_levels, 'bulkGet')
      .mockImplementation((ids) => {
        calls += 1;
        const result =
          calls === 1
            ? gate.then(() => real.call(db.stock_levels, ids))
            : real.call(db.stock_levels, ids);
        return result as ReturnType<typeof db.stock_levels.bulkGet>;
      });

    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const first = loadStockLevels(db);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);

    await db.stock_levels.put({ product_id: 'p2', on_hand_milli: 4000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const second = loadStockLevels(db);
    const afterSecond = await second;
    expect(afterSecond.get('p2')).toBe(4000);
    // The newer patch cannot base on the older in-flight cache, so it takes the
    // complete read and sees both changes.
    expect(afterSecond.get('p1')).toBe(3000);

    release();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const final = await loadStockLevels(db);
    spy.mockRestore();
    expect(final.get('p1')).toBe(3000);
    expect(final.get('p2')).toBe(4000);
  });
});

describe('catalogue patch bases', () => {
  it('drops no keys when a newer levels map skipped a revision', async () => {
    clearWarmCatalogue();
    const db = getDb();
    await db.products.bulkPut([row('p1', 'Phone'), row('p2', 'Cover')]);
    await db.stock_levels.bulkPut([
      { product_id: 'p1', on_hand_milli: 1000 },
      { product_id: 'p2', on_hand_milli: 1000 },
    ]);
    const master = await loadCatalogueMaster(db);
    const levels0 = await loadStockLevels(db);
    const prev = buildCatalogueIndex(master, levels0, new Map(), 'avg');

    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const levels1 = await loadStockLevels(db);
    expect(levels1.get('p1')).toBe(3000);

    await db.stock_levels.put({ product_id: 'p2', on_hand_milli: 4000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const levels2 = await loadStockLevels(db);
    expect(levels2.get('p2')).toBe(4000);

    const rows = patchCatalogueIndex(prev, levels2, 'avg');
    expect(rows).not.toBeNull();
    expect(rows?.find((entry) => entry.product.id === 'p1')?.onHand).toBe(3000);
    expect(rows?.find((entry) => entry.product.id === 'p2')?.onHand).toBe(4000);
  });

  it('rebuilds when stock levels resolve before a combined master update', async () => {
    clearWarmCatalogue();
    const db = getDb();
    await db.products.put(row('p1', 'Phone'));
    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 1000 });
    const sold = new Map<string, number>();

    const { result } = renderHook(() => useCatalogueRows(sold, 'avg'));
    await waitFor(() =>
      expect(result.current?.map((entry) => entry.product.id)).toEqual(['p1']),
    );

    // Delay only the next master read so `loadStockLevels` resolves first while
    // `catalogueRevision` has already bumped.
    let releaseMaster: () => void = () => undefined;
    const originalToArray = db.products.toArray.bind(db.products);
    const spy = vi.spyOn(db.products, 'toArray').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseMaster = () => resolve(originalToArray());
        }) as ReturnType<typeof originalToArray>,
    );

    await db.products.put(row('p2', 'Charger'));
    await db.stock_levels.put({ product_id: 'p2', on_hand_milli: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 300));

    releaseMaster();
    spy.mockRestore();
    await waitFor(() =>
      expect(result.current?.map((entry) => entry.product.id).sort()).toEqual([
        'p1',
        'p2',
      ]),
    );
  });
});
