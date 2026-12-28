import { businessDate } from '@bikri/core';
import type { SyncedRow } from '@bikri/db';
import { loadAreaCatalog } from '@bikri/i18n';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedSampleDay } from '../dev/sampleDay.ts';
import { i18n, initI18n } from '../i18n/i18n.ts';
import { ledgerContext, saveNewProduct } from './catalog.ts';
import {
  addDays,
  type ReportSaleAggregateCache,
  reportBundle,
  reportDays,
  slowMoversReport,
} from './reportBundle.ts';
import { dateRuns } from './reportCache.ts';
import { reportDayKey } from './reportCacheKeys.ts';
import { reportCsv, reportTotal } from './reportCsv.ts';
import { completeSale } from './sale.ts';
import { dropTestDbs } from './testDb.ts';
import {
  addShop,
  NOW,
  readyDb,
  sale,
  shopWithStock,
  t2Cart,
} from './testShop.ts';

beforeAll(async () => {
  await initI18n('en');
  i18n.addResourceBundle(
    'en',
    'translation',
    await loadAreaCatalog('office', 'en'),
  );
});

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = businessDate(NOW, TZ);
const YESTERDAY = businessDate(NOW - 86_400_000, TZ);
const row = { created_at: NOW, updated_at: NOW, deleted_at: null, rev: 1 };

async function sample(prefix = 'report') {
  const db = await readyDb(prefix);
  await addShop(db, { timezone: TZ });
  await seedSampleDay(db, TODAY, NOW);
  return db;
}

