import { addDays, businessDate } from '@bikri/core';
import type { BikriDb } from '@bikri/db';
import { afterEach, describe, expect, it } from 'vitest';
import { seedSampleDay } from '../dev/sampleDay.ts';
import { addProduct, emptyCart, shopMoney } from './cart.ts';
import { ledgerContext, saveNewProduct } from './catalog.ts';
import { attentionItems, lowStockCount, recentBills } from './home.ts';
import { refundSale } from './refunds.ts';
import { expectedCash, summary } from './reports.ts';
import { completeSale } from './sale.ts';
import { dropTestDbs, freshDb } from './testDb.ts';
import { writeAction } from './write.ts';

afterEach(dropTestDbs);

const NOW = Date.UTC(2026, 9, 27, 9, 0);
const row = { created_at: NOW, updated_at: NOW, deleted_at: null, rev: 1 };

async function readyDb(prefix = 'rep', deviceId = 'dev-1'): Promise<BikriDb> {
  const db = freshDb(prefix);
  await db.branches.add({
    id: 'br-1',
    name: 'Main',
    bill_prefix: 'A',
    is_default: 1,
    ...row,
  });
  await db.staff.add({
    id: 'st-1',
    name: 'Adnan',
    role: 'owner',
    active: 1,
    permissions_json: '{}',
    ...row,
  });
  await db.expense_categories.add({
    id: 'ec-1',
    code: 'rent',
    name: 'Rent',
    sort_order: 1,
    ...row,
  });
  await db.kv.put({
    key: 'device',
    value: {
      id: deviceId,
      name: 'Counter 1',
      code: 'A',
      branch_id: 'br-1',
      is_admin: true,
    },
  });
  return db;
}

