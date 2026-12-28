import type { SyncedRow } from '@bikri/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rebuildCaches } from './caches.ts';
import { dropTestDbs, freshDb } from './testDb.ts';

const {
  readStockRevision,
  readStockRevisionIn,
  readPartyRevision,
  readPartyRevisionIn,
} = vi.hoisted(() => ({
  readStockRevision: vi.fn(),
  readStockRevisionIn: vi.fn(),
  readPartyRevision: vi.fn(),
  readPartyRevisionIn: vi.fn(),
}));

vi.mock('./exportRevision.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./exportRevision.ts')>();
  return {
    ...actual,
    readStockRevision,
    readStockRevisionIn,
    readPartyRevision,
    readPartyRevisionIn,
  };
});

afterEach(dropTestDbs);

async function seed(db: ReturnType<typeof freshDb>) {
  const at = Date.UTC(2026, 9, 27, 9, 0);
  await db.stock_movements.bulkAdd([
    {
      id: 'm1',
      product_id: 'p1',
      qty_delta_milli: 4000,
      reason_code: 'opening',
      business_date: '2026-10-27',
      created_at: at,
    },
    {
      id: 'm2',
      product_id: 'p1',
      qty_delta_milli: -1000,
      reason_code: 'sale',
      business_date: '2026-10-27',
      created_at: at + 1,
    },
    {
      id: 'm3',
      product_id: 'p2',
      qty_delta_milli: 2000,
      reason_code: 'opening',
      business_date: '2026-10-27',
      created_at: at + 2,
    },
  ] as never);
  await db.sale_voids.add({
    id: 'void-1',
    sale_id: 'sale-voided',
    business_date: '2026-10-27',
    created_at: at,
  } as never);
  await db.sale_lines.bulkAdd([
    {
      id: 'l1',
      sale_id: 'sale-1',
      product_id: 'p1',
      business_date: '2026-10-27',
      created_at: at,
    },
    {
      id: 'l2',
      sale_id: 'sale-1',
      product_id: 'p1',
      business_date: '2026-10-20',
      created_at: at,
    },
    {
      id: 'l3',
      sale_id: 'sale-voided',
      product_id: 'p1',
      business_date: '2026-10-30',
      created_at: at,
    },
    {
      id: 'l4',
      sale_id: 'sale-2',
      product_id: null,
      business_date: '2026-10-27',
      created_at: at,
    },
    {
      id: 'l5',
      sale_id: 'sale-2',
      product_id: 'p2',
      business_date: '',
      created_at: at,
    },
    {
      id: 'l6',
      sale_id: 'sale-2',
      product_id: 'p2',
      created_at: at,
    },
  ] as never);
  await db.purchases.bulkAdd([
    {
      id: 'pu1',
      supplier_id: 'sup-1',
      business_date: '2026-10-20',
      created_at: at,
    },
    {
      id: 'pu2',
      supplier_id: 'sup-2',
      business_date: '2026-10-21',
      created_at: at,
    },
    {
      id: 'pu3',
      supplier_id: 'sup-2',
      business_date: '2026-10-19',
      created_at: at,
    },
    {
      id: 'pu4',
      supplier_id: '',
      business_date: '2026-10-22',
      created_at: at,
    },
    {
      id: 'pu5',
      supplier_id: 'sup-3',
      business_date: '2026-10-23',
      created_at: at,
    },
    {
      id: 'pu6',
      supplier_id: 'sup-4',
      created_at: at,
    },
  ] as never);
  await db.ledger_entries.bulkAdd([
    {
      id: 'e0',
      party_type: 'customer',
      party_id: 'c1',
      amount: 25,
      created_at: at,
      source_type: 'sale',
    },
    {
      id: 'e1',
      party_type: 'customer',
      party_id: 'c1',
      amount: 1000,
      created_at: at,
      source_type: 'sale',
    },
    {
      id: 'e2',
      party_type: 'customer',
      party_id: 'c1',
      amount: 500,
      created_at: at,
      source_type: 'payment',
    },
    {
      id: 'e3',
      party_type: 'supplier',
      party_id: 'sup-1',
      amount: -400,
      created_at: at + 1,
      source_type: 'payment',
    },
    {
      id: 'e4',
      party_type: 'customer',
      party_id: 'ignored-no-date',
      amount: 900,
      source_type: 'sale',
    },
    {
      id: 'e5',
      party_type: null,
      party_id: 'ignored-bad-type',
      amount: 900,
      created_at: at,
    },
  ] as SyncedRow[]);
  return { at };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('rebuildCaches concurrency guard', () => {
  it('discards a publish when the revision changed and retries both passes', async () => {
    const db = await freshDb('rebuild-retry');
    await seed(db);
    // Stock attempt 1/2 then party attempt 1/2. The first publish check for each
    // pass sees a concurrent write in its own cache domain.
    readStockRevision.mockReturnValueOnce('s1').mockReturnValueOnce('s2');
    readPartyRevision.mockReturnValueOnce('p1').mockReturnValueOnce('p2');
    readStockRevisionIn
      .mockResolvedValueOnce('changed')
      .mockResolvedValueOnce('s2');
    readPartyRevisionIn
      .mockResolvedValueOnce('changed')
      .mockResolvedValueOnce('p2');
    await rebuildCaches(db);
    expect(readStockRevision).toHaveBeenCalledTimes(2);
    expect(readStockRevisionIn).toHaveBeenCalledTimes(2);
    expect(readPartyRevision).toHaveBeenCalledTimes(2);
    expect(readPartyRevisionIn).toHaveBeenCalledTimes(2);
    expect(await db.stock_levels.get('p1')).toMatchObject({
      on_hand_milli: 3000,
      last_sold_date: '2026-10-27',
    });
    expect(await db.party_balances.get(['customer', 'c1'])).toMatchObject({
      balance: 1525,
      last_activity_at: Date.UTC(2026, 9, 27, 9, 0),
      last_payment_at: Date.UTC(2026, 9, 27, 9, 0),
    });
    expect(await db.party_balances.get(['supplier', 'sup-1'])).toMatchObject({
      balance: -400,
      last_delivery_date: '2026-10-20',
    });
    expect(await db.party_balances.get(['supplier', 'sup-3'])).toMatchObject({
      balance: 0,
      last_delivery_date: '2026-10-23',
    });
  });

  it('falls back to the exclusive rebuild after repeated revision changes', async () => {
    const db = await freshDb('rebuild-fallback');
    await seed(db);
    readStockRevision.mockReturnValue('stable');
    readStockRevisionIn.mockResolvedValue('contended');
    readPartyRevision.mockReturnValue('stable');
    readPartyRevisionIn.mockResolvedValue('contended');
    await rebuildCaches(db);
    expect(await db.stock_levels.get('p1')).toMatchObject({
      on_hand_milli: 3000,
      last_sold_date: '2026-10-27',
    });
    expect(await db.party_balances.get(['customer', 'c1'])).toMatchObject({
      balance: 1525,
    });
    expect(await db.party_balances.get(['supplier', 'sup-3'])).toMatchObject({
      balance: 0,
      last_delivery_date: '2026-10-23',
    });
  });

  it('paginates party ledger rebuilds across equal-timestamp groups', async () => {
    const db = await freshDb('rebuild-party-ties');
    readStockRevision.mockReturnValue('ok');
    readStockRevisionIn.mockResolvedValue('ok');
    readPartyRevision.mockReturnValue('ok');
    readPartyRevisionIn.mockResolvedValue('ok');
    const at = Date.UTC(2026, 9, 27, 9, 0);
    await db.ledger_entries.bulkAdd(
      Array.from({ length: 1_205 }, (_, index) => ({
        id: `e-${String(index).padStart(5, '0')}`,
        party_type: 'customer',
        party_id: 'c-ties',
        amount: index === 0 ? -5 : 1,
        created_at: at,
        source_type: index === 0 ? 'payment' : 'sale',
      })) as never,
    );
    await rebuildCaches(db);
    expect(await db.party_balances.get(['customer', 'c-ties'])).toMatchObject({
      balance: 1199,
      last_activity_at: at,
      oldest_unpaid_at: at,
      last_payment_at: at,
    });
  });

  it('rebuilds from empty tables', async () => {
    const db = await freshDb('rebuild-empty');
    readStockRevision.mockReturnValue('ok');
    readStockRevisionIn.mockResolvedValue('ok');
    readPartyRevision.mockReturnValue('ok');
    readPartyRevisionIn.mockResolvedValue('ok');
    await rebuildCaches(db);
    expect(await db.stock_levels.count()).toBe(0);
    expect(await db.party_balances.count()).toBe(0);
    readStockRevision.mockReturnValue('stable');
    readStockRevisionIn.mockResolvedValue('contended');
    readPartyRevision.mockReturnValue('stable');
    readPartyRevisionIn.mockResolvedValue('contended');
    await rebuildCaches(db);
    expect(await db.stock_levels.count()).toBe(0);
    expect(await db.party_balances.count()).toBe(0);
  });
});