describe('report bundle (screens/16 ACs 1–3, 6)', () => {
  it('keeps a backdated sale out of a single-day hourly chart', async () => {
    const db = await readyDb('report-backdate');
    await addShop(db, { timezone: TZ });
    await db.sales.add({
      id: 'sale-backdated',
      invoice_no: 'A-A-1',
      invoice_seq: 1,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      customer_id: null,
      business_date: TODAY,
      created_at: NOW - 86_400_000,
      line_count: 0,
      items_qty_milli: 0,
      gross_total: 1000,
      item_discount_total: 0,
      subtotal: 1000,
      bill_discount_type: null,
      bill_discount_value: 0,
      bill_discount: 0,
      tax_rate_bp: 0,
      tax: 0,
      tax_inclusive: 0,
      rounding: 0,
      total: 1000,
      paid_total: 1000,
      udhaar_amount: 0,
      cash_tendered: 1000,
      change_given: 0,
      status: 'paid',
      replaces_sale_id: null,
      note: '',
    } as SyncedRow);
    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW, today: TODAY, timeZone: TZ },
    );
    expect(bundle.summary.sold).toBe(1000);
    expect(
      bundle.summary.hourly.reduce((sum, hour) => sum + hour.sold, 0),
    ).toBe(0);
  });

  it('does not treat a voided sale as recent demand for slow movers', async () => {
    const db = await readyDb('report-slow-void');
    await addShop(db, { timezone: TZ });
    await db.products.add({
      id: 'slow-1',
      name_en: 'Slow item',
      sku: 'SLOW-1',
      price: 1000,
      avg_cost: 500,
      track_stock: 1,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.stock_levels.put({ product_id: 'slow-1', on_hand_milli: 1000 });
    await db.stock_movements.add({
      id: 'move-sale',
      product_id: 'slow-1',
      qty_delta_milli: -1000,
      reason_code: 'sale',
      ref_type: 'sale',
      ref_id: 'sale-voided',
      business_date: TODAY,
      created_at: NOW,
    } as never);
    await db.sale_voids.add({
      id: 'void-1',
      sale_id: 'sale-voided',
      reason: 'test',
      replacement_sale_id: null,
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW,
    } as never);
    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW, today: TODAY, timeZone: TZ },
    );
    expect(bundle.products.slowMovers.map((row) => row.product.id)).toContain(
      'slow-1',
    );
  });

  it('backfills last_sold_date without clobbering the current on-hand value', async () => {
    const db = await readyDb('report-slow-backfill');
    await addShop(db, { timezone: TZ });
    await db.products.add({
      id: 'legacy-level',
      name_en: 'Legacy item',
      sku: 'LEGACY-1',
      price: 1000,
      avg_cost: 500,
      track_stock: 1,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.stock_levels.put({
      product_id: 'legacy-level',
      on_hand_milli: 7,
    });
    await db.sale_lines.add({
      id: 'legacy-line',
      sale_id: 'legacy-sale',
      product_id: 'legacy-level',
      business_date: addDays(TODAY, -5),
      qty_milli: 1000,
      unit_price: 1000,
      gross: 1000,
      created_at: NOW,
    } as never);
    // Older v1.2.13–16 code could stamp `null` on a legacy row even though it had
    // sales. The report must still use the date computed by this backfill pass.
    await db.products.add({
      id: 'corrupt-null',
      name_en: 'Corrupt null',
      sku: 'NULL-1',
      price: 1000,
      avg_cost: 500,
      track_stock: 1,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.stock_levels.put({
      product_id: 'corrupt-null',
      on_hand_milli: 7,
      last_sold_date: null,
    });
    await db.sale_lines.add({
      id: 'corrupt-null-line',
      sale_id: 'corrupt-null-sale',
      product_id: 'corrupt-null',
      business_date: addDays(TODAY, -45),
      qty_milli: 1000,
      unit_price: 1000,
      gross: 1000,
      created_at: NOW,
    } as never);
    await db.products.add({
      id: 'stale-date',
      name_en: 'Stale date',
      sku: 'STALE-1',
      price: 1000,
      avg_cost: 500,
      track_stock: 1,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.stock_levels.put({
      product_id: 'stale-date',
      on_hand_milli: 7,
      last_sold_date: addDays(TODAY, -60),
    });
    await db.sale_lines.add({
      id: 'stale-date-line',
      sale_id: 'stale-date-sale',
      product_id: 'stale-date',
      business_date: addDays(TODAY, -45),
      qty_milli: 1000,
      unit_price: 1000,
      gross: 1000,
      created_at: NOW,
    } as never);
    const slow = await slowMoversReport(db, TODAY);
    expect(await db.stock_levels.get('legacy-level')).toMatchObject({
      on_hand_milli: 7,
      last_sold_date: addDays(TODAY, -5),
    });
    expect(
      slow.find((row) => row.product.id === 'corrupt-null')?.lastSale,
    ).toBe(addDays(TODAY, -45));
    // A null that predates the scan is the old corrupt-cache value and is repaired;
    // a null written by a concurrent void during the scan is not (POS-L1).
    expect(await db.stock_levels.get('corrupt-null')).toMatchObject({
      on_hand_milli: 7,
      last_sold_date: addDays(TODAY, -45),
    });
    expect(slow.find((row) => row.product.id === 'stale-date')?.lastSale).toBe(
      addDays(TODAY, -45),
    );
    // The next report must not regress after the one-time scan filled the legacy row.
    const again = await slowMoversReport(db, TODAY);
    expect(
      again.find((row) => row.product.id === 'corrupt-null')?.lastSale,
    ).toBe(addDays(TODAY, -45));
  });

  it('does not resurrect a date nulled by a void during the backfill scan', async () => {
    const db = await readyDb('report-concurrent-void');
    await addShop(db, { timezone: TZ });
    for (const id of ['legacy-scan', 'voided-during-scan']) {
      await db.products.add({
        id,
        name_en: id,
        sku: id.toUpperCase(),
        price: 1000,
        avg_cost: 500,
        track_stock: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
        rev: 1,
      } as never);
      await db.stock_levels.put({
        product_id: id,
        on_hand_milli: 7,
        ...(id === 'voided-during-scan'
          ? { last_sold_date: addDays(TODAY, -60) }
          : {}),
      });
    }
    await db.sale_lines.add({
      id: 'voided-during-scan-line',
      sale_id: 'voided-during-scan-sale',
      product_id: 'voided-during-scan',
      business_date: addDays(TODAY, -45),
      qty_milli: 1000,
      unit_price: 1000,
      gross: 1000,
      created_at: NOW,
    } as never);

    // The pre-scan row still has a date; the concurrent void sets it to null
    // before the write transaction re-reads. The old repair branch saw only the
    // fresh null and wrote the scanned date back, undoing the void.
    const real = db.stock_levels.bulkGet;
    let calls = 0;
    const spy = vi
      .spyOn(db.stock_levels, 'bulkGet')
      .mockImplementation((ids) => {
        calls += 1;
        if (calls !== 2) return real.call(db.stock_levels, ids);
        return (async () => {
          await db.stock_levels.update('voided-during-scan', {
            last_sold_date: null,
          });
          return real.call(db.stock_levels, ids);
        })() as ReturnType<typeof db.stock_levels.bulkGet>;
      });

    await slowMoversReport(db, TODAY);
    spy.mockRestore();
    expect(await db.stock_levels.get('voided-during-scan')).toMatchObject({
      on_hand_milli: 7,
      last_sold_date: null,
    });
  });

  it('finds slow movers from indexed sale lines, not a lifetime movement scan', async () => {
    const db = await readyDb('report-slow-lines');
    await addShop(db, { timezone: TZ });
    const old = addDays(TODAY, -45);
    const recent = addDays(TODAY, -10);
    const product = (id: string, name: string) =>
      ({
        id,
        name_en: name,
        sku: id.toUpperCase(),
        price: 1000,
        avg_cost: 500,
        track_stock: 1,
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
        rev: 1,
      }) as never;
    await db.products.bulkAdd([
      product('slow-lines', 'Old sale'),
      product('recent-lines', 'Recent sale'),
    ]);
    await db.stock_levels.bulkPut([
      { product_id: 'slow-lines', on_hand_milli: 1000 },
      { product_id: 'recent-lines', on_hand_milli: 1000 },
    ]);
    const line = (id: string, productId: string, date: string) =>
      ({
        id,
        sale_id: `sale-${id}`,
        product_id: productId,
        business_date: date,
        qty_milli: 1000,
        unit_price: 1000,
        gross: 1000,
        discount: 0,
        net: 1000,
        unit_cost_snapshot: 500,
        created_at: NOW,
      }) as never;
    // Deliberately no stock_movements rows: the last-sale dates must come from the
    // indexed sale lines, so this test fails if the function starts walking every
    // movement again.
    await db.sale_lines.bulkAdd([
      line('old-line', 'slow-lines', old),
      line('recent-line', 'recent-lines', recent),
    ]);
    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW, today: TODAY, timeZone: TZ },
    );
    const slow = bundle.products.slowMovers;
    expect(slow.map((row) => row.product.id)).toContain('slow-lines');
    expect(slow.map((row) => row.product.id)).not.toContain('recent-lines');
    expect(slow.find((row) => row.product.id === 'slow-lines')?.lastSale).toBe(
      old,
    );
    // Legacy levels had no date; the first report backfills and persists them.
    expect((await db.stock_levels.get('slow-lines'))?.last_sold_date).toBe(old);
    expect((await db.stock_levels.get('recent-lines'))?.last_sold_date).toBe(
      recent,
    );
  });

  it('ignores a void older than the 30-day window when reporting the last sale (SYNC-L8)', async () => {
    const db = await readyDb('report-slow-old-void');
    await addShop(db, { timezone: TZ });
    await db.products.add({
      id: 'slow-old',
      name_en: 'Old item',
      sku: 'SLOW-OLD',
      price: 1000,
      avg_cost: 500,
      track_stock: 1,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.stock_levels.put({ product_id: 'slow-old', on_hand_milli: 1000 });
    const voidedDate = addDays(TODAY, -60);
    const lastReal = addDays(TODAY, -100);
    const line = (id: string, saleId: string, date: string) =>
      ({
        id,
        sale_id: saleId,
        product_id: 'slow-old',
        business_date: date,
        qty_milli: 1000,
        unit_price: 1000,
        gross: 1000,
        discount: 0,
        net: 1000,
        unit_cost_snapshot: 500,
        created_at: NOW,
      }) as never;
    await db.sale_lines.bulkAdd([
      line('line-voided', 'sale-voided', voidedDate),
      line('line-real', 'sale-real', lastReal),
    ]);
    await db.sale_voids.add({
      id: 'void-old',
      sale_id: 'sale-voided',
      reason: 'test',
      replacement_sale_id: null,
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: voidedDate,
      created_at: NOW,
    } as never);
    const slow = await slowMoversReport(db, TODAY);
    expect(slow.find((row) => row.product.id === 'slow-old')?.lastSale).toBe(
      lastReal,
    );
    // The voided newest line is skipped by the backfill as well.
    expect((await db.stock_levels.get('slow-old'))?.last_sold_date).toBe(
      lastReal,
    );
  });

  it('leaves a voided sale and its payout out of the payment mix', async () => {
    const db = await readyDb('report-void-mix');
    const base = {
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      customer_id: null,
      business_date: TODAY,
      created_at: NOW,
      line_count: 0,
      items_qty_milli: 0,
      gross_total: 0,
      item_discount_total: 0,
      subtotal: 0,
      bill_discount_type: null,
      bill_discount_value: 0,
      bill_discount: 0,
      tax_rate_bp: 0,
      tax: 0,
      tax_inclusive: 0,
      rounding: 0,
      paid_total: 0,
      udhaar_amount: 0,
      cash_tendered: 0,
      change_given: 0,
      replaces_sale_id: null,
      note: '',
    };
    await db.sales.bulkAdd([
      {
        ...base,
        id: 'sale-voided',
        invoice_no: 'A-A-1',
        invoice_seq: 1,
        total: 1000,
        status: 'void',
      },
      {
        ...base,
        id: 'sale-live',
        invoice_no: 'A-A-2',
        invoice_seq: 2,
        total: 2000,
        status: 'paid',
      },
    ] as SyncedRow[]);
    const payment = {
      cash_tendered: null,
      change_given: null,
      reference: '',
      refund_id: null,
      purchase_id: null,
      supplier_return_id: null,
      party_type: null,
      party_id: null,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW,
    };
    await db.payments.bulkAdd([
      {
        ...payment,
        id: 'pay-void-sale',
        direction: 'in',
        method: 'cash',
        purpose: 'sale',
        amount: 1000,
        sale_id: 'sale-voided',
      },
      {
        ...payment,
        id: 'pay-void-out',
        direction: 'out',
        method: 'cash',
        purpose: 'void',
        amount: 1000,
        sale_id: 'sale-voided',
      },
      {
        ...payment,
        id: 'pay-live',
        direction: 'in',
        method: 'card',
        purpose: 'sale',
        amount: 2000,
        sale_id: 'sale-live',
      },
    ] as SyncedRow[]);
    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW + 10, today: TODAY },
    );
    expect(bundle.summary.paymentMix).toEqual({
      cash: 0,
      card: 2000,
      bank_wallet: 0,
      udhaar: 0,
    });
  });

  it('validates report ranges and fills defaults', async () => {
    expect(reportDays('nope', TODAY)).toEqual([]);
    // A custom range is not capped at one year.
    const longRange = reportDays('2025-01-01', '2026-06-01');
    expect(longRange).toHaveLength(517);
    expect(longRange[0]).toBe('2025-01-01');
    expect(longRange.at(-1)).toBe('2026-06-01');
    expect(reportDays(TODAY, TODAY)).toEqual([TODAY]);
    expect(reportDays('2026-10-28', '2026-10-27')).toEqual([]);
    const db = await sample('defaults');
    const bundle = await reportBundle(db, { from: TODAY, to: TODAY });
    expect(bundle.summary.bills).toBe(2);
  });

  it('AC 1: Today sold, profit, expenses, mix and udhaar match the sample day', async () => {
    const db = await sample();
    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW + 10, today: TODAY },
    );
    expect(bundle.summary).toMatchObject({
      sold: 100000,
      bills: 2,
      avgBill: 50000,
      grossProfit: 40000,
      expenses: 5000,
      netProfit: 35000,
      udhaarGiven: 30000,
      udhaarReceived: 10000,
      tax: 0,
      grossSold: 150000,
      refundCount: 1,
      refunded: 50000,
      paymentMix: { cash: 70000, card: 0, bank_wallet: 0, udhaar: 30000 },
    });
    expect(bundle.summary.daily).toHaveLength(1);
    expect(bundle.summary.daily[0]).toMatchObject({
      date: TODAY,
      sold: 100000,
      bills: 2,
      grossProfit: 40000,
      expenses: 5000,
      netProfit: 35000,
    });
    expect(bundle.products.rows[0]).toMatchObject({
      name: 'Charger',
      qtyMilli: 2000,
      revenue: 100000,
      cost: 60000,
      profit: 40000,
    });
    expect(bundle.products.bestByQty[0]?.name).toBe('Charger');
    expect(bundle.expenses.rows).toMatchObject([
      { amount: 5000, shareBp: 10000 },
    ]);
    expect(bundle.staff).toMatchObject([
      {
        name: 'Adnan',
        bills: 2,
        sold: 150000,
        refunds: 1,
        refunded: 50000,
        netSold: 100000,
      },
    ]);
    expect(bundle.udhaar.totalOwed).toBe(20000);
    expect(bundle.udhaar.count).toBe(1);

    const filtered = await reportBundle(
      db,
      { from: TODAY, to: TODAY, deviceId: 'other' },
      { now: NOW + 10, today: TODAY },
    );
    expect(filtered.summary.sold).toBe(0);
    expect(filtered.staff).toEqual([]);
  });

  it('AC 2: T2 profit is exactly Rs 2,500.00', async () => {
    const { db, ctx, phone, buds } = await shopWithStock('t2');
    await addShop(db, { timezone: TZ, tax_rate_bp: 0 });
    const buds250 = { ...buds, avg_cost: 250000, last_cost: 250000 };
    await db.products.put(buds250);
    const cart = t2Cart(phone, buds250);
    await db.carts.put(cart);
    await completeSale(
      db,
      sale(cart, [{ method: 'cash', amount: 4300000 }], { saleId: 't2-sale' }),
      ctx,
      NOW,
    );
    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW + 10, today: TODAY },
    );
    expect(bundle.summary).toMatchObject({
      sold: 4300000,
      bills: 1,
      grossProfit: 250000,
      marginBp: 581,
      paymentMix: { cash: 4300000, card: 0, bank_wallet: 0, udhaar: 0 },
    });
    expect(bundle.products.rows.map((line) => line.name).sort()).toEqual([
      'Earbuds',
      'Galaxy A15',
    ]);
    expect(
      bundle.products.rows.reduce((sum, line) => sum + line.profit, 0),
    ).toBe(250000);
  });

  it('AC 3: a refund today reduces today, never yesterday', async () => {
    const db = await readyDb('refund-day');
    await addShop(db, { timezone: TZ });
    await db.sales.add({
      ...row,
      id: 'sale-yesterday',
      invoice_no: 'A-A-1',
      invoice_seq: 1,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: YESTERDAY,
      line_count: 1,
      items_qty_milli: 1000,
      gross_total: 100000,
      item_discount_total: 0,
      subtotal: 100000,
      bill_discount_type: null,
      bill_discount_value: 0,
      bill_discount: 0,
      tax_rate_bp: 0,
      tax: 0,
      tax_inclusive: 0,
      rounding: 0,
      total: 100000,
      paid_total: 100000,
      udhaar_amount: 0,
      cash_tendered: 100000,
      change_given: 0,
      status: 'paid',
      replaces_sale_id: null,
      note: '',
    } as SyncedRow);
    await db.sale_lines.add({
      id: 'line-yesterday',
      sale_id: 'sale-yesterday',
      line_no: 1,
      product_id: null,
      name_snapshot: 'Charger',
      sku_snapshot: '',
      qty_milli: 1000,
      unit_price: 100000,
      gross: 100000,
      discount_type: null,
      discount_value: 0,
      discount: 0,
      net: 100000,
      bill_discount_alloc: 0,
      tax_alloc: 0,
      rounding_alloc: 0,
      unit_cost_snapshot: 50000,
      below_cost: 0,
      serial: null,
      warranty_until: null,
      created_at: NOW - 86_400_000,
      business_date: YESTERDAY,
    } as SyncedRow);
    await db.refunds.add({
      id: 'refund-today',
      sale_id: 'sale-yesterday',
      kind: 'whole',
      reason: 'Faulty',
      method: 'cash',
      exact_amount: 100000,
      udhaar_part: 0,
      rounding: 0,
      amount: 100000,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 1,
    } as SyncedRow);
    await db.refund_lines.add({
      id: 'refund-line',
      refund_id: 'refund-today',
      sale_line_id: 'line-yesterday',
      qty_milli: 1000,
      amount: 100000,
      restock: 1,
      business_date: TODAY,
      created_at: NOW + 1,
    } as SyncedRow);

    const yesterday = await reportBundle(
      db,
      { from: YESTERDAY, to: YESTERDAY },
      { now: NOW + 10, today: TODAY },
    );
    expect(yesterday.summary).toMatchObject({
      sold: 100000,
      bills: 1,
      grossProfit: 50000,
    });
    const today = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW + 10, today: TODAY },
    );
    expect(today.summary).toMatchObject({
      sold: -100000,
      bills: 0,
      grossProfit: -50000,
      refunded: 100000,
      paymentMix: { cash: -100000, udhaar: 0 },
    });
    expect(today.products.rows[0]).toMatchObject({
      name: 'Charger',
      qtyMilli: -1000,
      revenue: -100000,
      profit: -50000,
    });
    expect(reportCsv('products', today)).toContain('0.00');
  });

  it('keeps partial refunds across month chunks cumulative, not double-counted', async () => {
    const db = await readyDb('refund-months');
    await addShop(db, { timezone: TZ });
    const at = (date: string) => Date.parse(`${date}T12:00:00Z`);
    await db.sales.add({
      ...row,
      id: 'sale-jan',
      invoice_no: 'A-A-10',
      invoice_seq: 10,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-01-31',
      created_at: at('2026-01-31'),
      line_count: 1,
      items_qty_milli: 3000,
      gross_total: 600000,
      item_discount_total: 0,
      subtotal: 600000,
      bill_discount_type: null,
      bill_discount_value: 0,
      bill_discount: 0,
      tax_rate_bp: 0,
      tax: 0,
      tax_inclusive: 0,
      rounding: 0,
      total: 600000,
      paid_total: 600000,
      udhaar_amount: 0,
      cash_tendered: 600000,
      change_given: 0,
      status: 'paid',
      replaces_sale_id: null,
      note: '',
    } as SyncedRow);
    await db.sale_lines.add({
      ...row,
      id: 'line-jan',
      sale_id: 'sale-jan',
      line_no: 1,
      product_id: null,
      name_snapshot: 'Phone',
      sku_snapshot: '',
      qty_milli: 3000,
      unit_price: 200000,
      gross: 600000,
      discount_type: null,
      discount_value: 0,
      discount: 0,
      net: 600000,
      bill_discount_alloc: 0,
      tax_alloc: 0,
      rounding_alloc: 0,
      unit_cost_snapshot: 100000,
      below_cost: 0,
      serial: null,
      warranty_until: null,
      business_date: '2026-01-31',
    } as SyncedRow);
    for (const [index, date] of ['2026-02-10', '2026-03-10'].entries()) {
      const id = `refund-${index + 1}`;
      await db.refunds.add({
        id,
        sale_id: 'sale-jan',
        kind: 'partial',
        reason: 'Faulty',
        method: 'cash',
        exact_amount: 200000,
        udhaar_part: 0,
        rounding: 0,
        amount: 200000,
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: date,
        created_at: at(date),
      } as SyncedRow);
      await db.refund_lines.add({
        id: `${id}-line`,
        refund_id: id,
        sale_line_id: 'line-jan',
        qty_milli: 1000,
        amount: 200000,
        restock: 1,
        business_date: date,
        created_at: at(date),
      } as SyncedRow);
    }

    const january = await reportBundle(
      db,
      { from: '2026-01-01', to: '2026-01-31' },
      { now: at('2026-03-31'), today: '2026-03-31', timeZone: TZ },
    );
    expect(january.summary).toMatchObject({
      sold: 600000,
      bills: 1,
      grossProfit: 300000,
      refunded: 0,
    });
    const march = await reportBundle(
      db,
      { from: '2026-03-01', to: '2026-03-31' },
      { now: at('2026-03-31'), today: '2026-03-31', timeZone: TZ },
    );
    expect(march.summary).toMatchObject({
      grossSold: 0,
      sold: -200000,
      grossProfit: -100000,
      refunded: 200000,
      refundCount: 1,
    });
    const all = await reportBundle(
      db,
      { from: '2026-01-01', to: '2026-03-31' },
      { now: at('2026-03-31'), today: '2026-03-31', timeZone: TZ },
    );
    expect(all.summary).toMatchObject({
      sold: 200000,
      bills: 1,
      grossProfit: 100000,
      refunded: 400000,
      refundCount: 2,
    });
    expect(all.products.rows[0]).toMatchObject({
      name: 'Phone',
      qtyMilli: 1000,
      revenue: 200000,
      profit: 100000,
    });
  });

  it('covers every tab CSV, mixed payment methods, aging buckets and voids', async () => {
    const db = await sample('coverage');
    await db.categories.add({
      id: 'cat-1',
      name_en: 'Accessories',
      name_ur: 'لوازمات',
      color: 't1',
      sort_order: 1,
      ...row,
    } as never);
    await db.products.add({
      ...row,
      id: 'case-1',
      name_en: 'Case',
      name_ur: 'کیس',
      sku: 'CASE-1',
      brand: 'BrandX',
      category_id: 'cat-1',
      unit: 'pc',
      price: 30000,
      last_cost: 10000,
      avg_cost: 10000,
      min_stock_milli: 0,
      track_stock: 1,
      tax_rate_bp: null,
      track_serial: 0,
      warranty_days: 0,
      pack_size_milli: null,
      image_key: null,
      notes: '',
    } as never);
    await db.products.add({
      ...row,
      id: 'slow-1',
      name_en: 'Slow cable',
      name_ur: '',
      sku: 'SLOW-1',
      brand: '',
      category_id: null,
      unit: 'pc',
      price: 10000,
      last_cost: 5000,
      avg_cost: 5000,
      min_stock_milli: 0,
      track_stock: 1,
      tax_rate_bp: null,
      track_serial: 0,
      warranty_days: 0,
      pack_size_milli: null,
      image_key: null,
      notes: '',
    } as never);
    await db.stock_levels.put({ product_id: 'slow-1', on_hand_milli: 5000 });
    await db.products.add({
      ...row,
      id: 'nulls-1',
      name_en: 'Nulls',
      name_ur: '',
      sku: 'NULL-1',
      brand: '',
      category_id: null,
      unit: 'pc',
      price: 1000,
      last_cost: null,
      avg_cost: null,
      min_stock_milli: null,
      track_stock: 1,
      tax_rate_bp: null,
      track_serial: 0,
      warranty_days: 0,
      pack_size_milli: null,
      image_key: null,
      notes: '',
    } as never);
    await db.stock_levels.put({ product_id: 'nulls-1', on_hand_milli: 0 });
    await db.sales.add({
      ...row,
      id: 'sale-cov',
      invoice_no: 'A-A-9',
      invoice_seq: 9,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      customer_id: null,
      business_date: TODAY,
      line_count: 1,
      items_qty_milli: 1000,
      gross_total: 30000,
      item_discount_total: 0,
      subtotal: 30000,
      bill_discount_type: null,
      bill_discount_value: 0,
      bill_discount: 0,
      tax_rate_bp: 0,
      tax: 0,
      tax_inclusive: 0,
      rounding: 0,
      total: 30000,
      paid_total: 30000,
      udhaar_amount: 0,
      cash_tendered: 0,
      change_given: 0,
      status: 'paid',
      replaces_sale_id: null,
      note: '',
    } as SyncedRow);
    await db.sale_lines.add({
      id: 'line-cov',
      sale_id: 'sale-cov',
      line_no: 1,
      product_id: 'case-1',
      name_snapshot: 'Case',
      sku_snapshot: 'CASE-1',
      qty_milli: 1000,
      unit_price: 30000,
      gross: 30000,
      discount_type: null,
      discount_value: 0,
      discount: 0,
      net: 30000,
      bill_discount_alloc: 0,
      tax_alloc: 0,
      rounding_alloc: 0,
      unit_cost_snapshot: 10000,
      below_cost: 0,
      serial: null,
      warranty_until: null,
      created_at: NOW + 2,
      business_date: TODAY,
    } as SyncedRow);
    await db.payments.bulkAdd([
      {
        id: 'pay-card',
        direction: 'in',
        method: 'card',
        purpose: 'sale',
        amount: 20000,
        cash_tendered: null,
        change_given: null,
        reference: '',
        sale_id: 'sale-cov',
        refund_id: null,
        purchase_id: null,
        supplier_return_id: null,
        party_type: null,
        party_id: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: TODAY,
        created_at: NOW + 2,
      },
      {
        id: 'pay-bank',
        direction: 'in',
        method: 'bank_wallet',
        purpose: 'sale',
        amount: 10000,
        cash_tendered: null,
        change_given: null,
        reference: '',
        sale_id: 'sale-cov',
        refund_id: null,
        purchase_id: null,
        supplier_return_id: null,
        party_type: null,
        party_id: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: TODAY,
        created_at: NOW + 2,
      },
      {
        id: 'pay-void',
        direction: 'out',
        method: 'cash',
        purpose: 'void',
        amount: 5000,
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
        business_date: TODAY,
        created_at: NOW + 3,
      },
    ] as SyncedRow[]);
    await db.sale_voids.add({
      id: 'void-cov',
      sale_id: 'missing-sale',
      reason: 'Wrong Item',
      replacement_sale_id: null,
      device_id: 'dev-1',
      staff_id: 'st-2',
      business_date: TODAY,
      created_at: NOW + 3,
    } as SyncedRow);
    await db.stock_movements.add({
      id: 'mv-cov-sale',
      product_id: 'case-1',
      qty_delta_milli: -1000,
      reason_code: 'sale',
      ref_type: 'sale',
      ref_id: 'sale-cov',
      unit_cost: null,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 2,
    } as SyncedRow);
    await db.customers.bulkAdd([
      {
        ...row,
        id: 'cust-8',
        name: 'Eight Days',
        phone: '',
        address: '',
        note: '',
        credit_limit: null,
        hard_limit: 0,
      },
      {
        ...row,
        id: 'cust-31',
        name: 'Thirty One',
        phone: '0300',
        address: '',
        note: '',
        credit_limit: null,
        hard_limit: 0,
      },
      {
        ...row,
        id: 'cust-60',
        name: 'Sixty Plus',
        phone: '0301',
        address: '',
        note: '',
        credit_limit: null,
        hard_limit: 0,
      },
      {
        ...row,
        id: 'cust-neg',
        name: 'In Credit',
        phone: '',
        address: '',
        note: '',
        credit_limit: null,
        hard_limit: 0,
      },
    ] as never[]);
    await db.party_balances.bulkAdd([
      {
        party_type: 'customer',
        party_id: 'cust-8',
        balance: 800,
        last_activity_at: NOW,
        oldest_unpaid_at: NOW - 10 * 86_400_000,
      },
      {
        party_type: 'customer',
        party_id: 'cust-31',
        balance: 3100,
        last_activity_at: NOW,
        oldest_unpaid_at: NOW - 40 * 86_400_000,
      },
      {
        party_type: 'customer',
        party_id: 'cust-60',
        balance: 6000,
        last_activity_at: NOW,
        oldest_unpaid_at: NOW - 70 * 86_400_000,
      },
      {
        party_type: 'customer',
        party_id: 'cust-neg',
        balance: -100,
        last_activity_at: NOW,
        oldest_unpaid_at: null,
      },
      {
        party_type: 'customer',
        party_id: 'missing-customer',
        balance: 100,
        last_activity_at: NOW,
        oldest_unpaid_at: NOW,
      },
    ]);
    await db.expenses.add({
      id: 'expense-missing-category',
      category_id: 'missing-category',
      amount: 1000,
      method: 'cash',
      payee: 'K-Electric',
      note: 'Orphan category expense',
      reverses_id: null,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 4,
    } as SyncedRow);
    await db.day_closes.add({
      id: 'dc-cov',
      device_id: 'dev-1',
      branch_id: 'br-1',
      staff_id: 'st-1',
      business_date: TODAY,
      period_start: 0,
      period_end: NOW,
      opening_cash: 0,
      cash_sales: 0,
      udhaar_cash_in: 0,
      pay_ins: 0,
      supplier_cash_in: 0,
      cash_refunds: 0,
      cash_expenses: 0,
      supplier_cash_out: 0,
      pay_outs: 0,
      expected_cash: 100000,
      counted_cash: 99000,
      difference: -1000,
      denominations_json: null,
      note: 'Short, counted twice',
      created_at: NOW + 5,
    } as SyncedRow);
    await db.day_closes.add({
      id: 'dc-null-note',
      device_id: 'missing-device',
      branch_id: 'br-1',
      staff_id: 'missing-staff',
      business_date: TODAY,
      period_start: 0,
      period_end: NOW,
      opening_cash: 0,
      cash_sales: 0,
      udhaar_cash_in: 0,
      pay_ins: 0,
      supplier_cash_in: 0,
      cash_refunds: 0,
      cash_expenses: 0,
      supplier_cash_out: 0,
      pay_outs: 0,
      expected_cash: 100,
      counted_cash: 100,
      difference: 0,
      denominations_json: null,
      note: null,
      created_at: NOW - 1,
    } as SyncedRow);

    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW + 10, today: TODAY },
    );
    expect(bundle.summary.paymentMix).toMatchObject({
      cash: 70000,
      card: 20000,
      bank_wallet: 10000,
      udhaar: 30000,
    });
    expect(bundle.products.categories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'cat-1', name: 'Accessories' }),
        expect.objectContaining({ key: 'none' }),
      ]),
    );
    expect(bundle.products.brands.map((brand) => brand.key).sort()).toEqual([
      '',
      'BrandX',
    ]);
    expect(bundle.products.slowMovers.map((row) => row.product.id)).toEqual([
      'slow-1',
    ]);
    expect(
      bundle.udhaar.buckets.map((bucket) => [bucket.key, bucket.count]),
    ).toEqual([
      ['promise', 0],
      ['0-7', 1],
      ['8-30', 1],
      ['31-60', 1],
      ['60+', 1],
    ]);
    expect(bundle.staff.find((row) => row.staffId === 'st-2')).toMatchObject({
      name: '',
      voids: 1,
      voided: 0,
    });
    expect(bundle.dayCloses.rows[0]?.close.note).toBe('Short, counted twice');
    expect(bundle.expenses.rows.some((row) => row.category === null)).toBe(
      true,
    );
    expect(bundle.expenses.entries).toContainEqual(
      expect.objectContaining({
        id: 'expense-missing-category',
        payee: 'K-Electric',
        note: 'Orphan category expense',
        amount: 1000,
        category: null,
      }),
    );

    expect(
      reportCsv('stock', bundle, { includeCost: false }).split('\r\n')[0],
    ).toBe('product,sku,on_hand,min_stock,status');
    const stockCsv = reportCsv('stock', bundle);
    expect(stockCsv).toContain('Slow cable');
    expect(stockCsv).toContain('250.00');
    expect(reportCsv('products', bundle, { includeCost: false })).toContain(
      'Case',
    );
    expect(reportCsv('products', bundle)).toContain('66.67');
    const summaryHeader = reportCsv('summary', bundle, {
      includeCost: false,
    }).split('\r\n')[0];
    expect(summaryHeader).not.toContain('gross_profit');
    expect(summaryHeader).not.toContain('net_profit');
    expect(reportCsv('summary', bundle).split('\r\n')[0]).toContain(
      'gross_profit',
    );
    expect(reportCsv('udhaar', bundle)).toContain('Sixty Plus');
    expect(reportCsv('staff', bundle)).toContain('Adnan');
    const closesCsv = reportCsv('day_closes', bundle);
    expect(closesCsv).toContain('"Short, counted twice"');
    const restrictedCloses = reportCsv('day_closes', bundle, {
      includeCost: true,
      showExpected: false,
    });
    expect(restrictedCloses.split('\r\n')[0]).toBe('date,device,cashier,note');
    expect(restrictedCloses).toContain('"Short, counted twice"');
    expect(restrictedCloses).not.toContain('1000.00');
    expect(restrictedCloses).not.toContain('990.00');
    expect(restrictedCloses).not.toContain('-10.00');
    expect(reportCsv('expenses', bundle)).toContain('Uncategorized');
    expect(reportTotal('summary', bundle)).toBe(bundle.summary.sold);
    expect(reportTotal('products', bundle)).toBeGreaterThan(0);
    expect(reportTotal('stock', bundle)).toBe(bundle.stock.value);
    expect(reportTotal('udhaar', bundle)).toBe(bundle.udhaar.totalOwed);
    expect(reportTotal('staff', bundle)).toBeGreaterThan(0);
    expect(reportTotal('day_closes', bundle)).toBe(-1000);
    expect(reportTotal('expenses', bundle)).toBe(bundle.expenses.total);
  });

  it('AC 6: every tab has its documented CSV header and rupees with two decimals', async () => {
    const db = await sample('csv');
    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW + 10, today: TODAY },
    );
    expect(reportCsv('summary', bundle).split('\r\n')[0]).toBe(
      'date,bills,sold,gross_profit,expenses,net_profit,udhaar_given,udhaar_received,tax_collected,cash,card,bank_wallet,udhaar',
    );
    expect(reportCsv('products', bundle).split('\r\n')[0]).toBe(
      'product,sku,qty_sold,revenue,cost,profit,margin_pct',
    );
    expect(
      reportCsv('products', bundle, { includeCost: false }).split('\r\n')[0],
    ).toBe('product,sku,qty_sold,revenue');
    expect(reportCsv('stock', bundle).split('\r\n')[0]).toBe(
      'product,sku,on_hand,min_stock,avg_cost,stock_value,status',
    );
    expect(reportCsv('udhaar', bundle).split('\r\n')[0]).toBe(
      'bucket,name,phone,balance,age_days,promise_date',
    );
    expect(reportCsv('staff', bundle).split('\r\n')[0]).toBe(
      'cashier,bills,sold,discounts,refunds,refunded_amount,cancelled_bills,cancelled_amount,net_sold',
    );
    expect(reportCsv('day_closes', bundle).split('\r\n')[0]).toBe(
      'date,device,cashier,expected,counted,difference,note',
    );
    expect(
      reportCsv('day_closes', bundle, {
        includeCost: true,
        showExpected: false,
      }).split('\r\n')[0],
    ).toBe('date,device,cashier,note');
    expect(reportCsv('expenses', bundle).split('\r\n')[0]).toBe(
      'category,amount,share_pct',
    );
    const summary = reportCsv('summary', bundle).split('\r\n');
    const todayRow = summary.find((line) => line.startsWith(`${TODAY},`));
    expect(todayRow?.split(',')[2]).toBe('1000.00');
    expect(summary.at(-1)?.split(',')[0]).toBe('TOTAL');
    expect(summary.at(-1)?.split(',')[2]).toBe('1000.00');
    const product = reportCsv('products', bundle).split('\r\n')[1];
    expect(product?.split(',')[3]).toBe('1000.00');
    const expense = reportCsv('expenses', bundle).split('\r\n')[1];
    expect(expense?.split(',')[1]).toBe('50.00');
  });
});

