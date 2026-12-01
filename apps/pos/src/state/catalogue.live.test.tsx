import type { MasterRow } from '@bikri/db';
import { openTenantDb } from '@bikri/db';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../data/db.ts';
import { dropTestDbs } from '../data/testDb.ts';
import {
  clearWarmCatalogue,
  useCatalogueMaster,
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

  it('patches stock levels from the changed keys instead of re-reading all rows', async () => {
    clearWarmCatalogue();
    const db = getDb();
    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 1000 });
    const { result } = renderHook(() => useStockLevels());
    await waitFor(() => expect(result.current?.get('p1')).toBe(1000));
    const loads = vi.spyOn(db.stock_levels, 'toArray');
    const patches = vi.spyOn(db.stock_levels, 'bulkGet');
    await db.stock_levels.put({ product_id: 'p2', on_hand_milli: 2000 });
    await waitFor(() => expect(result.current?.get('p2')).toBe(2000));
    // Let a second scheduled effect finish before counting.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(loads).not.toHaveBeenCalled();
    expect(patches).toHaveBeenCalledWith(['p2']);
  });
});