describe('Today figures (07 §9, screens/04 AC 1)', () => {
  it('nets refunds on their own date and computes profit and udhaar', async () => {
    const db = await readyDb();
    await seedSampleDay(db, '2026-10-27', NOW);
    const day = { from: '2026-10-27', to: '2026-10-27' };
    expect(await summary(db, day)).toEqual({
      sold: 100000,
      grossSold: 150000,
      refunded: 50000,
      refundCount: 1,
      refundExcessMilli: 0,
      bills: 2,
      creditBills: 1,
      grossProfit: 40000,
      udhaarGiven: 30000,
      udhaarReceived: 10000,
    });
    expect(await summary(db, { ...day, deviceId: 'other' })).toMatchObject({
      sold: 0,
      bills: 0,
    });
    expect(
      await summary(db, { from: '2026-10-26', to: '2026-10-26' }),
    ).toMatchObject({ sold: 0 });
  });

  it('counts a credit bill as activity even when fully refunded the same day', async () => {
    const db = await readyDb('rep-credit-refund');
    await seedSampleDay(db, '2026-10-27', NOW);
    const sale = (await db.sales.toArray()).find(
      (row) => row.invoice_seq === 2,
    );
    if (!sale) throw new Error('missing credit sale');
    await db.refunds.add({
      id: 'refund-credit',
      sale_id: sale.id,
      kind: 'whole',
      reason: 'Returned',
      method: null,
      exact_amount: 30000,
      udhaar_part: 30000,
      rounding: 0,
      amount: 0,
      branch_id: String(sale.branch_id),
      device_id: String(sale.device_id),
      staff_id: String(sale.staff_id),
      business_date: '2026-10-27',
      created_at: NOW + 10,
    } as never);
    const result = await summary(db, {
      from: '2026-10-27',
      to: '2026-10-27',
    });
    expect(result.udhaarGiven).toBe(0);
    expect(result.creditBills).toBe(1);
  });

  it('handles an empty range', async () => {
    const db = await readyDb('rep-empty');
    expect(await summary(db, { from: '2026-01-01', to: '2026-01-02' })).toEqual(
      {
        sold: 0,
        grossSold: 0,
        refunded: 0,
        refundCount: 0,
        refundExcessMilli: 0,
        bills: 0,
        creditBills: 0,
        grossProfit: 0,
        udhaarGiven: 0,
        udhaarReceived: 0,
      },
    );
  });

  it('handles a range with more than one index chunk', async () => {
    const db = await readyDb('rep-large');
    const sales = Array.from({ length: 101 }, (_, index) => ({
      id: `sale-${index}`,
      invoice_no: `A-A-${index}`,
      invoice_seq: index,
      business_date: '2026-10-27',
      created_at: NOW,
      total: 10_000,
      udhaar_amount: 0,
      tax_inclusive: 0,
      status: 'paid',
      device_id: 'dev-1',
    }));
    await db.sales.bulkAdd(sales as never[]);
    await db.sale_lines.bulkAdd(
      sales.map((sale, index) => ({
        id: `line-${index}`,
        sale_id: sale.id,
        product_id: 'p1',
        business_date: '2026-10-27',
        qty_milli: 1000,
        net: 10_000,
        bill_discount_alloc: 0,
        tax_alloc: 0,
        unit_cost_snapshot: 5_000,
      })) as never[],
    );
    expect(
      await summary(db, { from: '2026-10-27', to: '2026-10-27' }),
    ).toMatchObject({ bills: 101, sold: 1_010_000, grossProfit: 505_000 });
  });

  it('skips voided bills', async () => {
    const db = await readyDb();
    await seedSampleDay(db, '2026-10-27', NOW);
    const target = (await db.sales.toArray()).find(
      (sale) => sale.invoice_seq === 2,
    );
    if (!target) throw new Error('missing');
    await db.sales.update(target.id, { status: 'void' });
    expect(
      await summary(db, { from: '2026-10-27', to: '2026-10-27' }),
    ).toMatchObject({
      sold: 50000,
      grossSold: 100000,
      refunded: 50000,
      refundCount: 1,
      refundExcessMilli: 0,
      bills: 1,
      creditBills: 0,
      udhaarGiven: 0,
    });
  });

  it("works out the drawer's expected cash since the last close (07 §8)", async () => {
    const db = await readyDb();
    await seedSampleDay(db, '2026-10-27', NOW);
    expect(await expectedCash(db, 'dev-1', NOW + 10)).toBe(75000);
    expect(await expectedCash(db, 'other', NOW + 10)).toBe(0);
    await db.day_closes.add({
      id: 'dc-1',
      device_id: 'dev-1',
      branch_id: 'br-1',
      business_date: '2026-10-27',
      period_start: 0,
      period_end: NOW + 5,
      counted_cash: 74000,
      created_at: NOW + 5,
    });
    expect(await expectedCash(db, 'dev-1', NOW + 10)).toBe(74000);
  });

  it('keeps the latest close after a backwards clock correction', async () => {
    const db = await readyDb();
    const future = NOW + 86_400_000;
    await db.day_closes.add({
      id: 'dc-future',
      device_id: 'dev-1',
      branch_id: 'br-1',
      business_date: '2026-10-28',
      period_start: 0,
      period_end: future,
      counted_cash: 74_000,
      created_at: future,
    });
    expect(await expectedCash(db, 'dev-1', NOW)).toBe(74000);
  });

  it('keeps the expected-cash cache correct across future rows and clock changes', async () => {
    const db = await readyDb('rep-cash-cache-time');
    await db.payments.add({
      id: 'p-future',
      direction: 'in',
      method: 'cash',
      purpose: 'sale',
      amount: 12345,
      cash_tendered: null,
      change_given: null,
      reference: '',
      sale_id: null,
      refund_id: null,
      purchase_id: null,
      supplier_return_id: null,
      party_type: null,
      party_id: null,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: 5000,
    } as never);
    expect(await expectedCash(db, 'dev-1', 4000)).toBe(0);
    expect(await expectedCash(db, 'dev-1', 6000)).toBe(12345);
    expect(await expectedCash(db, 'dev-1', 6000)).toBe(12345);
    expect(await expectedCash(db, 'dev-1', 7000)).toBe(12345);
    expect(await expectedCash(db, 'dev-1', 4500)).toBe(0);
    // A changed device creation date is a different drawer start, even without a close.
    await db.devices.put({
      id: 'dev-1',
      name: 'Counter',
      code: 'A',
      branch_id: 'br-1',
      is_admin: 1,
      created_at: 3000,
    } as never);
    expect(await expectedCash(db, 'dev-1', 3000)).toBe(0);
    expect(await expectedCash(db, 'dev-1', 4000)).toBe(0);
  });

  it('nets a same-day full refund of an untracked item to 0 while keeping gross sales and refunds separate', async () => {
    const db = await readyDb('rep-untracked-same-day');
    const ctx = await ledgerContext(db, 'st-1');
    const service = await saveNewProduct(
      db,
      { name_en: 'Screen repair', price: 100_000, cost: 0, track_stock: false },
      ctx,
      { now: NOW },
    );
    const cart = addProduct(emptyCart('c1'), service, 1000, 'avg');
    const today = businessDate(NOW);
    const money = shopMoney(undefined);
    await completeSale(
      db,
      {
        saleId: 'sale-untracked-1',
        cartId: 'c1',
        cart,
        money,
        rows: [{ method: 'cash', amount: 100_000 }],
        print: false,
        maxDiscountBp: 0,
      },
      ctx,
      NOW,
    );
    const line = (
      await db.sale_lines.where('sale_id').equals('sale-untracked-1').toArray()
    )[0];
    if (!line) throw new Error('missing sale line');
    await refundSale(
      db,
      {
        refundId: 'refund-untracked-1',
        saleId: 'sale-untracked-1',
        lines: [{ saleLineId: line.id, qtyMilli: 1000, restock: false }],
        reason: 'Changed mind',
        method: 'cash',
      },
      ctx,
      NOW + 1_000,
    );
    expect(await summary(db, { from: today, to: today })).toMatchObject({
      grossSold: 100_000,
      bills: 1,
      refunded: 100_000,
      refundCount: 1,
      refundExcessMilli: 0,
      sold: 0,
      grossProfit: 0,
    });
  });

  it('keeps gross sales at 0 when an earlier-day sale is refunded today with no new sales', async () => {
    const db = await readyDb('rep-untracked-cross-day');
    const ctx = await ledgerContext(db, 'st-1');
    const service = await saveNewProduct(
      db,
      { name_en: 'Screen repair', price: 100_000, cost: 0, track_stock: false },
      ctx,
      { now: NOW },
    );
    const cart = addProduct(emptyCart('c1'), service, 1000, 'avg');
    const yesterdayAt = NOW;
    const yesterday = businessDate(yesterdayAt);
    const today = addDays(yesterday, 1);
    const todayAt = yesterdayAt + 86_400_000;
    const money = shopMoney(undefined);
    await completeSale(
      db,
      {
        saleId: 'sale-yesterday-1',
        cartId: 'c1',
        cart,
        money,
        rows: [{ method: 'cash', amount: 100_000 }],
        print: false,
        maxDiscountBp: 0,
      },
      ctx,
      yesterdayAt,
    );
    const line = (
      await db.sale_lines.where('sale_id').equals('sale-yesterday-1').toArray()
    )[0];
    if (!line) throw new Error('missing sale line');
    await refundSale(
      db,
      {
        refundId: 'refund-today-1',
        saleId: 'sale-yesterday-1',
        lines: [{ saleLineId: line.id, qtyMilli: 1000, restock: false }],
        reason: 'Changed mind',
        method: 'cash',
      },
      ctx,
      todayAt,
    );
    expect(await summary(db, { from: today, to: today })).toMatchObject({
      grossSold: 0,
      bills: 0,
      refunded: 100_000,
      refundCount: 1,
      refundExcessMilli: 0,
      sold: -100_000,
      grossProfit: -100_000,
    });
  });
});

