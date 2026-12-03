import { afterEach, describe, expect, it } from 'vitest';
import {
  applyLedgerEntries,
  applyStockMovement,
  applyStockMovements,
} from './caches.ts';
import { dropTestDbs, freshDb } from './testDb.ts';

afterEach(dropTestDbs);

const at = Date.UTC(2026, 9, 27, 9, 0);

function entry(
  id: string,
  partyId: string,
  amount: number,
  created = at,
  source: 'sale' | 'payment' = 'sale',
  partyType: 'customer' | 'supplier' = 'customer',
) {
  return {
    id,
    party_type: partyType,
    party_id: partyId,
    amount,
    created_at: created,
    source_type: source,
  };
}

describe('ledger cache batches', () => {
  it('updates several parties with one bulk read and one bulkPut', async () => {
    const db = freshDb('caches');
    // Customer A has one fresh debit: the incremental path.
    await db.ledger_entries.bulkAdd([entry('l1', 'a', 500)]);
    // Customer B has two fresh rows: the recompute path must not double-count.
    await db.ledger_entries.bulkAdd([
      entry('l2', 'b', 300),
      entry('l3', 'b', 200, at + 1),
    ]);
    await applyLedgerEntries(db, [
      entry('l1', 'a', 500),
      entry('l2', 'b', 300),
      entry('l3', 'b', 200, at + 1),
    ]);
    expect(await db.party_balances.get(['customer', 'a'])).toMatchObject({
      balance: 500,
      last_activity_at: at,
    });
    expect(await db.party_balances.get(['customer', 'b'])).toMatchObject({
      balance: 500,
      last_activity_at: at + 1,
    });
  });

  it('recomputes out-of-order rows and keeps a supplier delivery date', async () => {
    const db = freshDb('caches-order');
    // A pulled older debit arrives after a newer credit already set the cache.
    await db.ledger_entries.bulkAdd([
      entry('old', 'c', 700, at, 'sale', 'supplier'),
      entry('new', 'c', -200, at + 10, 'payment', 'supplier'),
    ]);
    await db.party_balances.put({
      party_type: 'supplier',
      party_id: 'c',
      balance: -200,
      last_activity_at: at + 10,
      oldest_unpaid_at: null,
      last_payment_at: at + 10,
      last_delivery_date: '2026-10-26',
    });
    await applyLedgerEntries(db, [
      entry('old', 'c', 700, at, 'sale', 'supplier'),
    ]);
    expect(await db.party_balances.get(['supplier', 'c'])).toMatchObject({
      balance: 500,
      last_activity_at: at + 10,
      oldest_unpaid_at: at,
      last_payment_at: at + 10,
      last_delivery_date: '2026-10-26',
    });
  });

  it('no rows is a no-op', async () => {
    const db = freshDb('caches-empty');
    await applyLedgerEntries(db, []);
    expect(await db.party_balances.count()).toBe(0);
  });
});

describe('stock last-sold cache', () => {
  const movement = (
    id: string,
    productId: string,
    delta: number,
    reason: string,
    date = '2026-10-20',
  ) => ({
    id,
    product_id: productId,
    qty_delta_milli: delta,
    reason_code: reason,
    business_date: date,
  });

  it('keeps the legacy undefined sentinel on non-sale movements', async () => {
    const db = freshDb('caches-sentinel');
    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 5 });
    await applyStockMovement(db, movement('m1', 'p1', 2, 'purchase') as never);
    const level = await db.stock_levels.get('p1');
    expect(level?.on_hand_milli).toBe(7);
    expect(level?.last_sold_date).toBeUndefined();
  });

  it('keeps the sentinel on a batch and initializes new rows', async () => {
    const db = freshDb('caches-sentinel-batch');
    await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 5 });
    await applyStockMovements(db, [
      movement('m1', 'p1', 2, 'count') as never,
      movement('m2', 'p2', 1, 'sale') as never,
    ]);
    expect(await db.stock_levels.get('p1')).toMatchObject({
      on_hand_milli: 7,
    });
    expect((await db.stock_levels.get('p1'))?.last_sold_date).toBeUndefined();
    expect(await db.stock_levels.get('p2')).toMatchObject({
      on_hand_milli: 1,
      last_sold_date: '2026-10-20',
    });
  });

  it('advances a backfilled null or date on a sale', async () => {
    const db = freshDb('caches-advance');
    await db.stock_levels.bulkPut([
      { product_id: 'p1', on_hand_milli: 0, last_sold_date: null },
      { product_id: 'p2', on_hand_milli: 0, last_sold_date: '2026-10-01' },
    ]);
    await applyStockMovements(db, [
      movement('m1', 'p1', 1, 'sale', '2026-10-20') as never,
      movement('m2', 'p2', 1, 'sale', '2026-10-20') as never,
    ]);
    expect((await db.stock_levels.get('p1'))?.last_sold_date).toBe(
      '2026-10-20',
    );
    expect((await db.stock_levels.get('p2'))?.last_sold_date).toBe(
      '2026-10-20',
    );
  });
});
