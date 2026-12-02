import { afterEach, describe, expect, it } from 'vitest';
import { applyLedgerEntries } from './caches.ts';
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
