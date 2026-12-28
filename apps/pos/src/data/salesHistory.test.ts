import type { SyncedRow } from '@bikri/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addBundle,
  addProduct,
  emptyCart,
  setBundleDiscount,
  updateLine,
} from './cart.ts';
import { saveNewProduct } from './catalog.ts';
import { createCustomer } from './customers.ts';
import { refundSale } from './refunds.ts';
import { completeSale } from './sale.ts';
import {
  billDetail,
  lastMonthRange,
  loadSaleLineDiscounts,
  loadSalesHistory,
  loadSalesLineText,
  loadSalesLineTextForIds,
  pageOf,
  rangeFor,
  type SalesDay,
  salesCsv,
  salesFilterOptions,
  salesHistory,
} from './salesHistory.ts';
import { shopTimeZone } from './shopTimeZone.ts';
import { dropTestDbs } from './testDb.ts';
import { NOW, readyDb, sale, shopWithStock, t2Cart } from './testShop.ts';

afterEach(dropTestDbs);

async function twoBills() {
  const { db, ctx, phone, buds } = await shopWithStock('history');
  const firstId = 'sale-first';
  await completeSale(
    db,
    sale(t2Cart(phone, buds), [{ method: 'cash', amount: 5000000 }], {
      saleId: firstId,
    }),
    ctx,
    NOW,
  );
  const customer = await createCustomer(
    db,
    { name: 'Ali Raza', phone: '+923001234567' },
    'st-1',
    NOW,
  );
  let cart = addProduct(emptyCart('c1'), phone, 1000, 'avg');
  cart = { ...cart, customer_id: customer.id };
  const secondId = 'sale-second';
  await completeSale(
    db,
    sale(cart, [{ method: 'card', amount: 4200000 }], { saleId: secondId }),
    ctx,
    NOW + 1000,
  );
  const budsLine = (
    await db.sale_lines.where('sale_id').equals(firstId).toArray()
  ).find((l) => l.name_snapshot === 'Earbuds');
  await refundSale(
    db,
    {
      refundId: 'history-refund',
      saleId: firstId,
      lines: [
        { saleLineId: budsLine?.id ?? '', qtyMilli: 1000, restock: true },
      ],
      reason: 'Faulty',
      method: 'cash',
    },
    ctx,
    NOW + 2000,
  );
  return { db, firstId, secondId, customerId: customer.id };
}

