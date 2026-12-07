import 'fake-indexeddb/auto';
import { deleteTenantDb, openTenantDb } from '@bikri/db';
import Dexie, { type ObservabilitySet } from 'dexie';
import { afterEach, describe, expect, it } from 'vitest';
import { stockKeys } from './catalogue.ts';

const dbs: ReturnType<typeof openTenantDb>[] = [];

afterEach(async () => {
  for (const db of dbs.splice(0)) {
    db.close();
    await deleteTenantDb(db.tenantId);
  }
});

describe('stockKeys (L11 — pins Dexie RangeSet AST)', () => {
  it('extracts primary keys from keyed stock_levels mutations and rejects broad ranges', async () => {
    const db = openTenantDb('stock-keys-pin');
    dbs.push(db);
    await db.open();

    const captured: ObservabilitySet[] = [];
    const listener = (parts: ObservabilitySet) => {
      captured.push(parts);
    };
    Dexie.on('storagemutated', listener);
    try {
      await db.stock_levels.put({ product_id: 'p-1', on_hand_milli: 5000 });
      await db.stock_levels.bulkPut([
        { product_id: 'p-2', on_hand_milli: 1000 },
        { product_id: 'p-3', on_hand_milli: 2000 },
      ]);
      await db.stock_levels.clear();
    } finally {
      Dexie.on('storagemutated').unsubscribe(listener);
    }

    const single = stockKeys(captured[0] ?? {});
    expect(single?.tenant).toBe('stock-keys-pin');
    expect([...(single?.keys ?? [])]).toEqual(['p-1']);

    const batch = stockKeys(captured[1] ?? {});
    expect(batch?.tenant).toBe('stock-keys-pin');
    expect([...(batch?.keys ?? [])].sort()).toEqual(['p-2', 'p-3']);

    // `clear()` produces an unbounded RangeSet (`from !== to`), so stockKeys returns null.
    expect(stockKeys(captured[2] ?? {})).toBeNull();
  });
});