describe('report tabs (screens/16)', () => {
  it('stock value, attention, movements and supplier return differences', async () => {
    const db = await readyDb('stock-tab');
    await addShop(db, { timezone: TZ });
    const ctx = await ledgerContext(db, 'st-1');
    const tracked = await saveNewProduct(
      db,
      {
        name_en: 'Cable',
        sku: 'CBL-1',
        price: 50000,
        cost: 30000,
        opening_milli: 5000,
        min_stock_milli: 6000,
        track_stock: true,
      },
      ctx,
      { now: NOW },
    );
    const out = await saveNewProduct(
      db,
      {
        name_en: 'Empty',
        sku: 'EMP-1',
        price: 10000,
        cost: 5000,
        opening_milli: 0,
        track_stock: true,
      },
      ctx,
      { now: NOW + 1 },
    );
    await db.products.add({
      ...row,
      id: 'negative-product',
      name_en: 'Negative',
      name_ur: '',
      sku: 'NEG-1',
      brand: '',
      category_id: null,
      unit: 'pc',
      price: 10000,
      last_cost: 5000,
      avg_cost: 5000,
      min_stock_milli: 0,
      track_stock: 1,
      tax_rate_bp: null,
      track_serial: 0,
      warranty_days: 0,
      pack_size_milli: null,
      image_key: null,
      notes: '',
    } as never);
    await db.stock_levels.put({
      product_id: 'negative-product',
      on_hand_milli: -500,
    });
    await db.stock_movements.bulkAdd([
      {
        id: 'mv-sale',
        product_id: tracked.id,
        qty_delta_milli: -1000,
        reason_code: 'sale',
        ref_type: 'sale',
        ref_id: null,
        unit_cost: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: TODAY,
        created_at: NOW - 100,
      },
      {
        id: 'mv-damaged',
        product_id: tracked.id,
        qty_delta_milli: -500,
        reason_code: 'damaged',
        ref_type: 'adjustment',
        ref_id: null,
        unit_cost: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: TODAY,
        created_at: NOW - 50,
      },
    ] as SyncedRow[]);
    await db.suppliers.add({
      ...row,
      id: 'sup-1',
      name: 'Ali Traders',
      phone: '',
      address: '',
      note: '',
    } as never);
    await db.supplier_returns.add({
      id: 'ret-1',
      supplier_id: 'sup-1',
      purchase_id: null,
      reason: 'Faulty',
      total: 105000,
      refund_received: 0,
      refund_method: null,
      line_count: 1,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW - 20,
    } as SyncedRow);
    await db.supplier_return_lines.add({
      id: 'ret-line-1',
      return_id: 'ret-1',
      line_no: 1,
      product_id: tracked.id,
      purchase_line_id: null,
      qty_milli: 3000,
      unit_credit: 35000,
      line_total: 105000,
      cost_snapshot: 30000,
      created_at: NOW - 20,
    } as SyncedRow);

    await db.supplier_returns.add({
      id: 'ret-2',
      supplier_id: 'missing-supplier',
      purchase_id: null,
      reason: 'Unsold',
      total: 50000,
      refund_received: 0,
      refund_method: null,
      line_count: 0,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW - 10,
    } as SyncedRow);
    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW + 10, today: TODAY },
    );
    expect(bundle.stock.value).toBe(150000);
    expect(bundle.stock.lowStock.map((item) => item.product.id)).toEqual([
      tracked.id,
    ]);
    expect(bundle.stock.outOfStock.map((item) => item.product.id)).toEqual([
      out.id,
    ]);
    expect(bundle.stock.negativeStock.map((item) => item.product.id)).toEqual([
      'negative-product',
    ]);
    expect(bundle.stock.attention).toHaveLength(3);
    expect(bundle.stock.movements).toMatchObject([
      { reason: 'opening', count: 1, inQty: 5000, netQty: 5000 },
      { reason: 'sale', count: 1, outQty: 1000, netQty: -1000 },
      { reason: 'damaged', count: 1, outQty: 500, netQty: -500 },
    ]);
    expect(bundle.stock.supplierReturns).toMatchObject({
      count: 2,
      credit: 155000,
      difference: 65000,
    });
    expect(
      bundle.stock.items.find((item) => item.product.id === out.id),
    ).toMatchObject({
      status: 'out',
      onHand: 0,
    });
  });

  it('udhaar aging, staff voids and day-close totals', async () => {
    const db = await sample('aging');
    await db.promises.add({
      id: 'promise-1',
      customer_id: (await db.customers.toCollection().first())?.id as string,
      promised_on: YESTERDAY,
      amount: 10000,
      status: 'open',
      ...row,
    } as never);
    await db.promises.add({
      id: 'promise-2',
      customer_id: (await db.customers.toCollection().first())?.id as string,
      promised_on: TODAY,
      amount: 5000,
      status: 'open',
      ...row,
      created_at: NOW + 1,
    } as never);
    const customer = await db.customers.toCollection().first();
    await db.sale_voids.add({
      id: 'void-1',
      sale_id: 'missing-sale',
      reason: 'Wrong Item',
      replacement_sale_id: null,
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 1,
    } as SyncedRow);
    await db.day_closes.bulkAdd([
      {
        id: 'dc-1',
        device_id: 'dev-1',
        branch_id: 'br-1',
        staff_id: 'st-1',
        business_date: YESTERDAY,
        period_start: 0,
        period_end: NOW - 86_400_000,
        opening_cash: 0,
        cash_sales: 0,
        udhaar_cash_in: 0,
        pay_ins: 0,
        supplier_cash_in: 0,
        cash_refunds: 0,
        cash_expenses: 0,
        supplier_cash_out: 0,
        pay_outs: 0,
        expected_cash: 100000,
        counted_cash: 99000,
        difference: -1000,
        denominations_json: null,
        note: 'Short',
        created_at: NOW - 86_400_000,
      },
      {
        id: 'dc-2',
        device_id: 'dev-1',
        branch_id: 'br-1',
        staff_id: 'st-1',
        business_date: TODAY,
        period_start: NOW - 86_400_000,
        period_end: NOW,
        opening_cash: 0,
        cash_sales: 0,
        udhaar_cash_in: 0,
        pay_ins: 0,
        supplier_cash_in: 0,
        cash_refunds: 0,
        cash_expenses: 0,
        supplier_cash_out: 0,
        pay_outs: 0,
        expected_cash: 50000,
        counted_cash: 51000,
        difference: 1000,
        denominations_json: null,
        note: '',
        created_at: NOW,
      },
    ] as SyncedRow[]);

    const bundle = await reportBundle(
      db,
      { from: YESTERDAY, to: TODAY },
      { now: NOW + 10, today: TODAY },
    );
    expect(bundle.udhaar.totalOwed).toBe(20000);
    expect(
      bundle.udhaar.buckets.find((bucket) => bucket.key === 'promise'),
    ).toMatchObject({
      total: 20000,
      count: 1,
    });
    expect(bundle.udhaar.top[0]?.customer.id).toBe(customer?.id);
    expect(bundle.staff[0]).toMatchObject({ voids: 1, voided: 0 });
    expect(bundle.dayCloses).toMatchObject({
      expected: 150000,
      counted: 150000,
      difference: 0,
      shortCount: 1,
      shortTotal: 1000,
      overCount: 1,
      overTotal: 1000,
    });
    expect(bundle.dayCloses.rows).toHaveLength(2);
  });
});