describe('sales history (screens/10)', () => {
  it('returns the previous calendar month', () => {
    expect(lastMonthRange('2026-11-29')).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
    });
    expect(lastMonthRange('2026-01-05')).toEqual({
      from: '2025-12-01',
      to: '2025-12-31',
    });
  });

  it('reports progress while loading history rows and line text', async () => {
    const { db } = await twoBills();
    const day = rangeFor('today', NOW, 'Asia/Karachi');
    const historyProgress: [number, number][] = [];
    await loadSalesHistory(db, day, {
      onProgress: (done, total) => historyProgress.push([done, total]),
    });
    expect(historyProgress[0]).toEqual([0, 2]);
    expect(historyProgress.at(-1)).toEqual([2, 2]);

    await db.sale_lines.bulkAdd(
      Array.from({ length: 500 }, (_, index) => ({
        id: `bulk-line-${String(index).padStart(4, '0')}`,
        sale_id: 'missing-sale',
        business_date: day.from,
        name_snapshot: 'Bulk',
        created_at: NOW,
      })) as never,
    );
    const textProgress: [number, number][] = [];
    await loadSalesLineText(db, day, {
      onProgress: (done, total) => textProgress.push([done, total]),
    });
    expect(
      textProgress.some(([done, total]) => done === 500 && total >= 500),
    ).toBe(true);
    expect(textProgress.at(-1)?.[0]).toBe(textProgress.at(-1)?.[1]);
    expect((await loadSalesLineTextForIds(db, [])).size).toBe(0);
    expect((await loadSalesLineTextForIds(db, [''])).size).toBe(0);
  });

  it('pages across several small days as well as oversized days', () => {
    const day = (date: string, rows: number) => ({
      date,
      bills: rows,
      total: rows,
      rows: Array.from({ length: rows }, (_, index) => ({
        sale: {
          id: `${date}-${index}`,
          status: 'paid',
          total: 100,
          created_at: index,
        },
      })) as never[],
    });
    const pages = pageOf(
      [day('2026-11-27', 30), day('2026-11-26', 30), day('2026-11-25', 30)],
      50,
    );
    expect(pages.map((page) => page.map((entry) => entry.date))).toEqual([
      ['2026-11-27'],
      ['2026-11-26'],
      ['2026-11-25'],
    ]);
  });

  it('lists newest first with methods, refunds and a net summary', async () => {
    const { db, firstId, secondId } = await twoBills();
    const day = rangeFor('today', NOW, 'Asia/Karachi');
    const history = await salesHistory(db, day);
    expect(history.rows.map((r) => r.sale.id)).toEqual([secondId, firstId]);
    expect(history.rows[0]).toMatchObject({
      customerName: 'Ali Raza',
      staffName: 'Adnan',
      deviceName: 'Counter 1',
      methods: ['card'],
      refunded: 0,
    });
    expect(history.rows[1]).toMatchObject({
      methods: ['cash'],
      refunded: 346000,
    });
    expect(history.summary).toMatchObject({
      bills: 2,
      refunds: 346000,
      sold: 4200000 + 4300000 - 346000,
    });
    expect(history.days).toHaveLength(1);
    expect(history.days[0]?.bills).toBe(2);
    expect(history.days[0]?.total).toBe(8500000);
  });

  it('counts a refund on the date it happens, not the sale date', async () => {
    const { db, firstId } = await twoBills();
    const refund = await db.refunds.toCollection().first();
    if (!refund) throw new Error('no refund');
    await db.refunds.update(refund.id, { business_date: '2026-10-28' });
    const day = rangeFor('today', NOW, 'Asia/Karachi');
    const history = await salesHistory(db, day);
    expect(history.summary).toMatchObject({
      bills: 2,
      refunds: 0,
      sold: 8500000,
    });
    // The bill row still reports the money returned for that bill (POS-M1).
    expect(history.rows.find((row) => row.sale.id === firstId)?.refunded).toBe(
      346000,
    );
  });

  it('filters by method, status, cashier and device, and searches invoice, customer and product', async () => {
    const { db, firstId, secondId } = await twoBills();
    const day = rangeFor('today', NOW, 'Asia/Karachi');
    const card = await salesHistory(db, { ...day, method: 'card' });
    expect(card.rows.map((r) => r.sale.id)).toEqual([secondId]);
    const refunded = await salesHistory(db, {
      ...day,
      status: 'part_refunded',
    });
    expect(refunded.rows.map((r) => r.sale.id)).toEqual([firstId]);
    const byStaff = await salesHistory(db, { ...day, staffId: 'st-1' });
    expect(byStaff.rows).toHaveLength(2);

    const byDevice = await salesHistory(db, { ...day, deviceId: 'dev-1' });
    expect(byDevice.rows).toHaveLength(2);
    expect(
      (await salesHistory(db, { ...day, query: 'A-A-1' })).rows.map(
        (r) => r.sale.id,
      ),
    ).toEqual([firstId]);
    expect(
      (await salesHistory(db, { ...day, query: 'ali raza' })).rows.map(
        (r) => r.sale.id,
      ),
    ).toEqual([secondId]);
    expect(
      (await salesHistory(db, { ...day, query: 'earbuds' })).rows.map(
        (r) => r.sale.id,
      ),
    ).toEqual([firstId]);
    expect((await salesHistory(db, { ...day, query: 'nothing' })).rows).toEqual(
      [],
    );

    // The summary describes the filtered bills: a refund on another device's bill
    // must not be subtracted from this device's "sold".
    await db.sales.update(firstId, { device_id: 'dev-2' });
    const ownDevice = await salesHistory(db, { ...day, deviceId: 'dev-1' });
    expect(ownDevice.rows.map((r) => r.sale.id)).toEqual([secondId]);
    expect(ownDevice.summary).toMatchObject({
      bills: 1,
      refunds: 0,
      sold: 4200000,
    });
    const all = await salesHistory(db, day);
    expect(all.summary.refunds).toBe(346000);
    expect(all.summary.sold).toBe(4200000 + 4300000 - 346000);

    // Each remaining filter also narrows the refund deduction to visible bills.
    for (const filter of [
      { method: 'cash' as const },
      { status: 'part_refunded' as const },
      { query: 'earbuds' },
      { staffId: 'st-1' },
      { branchId: 'br-1' },
    ]) {
      const narrowed = await salesHistory(db, { ...day, ...filter });
      expect(narrowed.summary.refunds, JSON.stringify(filter)).toBe(346000);
    }
  });

  it('filters the staff and device pickers to active, named rows', async () => {
    const { db } = await shopWithStock('filter-options');
    await db.staff.bulkAdd([
      {
        id: 'st-off',
        name: 'Off duty',
        role: 'cashier',
        active: 0,
        deleted_at: null,
      },
      {
        id: 'st-gone',
        name: 'Gone',
        role: 'cashier',
        active: 1,
        deleted_at: NOW,
      },
    ] as never);
    await db.devices.bulkAdd([
      { id: 'dev-named', name: 'Counter 1', device_code: 'A' },
      { id: 'dev-blank', name: '', device_code: 'B' },
    ] as never);
    const options = await salesFilterOptions(db);
    expect(options.staff.map((row) => row.id)).toEqual(['st-1']);
    expect(options.staff.some((row) => row.name === 'undefined')).toBe(false);
    expect(options.devices.some((row) => row.id === 'dev-named')).toBe(true);
    expect(options.devices.some((row) => row.id === 'dev-blank')).toBe(false);
  });

  it('exports the documented CSV header and one row per bill', async () => {
    const { db } = await twoBills();
    const day = rangeFor('today', NOW, 'Asia/Karachi');
    const zone = await shopTimeZone(db);
    const history = await salesHistory(db, day);
    const csv = salesCsv(history.rows, zone);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(
      'invoice_no,date,time,customer,items,subtotal,discounts,tax,total,cash,card,bank_wallet,udhaar,refunded,status,cashier,device',
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(
      'A-A-2,2026-10-27,14:00,Ali Raza,1,42000,0,0,42000,0,42000,0,0,0,completed,Adnan,Counter 1',
    );
    expect(lines[2]).toContain(
      'A-A-1,2026-10-27,14:00,,2,43500,2500,0,43000,43000,0,0,0,3460,part_refunded,Adnan,Counter 1',
    );
  });

  it('bill detail shows refunded and kept quantities, payments and the audit trail', async () => {
    const { db, firstId } = await twoBills();
    const detail = await billDetail(db, firstId);
    expect(detail).not.toBeNull();
    const buds = detail?.lines.find((l) => l.line.name_snapshot === 'Earbuds');
    expect(buds).toMatchObject({
      refundedMilli: 1000,
      keptMilli: 0,
      trackStock: true,
      unit: 'pc',
    });
    expect(detail?.refunds).toHaveLength(1);
    expect(detail?.refunds[0]?.refund).toMatchObject({
      exact_amount: 345977,
      amount: 346000,
      reason: 'Faulty',
    });
    expect(detail?.payments.some((p) => p.purpose === 'sale')).toBe(true);
    expect(detail?.payments.some((p) => p.purpose === 'refund')).toBe(true);
    expect(detail?.staffName).toBe('Adnan');
    expect(detail?.deviceName).toBe('Counter 1');
    expect(detail?.refundedTotal).toBe(346000);
    expect(detail?.audit.map((a) => a.action)).toContain('refund');
    expect(detail?.conflicts).toEqual([]);
    expect(buds?.product?.name_en).toBe('Earbuds');
    expect(buds?.bundleProduct).toBeNull();
    expect(buds?.note).toBe('');

    // The cart line note and the bill remark are surfaced by the detail screen.
    await db.sale_lines.update(buds?.line.id ?? '', { serial: 'SN-123' });
    await db.sales.update(firstId, { note: 'Deliver after 6 pm' });
    const withNotes = await billDetail(db, firstId);
    expect(
      withNotes?.lines.find((l) => l.line.name_snapshot === 'Earbuds')?.note,
    ).toBe('SN-123');
    expect(withNotes?.sale.note).toBe('Deliver after 6 pm');
    // A whitespace-only line note is not a note (POS-L2).
    await db.sale_lines.update(buds?.line.id ?? '', { serial: '   ' });
    const blankNote = await billDetail(db, firstId);
    expect(
      blankNote?.lines.find((l) => l.line.name_snapshot === 'Earbuds')?.note,
    ).toBe('');

    const refundLineId = String(detail?.refunds[0]?.lines[0]?.id ?? '');
    const refundId = String(detail?.refunds[0]?.refund.id ?? '');
    await db.sync_conflicts.bulkPut([
      {
        id: 'conflict-1',
        tbl: 'refund_lines',
        row_id: refundLineId,
        kind: 'over_refund',
        fields_json: JSON.stringify({ sale_id: firstId, excess_milli: 1000 }),
        resolution: 'needs_owner',
        at: NOW + 4000,
      },
      {
        id: 'conflict-2',
        tbl: 'refunds',
        row_id: refundId,
        kind: 'over_refund',
        fields_json: JSON.stringify({ sale_id: firstId }),
        resolution: 'needs_owner',
        at: NOW + 4001,
      },
      {
        id: 'conflict-other',
        tbl: 'refunds',
        row_id: 'another-refund',
        kind: 'over_refund',
        fields_json: JSON.stringify({ sale_id: 'another-sale' }),
        resolution: 'needs_owner',
        at: NOW + 4002,
      },
    ]);
    const withConflict = await billDetail(db, firstId);
    expect(withConflict?.conflicts.map((row) => row.id).sort()).toEqual([
      'conflict-1',
      'conflict-2',
    ]);
  });

  it('flags a failed print until a reprint succeeds', async () => {
    const { db, firstId } = await twoBills();
    await db.print_jobs.put({
      id: 'job-failed',
      sale_id: firstId,
      kind: 'sale',
      status: 'failed',
      error: 'NO_PRINTER',
      created_at: NOW + 3000,
    });
    const day = rangeFor('today', NOW, 'Asia/Karachi');
    const rows = await salesHistory(db, day);
    expect(rows.rows.find((r) => r.sale.id === firstId)).toMatchObject({
      printFailed: true,
      printJobId: 'job-failed',
    });
    await db.print_jobs.update('job-failed', { status: 'done' });
    const after = await salesHistory(db, day);
    expect(after.rows.find((r) => r.sale.id === firstId)?.printFailed).toBe(
      false,
    );
  });

  it('returns an empty list for a range with no bills', async () => {
    const { db } = await twoBills();
    const empty = await salesHistory(db, {
      from: '2020-01-01',
      to: '2020-01-02',
    });
    expect(empty.rows).toEqual([]);
    expect(empty.summary.bills).toBe(0);
  });

  it('uses the job id to order two prints created at the same time', async () => {
    const { db, firstId } = await twoBills();
    await db.print_jobs.bulkAdd([
      {
        id: 'job-a',
        sale_id: firstId,
        kind: 'sale',
        status: 'failed',
        created_at: NOW + 3000,
      },
      {
        id: 'job-b',
        sale_id: firstId,
        kind: 'sale',
        status: 'done',
        created_at: NOW + 3000,
      },
    ]);
    const day = rangeFor('today', NOW, 'Asia/Karachi');
    const rows = await salesHistory(db, day);
    expect(rows.rows.find((r) => r.sale.id === firstId)?.printFailed).toBe(
      false,
    );
  });

  it('keeps a busy day full header totals on every page slice', () => {
    const rows = Array.from({ length: 120 }, (_, index) => ({
      sale: { id: `sale-${index}`, status: 'completed', total: 100 },
    })) as unknown as SalesDay['rows'];
    const pages = pageOf(
      [{ date: '2026-11-25', bills: 120, total: 12000, rows }],
      50,
    );
    expect(pages).toHaveLength(3);
    for (const page of pages)
      expect(page[0]).toMatchObject({
        date: '2026-11-25',
        bills: 120,
        total: 12000,
      });
  });

  it('does not scan every refund when a range has more than 200 refunded bills', async () => {
    const db = await readyDb('history-many-refunds');
    const count = 201;
    const sales = Array.from({ length: count }, (_, index) => ({
      id: `s-${index}`,
      invoice_no: `INV-R-${index}`,
      invoice_seq: index + 1,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      customer_id: null,
      business_date: '2026-10-27',
      status: 'refunded',
      line_count: 1,
      items_qty_milli: 1000,
      gross_total: 100,
      item_discount_total: 0,
      bundle_discount_total: 0,
      subtotal: 100,
      bill_discount_type: null,
      bill_discount_value: 0,
      bill_discount: 0,
      tax_rate_bp: 0,
      tax: 0,
      tax_inclusive: 0,
      rounding: 0,
      total: 100,
      paid_total: 100,
      udhaar_amount: 0,
      cash_tendered: 100,
      change_given: 0,
      replaces_sale_id: null,
      note: '',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    }));
    await db.sales.bulkAdd(sales as never);
    await db.refunds.bulkAdd(
      sales.map((sale, index) => ({
        id: `r-${index}`,
        sale_id: sale.id,
        business_date: '2026-10-27',
        amount: 100,
        udhaar_part: 0,
        method: 'cash',
        reason: '',
        created_at: NOW,
        updated_at: NOW,
        deleted_at: null,
        rev: 1,
      })) as never,
    );
    const scan = vi.spyOn(db.refunds, 'toArray');
    const result = await salesHistory(db, {
      from: '2026-10-27',
      to: '2026-10-27',
    });
    expect(result.rows).toHaveLength(count);
    expect(scan).not.toHaveBeenCalled();
  });

  it('excludes bundle rounding residuals and counts bundle discounts once per pack in CSV', async () => {
    const { db, ctx, phone, buds } = await shopWithStock('history-bundle-csv');
    await db.products.update(buds.id, { avg_cost: 289_000 });
    const budsUpdated = (await db.products.get(buds.id))!;
    const bundle = await saveNewProduct(
      db,
      {
        name_en: 'Starter Pack',
        sku: 'S-BND-CSV',
        unit: 'set',
        price: 5_350_000,
        kind: 'bundle',
        track_stock: false,
        bundle_items: [
          { component_product_id: phone.id, qty_milli: 1000 },
          { component_product_id: budsUpdated.id, qty_milli: 3000 },
        ],
      },
      ctx,
      { now: NOW },
    );
    const components = [
      { product: phone, qty_milli: 1000 },
      { product: budsUpdated, qty_milli: 3000 },
    ];
    const productMap = new Map([
      [phone.id, phone],
      [budsUpdated.id, budsUpdated],
      [bundle.id, bundle],
    ]);

    // 1. Two bundles without manual discount (only allocation rounding residual) -> 0
    const cart1 = addBundle(emptyCart('c1', NOW), bundle, components, 2, 'avg');
    await db.carts.put(cart1);
    const s1 = await completeSale(
      db,
      sale(cart1, [{ method: 'cash', amount: 10_700_000 }], {
        saleId: 'sale-b1',
      }),
      ctx,
      NOW,
    );
    expect(Number(s1.sale.item_discount_total)).toBeGreaterThan(0);

    // 2. Two bundles with Rs 100/pack manual discount -> 200
    const group2 = 'grp-sale-manual';
    let cart2 = addBundle(emptyCart('c2', NOW), bundle, components, 2, 'avg');
    cart2 = {
      ...cart2,
      lines: cart2.lines.map((line) => ({ ...line, bundle_group: group2 })),
    };
    cart2 = setBundleDiscount(
      cart2,
      group2,
      'amount',
      10_000,
      productMap,
      'avg',
    );
    await db.carts.put(cart2);
    await completeSale(
      db,
      sale(cart2, [{ method: 'cash', amount: 10_680_000 }], {
        cartId: 'c2',
        saleId: 'sale-b2',
      }),
      ctx,
      NOW + 1000,
    );

    // 3. Mixed basket: 2 packs (Rs 100/pack) + simple item Rs 50 discount + Rs 75 bill discount -> 325
    const group3 = 'grp-sale-mixed';
    let cart3 = addBundle(emptyCart('c3', NOW), bundle, components, 2, 'avg');
    cart3 = {
      ...cart3,
      lines: cart3.lines.map((line) => ({ ...line, bundle_group: group3 })),
    };
    cart3 = setBundleDiscount(
      cart3,
      group3,
      'amount',
      10_000,
      productMap,
      'avg',
    );
    cart3 = addProduct(cart3, phone, 1000, 'avg');
    const simpleKey = cart3.lines.find((line) => !line.bundle_group)!.key;
    cart3 = updateLine(cart3, simpleKey, {
      discount_type: 'amount',
      discount_value: 5_000,
    });
    cart3 = {
      ...cart3,
      bill_discount: { type: 'amount', value: 7_500 },
    };
    await db.carts.put(cart3);
    await completeSale(
      db,
      sale(cart3, [{ method: 'cash', amount: 14_867_500 }], {
        cartId: 'c3',
        saleId: 'sale-b3',
      }),
      ctx,
      NOW + 2000,
    );

    const history = await salesHistory(db, {
      from: '2026-10-27',
      to: '2026-10-27',
      sort: 'invoice',
      direction: 'asc',
    });
    const lineDiscounts = await loadSaleLineDiscounts(
      db,
      history.rows.map((row) => row.sale.id),
    );
    const csv = salesCsv(history.rows, 'Asia/Karachi', lineDiscounts);
    // Dense selection reads the same discounts through bounded business-date chunks.
    const progress: number[] = [];
    const denseDiscounts = await loadSaleLineDiscounts(
      db,
      history.rows.map((row) => row.sale.id),
      undefined,
      {
        range: { from: '2026-10-27', to: '2026-10-27' },
        dense: true,
        onProgress: (done) => progress.push(done),
      },
    );
    expect(denseDiscounts).toEqual(lineDiscounts);
    expect(salesCsv(history.rows, 'Asia/Karachi', denseDiscounts)).toBe(csv);
    expect(progress.at(-1)).toBe(history.rows.length);
    const lines = csv.split('\r\n');
    const col = (row: string, name: string) => {
      const headers = lines[0]!.split(',');
      return row.split(',')[headers.indexOf(name)];
    };
    expect(col(lines[1]!, 'discounts')).toBe('0');
    expect(col(lines[2]!, 'discounts')).toBe('200');
    expect(col(lines[3]!, 'discounts')).toBe('325');

    const controller = new AbortController();
    let rangeQueries = 0;
    const source = {
      table: (name: string) => {
        const table = db.table(name);
        if (name !== 'sale_lines') return table;
        return {
          where: (index: string) => {
            rangeQueries += 1;
            return table.where(index);
          },
        } as unknown as typeof table;
      },
    };
    await expect(
      loadSaleLineDiscounts(
        source,
        history.rows.map((row) => row.sale.id),
        undefined,
        {
          range: { from: '2026-09-01', to: '2026-10-31' },
          dense: true,
          signal: controller.signal,
          onProgress: () => controller.abort(),
        },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    // Aborted after the September query; the October range query never ran.
    expect(rangeQueries).toBe(1);

    // Mid-scan cancellation stops the line-text cursor after the current row.
    const textAbort = new AbortController();
    let visited = 0;
    const textSource = {
      table: (name: string) => {
        const table = db.table(name);
        if (name !== 'sale_lines') return table;
        return {
          where: (index: string) => ({
            between: (...args: [string, string, boolean, boolean]) => {
              const collection = table.where(index).between(...args);
              return {
                until: (stop: () => boolean) => ({
                  each: (cb: (line: SyncedRow) => void) => {
                    const stopped = collection.until(stop);
                    return stopped.each((line: unknown) => {
                      visited += 1;
                      cb(line as SyncedRow);
                      textAbort.abort();
                    });
                  },
                }),
              };
            },
          }),
        } as unknown as typeof table;
      },
    };
    await expect(
      loadSalesLineText(
        textSource,
        { from: '2026-10-27', to: '2026-10-27' },
        { signal: textAbort.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(visited).toBe(1);
  });
});