describe('Home attention and recent bills (screens/04)', () => {
  it('counts low and out-of-stock products that track stock (AC 4)', async () => {
    const db = await readyDb();
    await writeAction(db, async (w) => {
      await w.create('products', {
        name_en: 'Tracked',
        track_stock: 1,
        min_stock_milli: 2000,
      });
      await w.create('products', {
        name_en: 'Service',
        track_stock: 0,
        min_stock_milli: 2000,
      });
      await w.create('products', {
        name_en: 'No alert',
        track_stock: 1,
        min_stock_milli: 0,
      });
    });
    expect(await lowStockCount(db)).toBe(2);
    const items = await attentionItems(db, {
      today: '2026-10-27',
      yesterday: '2026-10-26',
      deviceId: 'dev-1',
      isOwner: true,
    });
    expect(items).toEqual([{ kind: 'low_stock', count: 2 }]);
  });

  it('flags an unclosed yesterday, failed prints, due promises, over-limit customers and conflicts for owners', async () => {
    const db = await readyDb();
    await seedSampleDay(db, '2026-10-26', NOW);
    const customer = (await db.customers.toArray())[0];
    if (!customer) throw new Error('missing');
    await db.customers.update(customer.id, { credit_limit: 10000 });
    await db.promises.add({
      id: 'p1',
      customer_id: customer.id,
      status: 'open',
      promised_on: '2026-10-27',
      ...row,
    });
    await db.print_jobs.add({
      id: 'pj1',
      status: 'failed',
      created_at: NOW,
    } as never);
    await db.sync_conflicts.add({
      id: 'c1',
      row_id: 'x',
      at: NOW,
      resolution: 'needs_owner',
    });
    const opts = {
      today: '2026-10-27',
      yesterday: '2026-10-26',
      deviceId: 'dev-1',
    };
    const kinds = (await attentionItems(db, { ...opts, isOwner: true })).map(
      (i) => i.kind,
    );
    expect(kinds).toEqual([
      'promises_due',
      'over_limit',
      'failed_prints',
      'conflicts',
      'day_not_closed',
    ]);
    const cashier = (await attentionItems(db, { ...opts, isOwner: false })).map(
      (i) => i.kind,
    );
    expect(cashier).not.toContain('conflicts');
  });

  it('lists the shop last bills, newest first, with deterministic ties', async () => {
    const db = await readyDb();
    await seedSampleDay(db, '2026-10-27', NOW);
    const seeded = await db.sales.toArray();
    for (const sale of seeded)
      await db.sales.update(sale.id, { created_at: NOW });
    const bills = await recentBills(db);
    expect(bills.map((b) => [b.sale.invoice_no, b.methods])).toEqual([
      ['A-A-2', ['cash', 'udhaar']],
      ['A-A-1', ['cash']],
    ]);

    // A newer bill on another till is shown on Home too.
    const template = seeded[0];
    await db.sales.add({
      ...template,
      id: 'sale-dev-2',
      invoice_no: 'B-B-1',
      invoice_seq: 1,
      device_id: 'dev-2',
      created_at: NOW + 2,
    } as never);
    expect((await recentBills(db))[0]?.sale.invoice_no).toBe('B-B-1');
  });
});

describe('two shops on one till (I-till)', () => {
  it("keeps each shop's Today figures in its own database", async () => {
    const a = await readyDb('shop-a');
    const b = await readyDb('shop-b');
    await seedSampleDay(a, '2026-10-27', NOW);
    const day = { from: '2026-10-27', to: '2026-10-27' };
    expect((await summary(a, day)).sold).toBe(100000);
    expect(await summary(b, day)).toEqual({
      sold: 0,
      grossSold: 0,
      refunded: 0,
      refundCount: 0,
      refundExcessMilli: 0,
      bills: 0,
      creditBills: 0,
      grossProfit: 0,
      udhaarGiven: 0,
      udhaarReceived: 0,
    });
    expect(await recentBills(b)).toEqual([]);
    expect(await expectedCash(b, 'dev-1', NOW + 10)).toBe(0);
  });
});