describe('per-tab report detail', () => {
  async function tiedProducts(prefix: string) {
    const db = await readyDb(prefix);
    await addShop(db, { timezone: TZ, created_at: NOW - 11 * 86_400_000 });
    const range = { from: addDays(TODAY, -10), to: TODAY };
    const days = reportDays(range.from, range.to);
    const keys = days.map((_, i) => String(i).padStart(2, '0'));
    for (const [i, date] of days.entries()) {
      const key = String(i).padStart(2, '0');
      const base = {
        business_date: date,
        created_at: NOW - (10 - i) * 86_400_000,
      };
      await db.categories.add({ ...row, id: key, name_en: key });
      await db.products.add({
        ...row,
        id: key,
        name_en: key,
        sku: key,
        brand: key,
        category_id: key,
        track_stock: 0,
        unit: 'pc',
        price: 12500,
      });
      await db.sales.add({
        ...base,
        id: key,
        staff_id: key,
        device_id: 'dev-1',
        status: 'paid',
        total: 12500,
      });
      await db.sale_lines.add({
        ...base,
        id: key,
        sale_id: key,
        product_id: key,
        qty_milli: 1000,
        unit_cost_snapshot: 6000,
        net: 12500,
      });
    }
    const options = {
      now: NOW,
      today: TODAY,
      timeZone: TZ,
      detail: ['products', 'staff'] as const,
      slowMovers: false,
    };
    return { db, range, days, keys, options };
  }

  it('keeps tied rankings and CSV rows stable when cached dates change', async () => {
    const { db, range, days, keys, options } =
      await tiedProducts('report-ties');
    const read = () => reportBundle(db, range, options);
    const cold = await read();
    const warm = await read();
    await db.kv.bulkDelete(days.slice(1).map(reportDayKey));
    const partial = await read();
    for (const bundle of [cold, warm, partial]) {
      const { bestByQty, bestByRevenue, bestByProfit, categories, brands } =
        bundle.products;
      for (const ranking of [bestByQty, bestByRevenue, bestByProfit]) {
        expect(ranking.map((item) => item.key)).toEqual(keys.slice(0, 10));
      }
      for (const rows of [bundle.products.rows, categories, brands]) {
        expect(rows.map((item) => item.key)).toEqual(keys);
      }
      expect(bundle.staff.map((item) => item.staffId)).toEqual(keys);
      expect(reportCsv('products', bundle)).toEqual(
        reportCsv('products', cold),
      );
    }
  });

  it('does not double count a cached date when a later read fails and is retried', async () => {
    const { db, range, days, options } = await tiedProducts('report-retry');
    const expected = await reportBundle(db, range, options);
    // Summary reads the middle days. Detail must fill two separate runs.
    await db.kv.bulkDelete(days.slice(1, -1).map(reportDayKey));
    const shared = { ...options, saleAggregateCache: {} };
    await reportBundle(db, range, { ...shared, summaryOnly: true });
    const where = db.sales.where.bind(db.sales);
    const reads = vi
      .spyOn(db.sales, 'where')
      .mockImplementationOnce(where)
      .mockImplementationOnce(() => {
        throw new Error('interrupted');
      });
    try {
      await expect(reportBundle(db, range, shared)).rejects.toThrow(
        'interrupted',
      );
    } finally {
      reads.mockRestore();
    }
    expect(await reportBundle(db, range, shared)).toEqual(expected);
  });

  it('computes only the requested detail section while sharing the same summary', async () => {
    const db = await sample('report-sections');
    const range = { from: TODAY, to: TODAY };
    const options = { now: NOW, today: TODAY, timeZone: TZ };
    const full = await reportBundle(db, range, options);
    const empty = await reportBundle(db, range, { ...options, detail: [] });
    const props = {
      products: 'products',
      stock: 'stock',
      udhaar: 'udhaar',
      staff: 'staff',
      day_closes: 'dayCloses',
      expenses: 'expenses',
    } as const;
    for (const [section, prop] of Object.entries(props)) {
      const bundle = await reportBundle(db, range, {
        ...options,
        detail: [section as keyof typeof props],
      });
      expect(bundle.summary).toEqual(full.summary);
      expect(bundle[prop]).toEqual(full[prop]);
      for (const [otherSection, otherProp] of Object.entries(props)) {
        if (otherSection === section) continue;
        expect(bundle[otherProp]).toEqual(empty[otherProp]);
      }
      expect(bundle.taxEnabled).toBe(full.taxEnabled);
    }
  });

  it('reuses one sale aggregate pass across Products and Staff', async () => {
    const db = await sample('report-detail-reuse');
    const range = { from: YESTERDAY, to: TODAY };
    const options = { now: NOW, today: TODAY, timeZone: TZ, slowMovers: false };
    const full = await reportBundle(db, range, options);
    const cache: ReportSaleAggregateCache = {};
    const products = await reportBundle(db, range, {
      ...options,
      detail: ['products'],
      saleAggregateCache: cache,
    });
    expect(products.products).toEqual(full.products);
    expect(cache.value).toBeDefined();

    const originalSalesWhere = db.sales.where.bind(db.sales);
    const originalLinesWhere = db.sale_lines.where.bind(db.sale_lines);
    const originalRefundsWhere = db.refunds.where.bind(db.refunds);
    const originalRefundLinesWhere = db.refund_lines.where.bind(
      db.refund_lines,
    );
    const blocked = () => {
      throw new Error('re-scanned sales data for the same range');
    };
    db.sales.where = blocked as unknown as typeof db.sales.where;
    db.sale_lines.where = blocked as unknown as typeof db.sale_lines.where;
    db.refunds.where = blocked as unknown as typeof db.refunds.where;
    db.refund_lines.where = blocked as unknown as typeof db.refund_lines.where;
    try {
      const staff = await reportBundle(db, range, {
        ...options,
        detail: ['staff'],
        saleAggregateCache: cache,
      });
      expect(staff.staff).toEqual(full.staff);
      expect(staff.summary).toEqual(full.summary);
    } finally {
      db.sales.where = originalSalesWhere;
      db.sale_lines.where = originalLinesWhere;
      db.refunds.where = originalRefundsWhere;
      db.refund_lines.where = originalRefundLinesWhere;
    }
  });

  it('builds cold detail aggregates from the same bounded reads as the summary', async () => {
    const db = await readyDb('report-detail-cold-share');
    await addShop(db, {
      timezone: TZ,
      created_at: NOW - 35 * 86_400_000,
    });
    const range = { from: addDays(TODAY, -29), to: TODAY };
    const where = vi.spyOn(db.sale_lines, 'where');
    const bundle = await reportBundle(db, range, {
      now: NOW,
      today: TODAY,
      timeZone: TZ,
      detail: ['products'],
      slowMovers: false,
    });
    expect(bundle.summary.bills).toBe(0);
    // One line query per missing-day run; the separate aggregate month scan is skipped.
    expect(where).toHaveBeenCalledTimes(
      dateRuns(reportDays(range.from, range.to)).length,
    );
  });

  it('accumulates missing days and reads only cached dates for detail on partial caches', async () => {
    const db = await readyDb('report-detail-partial-cache');
    await addShop(db, {
      timezone: TZ,
      created_at: NOW - 40 * 86_400_000,
    });
    const dayCount = 30;
    const dates = Array.from({ length: dayCount }, (_, index) =>
      addDays(TODAY, -(dayCount - 1 - index)),
    );
    const sales: SyncedRow[] = [];
    const lines: SyncedRow[] = [];
    for (let index = 0; index < dayCount; index += 1) {
      const date = dates[index] as string;
      const saleId = `sale-p-${index}`;
      const at = NOW - (dayCount - index) * 1000;
      sales.push({
        id: saleId,
        invoice_no: `A-P-${index}`,
        invoice_seq: index + 1,
        branch_id: 'br-1',
        device_id: index % 2 === 0 ? 'dev-1' : 'dev-2',
        staff_id: 'st-1',
        customer_id: null,
        business_date: date,
        created_at: at,
        line_count: 1,
        items_qty_milli: 1000,
        gross_total: 10000,
        item_discount_total: 0,
        subtotal: 10000,
        bill_discount_type: null,
        bill_discount_value: 0,
        bill_discount: 0,
        bundle_discount_total: 0,
        tax_rate_bp: 0,
        tax: 0,
        tax_inclusive: 0,
        rounding: 0,
        total: 10000,
        paid_total: 10000,
        udhaar_amount: 0,
        cash_tendered: 10000,
        change_given: 0,
        status: 'paid',
        replaces_sale_id: null,
        note: '',
      } as SyncedRow);
      lines.push({
        id: `line-p-${index}`,
        sale_id: saleId,
        line_no: 1,
        product_id: 'prod-p',
        business_date: date,
        name_snapshot: 'Item',
        sku_snapshot: 'SKU',
        qty_milli: 1000,
        unit_price: 10000,
        gross: 10000,
        discount_type: null,
        discount_value: 0,
        discount: 0,
        net: 10000,
        bill_discount_alloc: 0,
        tax_alloc: 0,
        rounding_alloc: 0,
        unit_cost_snapshot: 5000,
        below_cost: 0,
        serial: null,
        warranty_until: null,
        created_at: at,
      } as SyncedRow);
    }
    await db.products.add({
      id: 'prod-p',
      name_en: 'Item',
      name_ur: '',
      sku: 'SKU',
      unit: 'pc',
      price: 10000,
      avg_cost: 5000,
      track_stock: 0,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.sales.bulkAdd(sales);
    await db.sale_lines.bulkAdd(lines);
    // Same line refunded twice in different 14-day windows (one 400/1000, then 300/1000).
    const refund1Date = dates[4] as string;
    const refund2Date = dates[17] as string;
    await db.refunds.bulkAdd([
      {
        id: 'refund-p-1',
        sale_id: 'sale-p-0',
        kind: 'partial',
        reason: 'first',
        method: 'cash',
        amount: 4000,
        udhaar_part: 0,
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: refund1Date,
        created_at: NOW - 1000,
      },
      {
        id: 'refund-p-2',
        sale_id: 'sale-p-0',
        kind: 'partial',
        reason: 'second',
        method: 'cash',
        amount: 3000,
        udhaar_part: 0,
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: refund2Date,
        created_at: NOW - 900,
      },
    ] as never);
    await db.refund_lines.bulkAdd([
      {
        id: 'rl-p-1',
        refund_id: 'refund-p-1',
        sale_line_id: 'line-p-0',
        qty_milli: 400,
        business_date: refund1Date,
        created_at: NOW - 1000,
      },
      {
        id: 'rl-p-2',
        refund_id: 'refund-p-2',
        sale_line_id: 'line-p-0',
        qty_milli: 300,
        business_date: refund2Date,
        created_at: NOW - 900,
      },
    ] as never);

    const range = { from: dates[0] as string, to: TODAY };
    const options = { now: NOW, today: TODAY, timeZone: TZ, slowMovers: false };
    const full = await reportBundle(db, range, options);
    const devRange = { ...range, deviceId: 'dev-1' };
    const fullDev = await reportBundle(db, devRange, options);

    const cacheToday = async () => {
      await db.kv.where('key').startsWith('report_day:').delete();
      await reportBundle(
        db,
        { from: TODAY, to: TODAY },
        { ...options, summaryOnly: true },
      );
    };
    const reads = { queries: 0, rows: 0, bulkRows: 0 };
    const originalWhere = db.sale_lines.where.bind(db.sale_lines);
    const originalBulkGet = db.sale_lines.bulkGet.bind(db.sale_lines);
    db.sale_lines.where = ((index: string) => {
      const collection = originalWhere(index);
      return {
        between: (...args: [string, string, boolean, boolean]) => ({
          toArray: async () => {
            const rows = await collection.between(...args).toArray();
            reads.queries += 1;
            reads.rows += rows.length;
            return rows;
          },
          each: async (fn: (row: SyncedRow) => void) => {
            reads.queries += 1;
            await collection.between(...args).each((row) => {
              reads.rows += 1;
              fn(row);
            });
          },
        }),
      } as unknown as typeof collection;
    }) as typeof db.sale_lines.where;
    db.sale_lines.bulkGet = (async (
      ...args: Parameters<typeof originalBulkGet>
    ) => {
      const rows = await originalBulkGet(...args);
      reads.bulkRows += rows.filter((row) => row !== undefined).length;
      return rows;
    }) as typeof db.sale_lines.bulkGet;

    const check = async (
      selectedRange: typeof range | typeof devRange,
      expected: typeof full,
      summaryFirst = false,
    ) => {
      await cacheToday();
      reads.queries = 0;
      reads.rows = 0;
      reads.bulkRows = 0;
      const saleAggregateCache: ReportSaleAggregateCache = {};
      if (summaryFirst) {
        const summary = await reportBundle(db, selectedRange, {
          ...options,
          summaryOnly: true,
          saleAggregateCache,
        });
        expect(summary.summary).toEqual(expected.summary);
        expect(reads.rows).toBe(dayCount - 1);
      }
      const partial = await reportBundle(db, selectedRange, {
        ...options,
        detail: ['products', 'staff'],
        saleAggregateCache,
      });
      expect(partial.summary).toEqual(expected.summary);
      expect(partial.products).toEqual(expected.products);
      expect(partial.staff).toEqual(expected.staff);
      // 3 missing-day summary runs (all lines) + 1 cached day; a device-filtered
      // range skips the line query for a day with no sales on that device. Plus the
      // two refund runs' original-line lookups.
      expect(reads).toEqual(
        (selectedRange as { deviceId?: string }).deviceId === undefined
          ? { queries: 4, rows: dayCount, bulkRows: 2 }
          : { queries: 3, rows: dayCount - 1, bulkRows: 2 },
      );
    };
    try {
      await check(range, full);
      await check(devRange, fullDev);
      await check(range, full, true);
      await check(devRange, fullDev, true);
    } finally {
      db.sale_lines.where = originalWhere;
      db.sale_lines.bulkGet = originalBulkGet;
    }
  });
});

describe('per-tab detail edge cases', () => {
  it('aggregates bundle lines, cross-month refunds, orphan lines and expense reversals', async () => {
    const db = await readyDb('report-detail-edges');
    await addShop(db, { timezone: TZ });
    const at = (hour: number, day = 15) => Date.UTC(2026, 9, day, 9 + hour);
    const sale = (
      id: string,
      date: string,
      total: number,
      extra: Record<string, unknown> = {},
    ) =>
      ({
        id,
        invoice_no: `A-A-${id}`,
        invoice_seq: 1,
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        customer_id: null,
        business_date: date,
        created_at: at(0),
        line_count: 1,
        items_qty_milli: 1000,
        gross_total: total,
        item_discount_total: 0,
        subtotal: total,
        bill_discount_type: null,
        bill_discount_value: 0,
        bill_discount: 0,
        bundle_discount_total: 0,
        tax_rate_bp: 0,
        tax: 0,
        tax_inclusive: 0,
        rounding: 0,
        total,
        paid_total: total,
        udhaar_amount: 0,
        cash_tendered: total,
        change_given: 0,
        status: 'paid',
        replaces_sale_id: null,
        note: '',
        ...extra,
      }) as SyncedRow;
    const line = (
      id: string,
      saleId: string,
      date: string,
      net: number,
      extra: Record<string, unknown> = {},
    ) =>
      ({
        id,
        sale_id: saleId,
        line_no: 1,
        product_id: 'p1',
        business_date: date,
        name_snapshot: 'Item',
        sku_snapshot: 'SKU',
        qty_milli: 1000,
        unit_price: net,
        gross: net,
        discount_type: null,
        discount_value: 0,
        discount: 0,
        net,
        bill_discount_alloc: 0,
        tax_alloc: 0,
        rounding_alloc: 0,
        unit_cost_snapshot: 500,
        below_cost: 0,
        serial: null,
        warranty_until: null,
        created_at: at(1),
        ...extra,
      }) as SyncedRow;
    await db.sales.bulkAdd([
      sale('s-oct', '2026-10-15', 10000),
      sale('s-sep', '2026-09-10', 5000, {
        staff_id: 'st-2',
        created_at: at(0, 10),
      }),
    ] as never);
    await db.sale_lines.bulkAdd([
      line('l-oct', 's-oct', '2026-10-15', 8000, {
        bundle_id: 'b1',
        bundle_group: 'g1',
        bundle_qty: 1000,
        bundle_discount: 500,
        discount: 2000,
      }),
      line('l-oct-2', 's-oct', '2026-10-15', 2000, {
        product_id: 'p2',
        unit_cost_snapshot: 100,
      }),
      line('l-sep', 's-sep', '2026-09-10', 5000),
      line('l-orphan', 'missing-sale', '2026-10-15', 100),
    ] as never);
    await db.refunds.bulkAdd([
      {
        id: 'r-oct',
        sale_id: 's-oct',
        business_date: '2026-10-20',
        created_at: at(2, 20),
        amount: 1500,
        udhaar_part: 500,
        method: 'cash',
        staff_id: 'st-1',
        device_id: 'dev-1',
        branch_id: 'br-1',
        kind: 'partial',
        reason: 'test',
      },
      {
        id: 'r-sep',
        sale_id: 's-oct',
        business_date: '2026-09-20',
        created_at: at(2, 10),
        amount: 500,
        udhaar_part: 0,
        method: 'cash',
        staff_id: 'st-1',
        device_id: 'dev-1',
        branch_id: 'br-1',
        kind: 'partial',
        reason: 'earlier month',
      },
    ] as never);
    await db.refund_lines.bulkAdd([
      {
        id: 'rl-oct',
        refund_id: 'r-oct',
        sale_line_id: 'l-oct',
        qty_milli: 500,
        business_date: '2026-10-20',
        created_at: at(2, 20),
      },
      {
        id: 'rl-sep',
        refund_id: 'r-sep',
        sale_line_id: 'l-oct',
        qty_milli: 250,
        business_date: '2026-09-20',
        created_at: at(2, 10),
      },
      {
        id: 'rl-missing',
        refund_id: 'r-oct',
        sale_line_id: 'missing-line',
        qty_milli: 100,
        business_date: '2026-10-20',
        created_at: at(2, 20),
      },
      {
        id: 'rl-orphan',
        refund_id: 'r-oct',
        sale_line_id: 'l-orphan',
        qty_milli: 100,
        business_date: '2026-10-20',
        created_at: at(2, 20),
      },
    ] as never);
    await db.expenses.bulkAdd([
      {
        id: 'e1',
        business_date: '2026-10-15',
        amount: 3000,
        category_id: 'ec-1',
        method: 'cash',
        payee: 'Shop',
        note: 'Supplies',
        reverses_id: null,
        device_id: 'dev-1',
        branch_id: 'br-1',
        staff_id: 'st-1',
        created_at: at(3),
      },
      {
        id: 'e2',
        business_date: '2026-10-16',
        amount: 1000,
        category_id: 'missing-cat',
        reverses_id: 'e1',
        device_id: 'dev-1',
        branch_id: 'br-1',
        staff_id: 'st-1',
        created_at: at(4),
      },
    ] as never);
    const range = { from: '2026-10-01', to: '2026-10-31' };
    const options = {
      now: Date.UTC(2026, 9, 31, 9),
      today: '2026-10-31',
      timeZone: TZ,
      slowMovers: false,
    };
    const products = await reportBundle(db, range, {
      ...options,
      detail: ['products'],
    });
    expect(products.products.rows.map((row) => row.productId)).toContain('p1');
    expect(products.staff).toEqual([]);

    const staff = await reportBundle(db, range, {
      ...options,
      detail: ['staff'],
    });
    expect(staff.staff.map((row) => row.staffId)).toContain('st-1');
    expect(staff.products.rows).toEqual([]);

    const expenses = await reportBundle(db, range, {
      ...options,
      detail: ['expenses'],
    });
    expect(expenses.expenses.entries).toHaveLength(2);
    expect(expenses.expenses.total).toBe(2000);
    expect(
      expenses.expenses.entries.find((entry) => entry.id === 'e2')?.category,
    ).toBeNull();
  });
});
