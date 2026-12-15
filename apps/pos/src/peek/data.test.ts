import { businessDate } from '@bikri/core';
import { afterEach, describe, expect, it } from 'vitest';
import { dropTestDbs, freshDb } from '../data/testDb.ts';
import { loadProductPeek, PEEK_HISTORY_PAGE } from './data.ts';

afterEach(dropTestDbs);

const NOW = Date.UTC(2026, 9, 27, 9, 0);
const DAY = businessDate(NOW);

async function seededDb(prefix: string) {
  const db = freshDb(prefix);
  await db.staff.add({
    id: 'st-1',
    name: 'Adnan',
    role: 'owner',
    active: 1,
    permissions_json: '{}',
    created_at: NOW,
    updated_at: NOW,
    deleted_at: null,
    rev: 1,
  });
  await db.products.add({
    id: 'p1',
    name_en: 'Type-C cable 1 m white',
    sku: 'CBL-1',
    unit: 'pc',
    // The catalogue price today, after both bills below were sold.
    price: 149900,
    avg_cost: 110000,
    last_cost: 110000,
    track_stock: 1,
    min_stock_milli: 0,
    kind: 'simple',
    category_id: null,
    created_at: NOW - 20_000,
    updated_at: NOW - 20_000,
    deleted_at: null,
    rev: 1,
  });
  await db.stock_levels.put({ product_id: 'p1', on_hand_milli: 9000 });
  await db.sales.bulkAdd([
    { id: 's1', invoice_no: 'A-A-1', business_date: DAY, branch_id: 'br-1' },
    { id: 's2', invoice_no: 'A-A-2', business_date: DAY, branch_id: 'br-1' },
  ] as never);
  await db.refunds.bulkAdd([{ id: 'r1', sale_id: 's1' }] as never);
  await db.sale_lines.bulkAdd([
    {
      id: 'l1',
      sale_id: 's1',
      product_id: 'p1',
      qty_milli: 2000,
      unit_price: 120000,
      business_date: DAY,
    },
    {
      // Another product on the same bill must not be read as this product's price.
      id: 'l-other',
      sale_id: 's1',
      product_id: 'other',
      qty_milli: 1000,
      unit_price: 99900,
      business_date: DAY,
    },
    {
      id: 'l2',
      sale_id: 's2',
      product_id: 'p1',
      qty_milli: 1000,
      unit_price: 140000,
      business_date: DAY,
    },
  ] as never);
  const movement = (
    id: string,
    reason_code: string,
    ref_type: string,
    ref_id: string,
    qty_delta_milli: number,
    created_at: number,
  ) => ({
    id,
    product_id: 'p1',
    qty_delta_milli,
    reason_code,
    ref_type,
    ref_id,
    unit_cost: null,
    note: '',
    branch_id: 'br-1',
    device_id: 'dev-1',
    staff_id: 'st-1',
    business_date: DAY,
    created_at,
  });
  await db.stock_movements.bulkAdd([
    movement('m-sale-1', 'sale', 'sale', 's1', -2000, NOW - 3),
    movement('m-sale-2', 'sale', 'sale', 's2', -1000, NOW - 2),
    movement('m-refund', 'refund_return', 'refund', 'r1', 1000, NOW - 1),
  ] as never);
  return db;
}

describe('product peek stock history', () => {
  it('names the bill behind each movement and the price that bill charged', async () => {
    const db = await seededDb('peek-bill-price');
    const data = await loadProductPeek(db, 'p1');
    expect(data?.price).toBe(149900);
    expect(
      data?.history.map((row) => [
        row.reasonCode,
        row.billInvoice,
        row.billDate,
        row.soldPrice,
      ]),
    ).toEqual([
      ['refund_return', 'A-A-1', DAY, 120000],
      ['sale', 'A-A-2', DAY, 140000],
      ['sale', 'A-A-1', DAY, 120000],
    ]);
  });

  it('prices each sale movement from its own line and hides ambiguous multi-price lines', async () => {
    const db = await seededDb('peek-dup-lines');
    await db.sales.bulkAdd([
      { id: 's3', invoice_no: 'A-A-3', business_date: DAY, branch_id: 'br-1' },
    ] as never);
    await db.refunds.bulkAdd([{ id: 'r3', sale_id: 's3' }] as never);
    await db.sale_lines.bulkAdd([
      // Two standalone lines for the same product at different quantities/prices…
      {
        id: 'l3a',
        sale_id: 's3',
        product_id: 'p1',
        qty_milli: 2000,
        unit_price: 110000,
        business_date: DAY,
      },
      {
        id: 'l3b',
        sale_id: 's3',
        product_id: 'p1',
        qty_milli: 1000,
        unit_price: 150000,
        business_date: DAY,
      },
      // …plus a bundle component line at the standalone line's quantity at a
      // different allocated price, so the movement cannot be told apart.
      {
        id: 'l3c',
        sale_id: 's3',
        product_id: 'p1',
        qty_milli: 1000,
        unit_price: 90000,
        business_date: DAY,
        bundle_group: 'g1',
        bundle_id: 'bnd-1',
      },
    ] as never);
    const movement = (
      id: string,
      reason_code: string,
      ref_type: string,
      ref_id: string,
      qty_delta_milli: number,
      created_at: number,
    ) => ({
      id,
      product_id: 'p1',
      qty_delta_milli,
      reason_code,
      ref_type,
      ref_id,
      unit_cost: null,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: DAY,
      created_at,
    });
    await db.stock_movements.bulkAdd([
      movement('m3-sale-a', 'sale', 'sale', 's3', -2000, NOW + 2),
      movement('m3-sale-b', 'sale', 'sale', 's3', -1000, NOW + 1),
      movement('m3-refund', 'refund_return', 'refund', 'r3', 1000, NOW + 3),
    ] as never);
    const data = await loadProductPeek(db, 'p1');
    expect(data?.hasMoreHistory).toBe(false);
    expect(
      data?.history.map((row) => [
        row.reasonCode,
        row.billInvoice,
        row.soldPrice,
      ]),
    ).toEqual([
      // Refund of a bill mixing standalone and bundle lines: no single price.
      ['refund_return', 'A-A-3', null],
      // The 2-unit movement is the first standalone line at its own price.
      ['sale', 'A-A-3', 110000],
      // The 1-unit movement could be the standalone or the bundle line.
      ['sale', 'A-A-3', null],
      ['refund_return', 'A-A-1', 120000],
      ['sale', 'A-A-2', 140000],
      ['sale', 'A-A-1', 120000],
    ]);
  });

  it('shows the allocated sold price for a bundle component line', async () => {
    const db = await seededDb('peek-bundle-price');
    await db.sales.add({
      id: 's4',
      invoice_no: 'A-A-4',
      business_date: DAY,
      branch_id: 'br-1',
    } as never);
    await db.sale_lines.add({
      id: 'l4',
      sale_id: 's4',
      product_id: 'p1',
      qty_milli: 2000,
      unit_price: 95000,
      business_date: DAY,
      bundle_group: 'g1',
      bundle_id: 'bnd-1',
      bundle_component_qty_milli: 1000,
      bundle_qty: 2,
    } as never);
    await db.stock_movements.add({
      id: 'm-bundle-sale',
      product_id: 'p1',
      qty_delta_milli: -2000,
      reason_code: 'sale',
      ref_type: 'sale',
      ref_id: 's4',
      unit_cost: null,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: DAY,
      created_at: NOW + 10,
    } as never);
    const data = await loadProductPeek(db, 'p1');
    expect(data?.history[0]).toMatchObject({
      reasonCode: 'sale',
      billInvoice: 'A-A-4',
      soldPrice: 95000,
    });
  });

  it('pages stock history beyond 3 rows and reveals older rows when requested', async () => {
    const db = await seededDb('peek-history-page');
    await db.stock_movements.bulkAdd(
      Array.from({ length: PEEK_HISTORY_PAGE }, (_, index) => ({
        id: `m-extra-${index}`,
        product_id: 'p1',
        qty_delta_milli: -1000,
        reason_code: 'entry_fix',
        ref_type: 'adjustment',
        ref_id: null,
        unit_cost: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: 'st-1',
        business_date: DAY,
        created_at: NOW - 100 - index,
      })) as never,
    );
    const first = await loadProductPeek(db, 'p1');
    expect(first?.history).toHaveLength(PEEK_HISTORY_PAGE);
    expect(first?.hasMoreHistory).toBe(true);

    const all = await loadProductPeek(db, 'p1', PEEK_HISTORY_PAGE * 2);
    expect(all?.history).toHaveLength(PEEK_HISTORY_PAGE + 3);
    expect(all?.hasMoreHistory).toBe(false);
  });

  it('leaves bill and price empty when the sale or its line is not on this device', async () => {
    const db = await seededDb('peek-bill-missing');
    await db.sales.delete('s2');
    await db.sale_lines.delete('l1');
    const data = await loadProductPeek(db, 'p1');
    expect(
      data?.history.map((row) => [row.billInvoice, row.soldPrice]),
    ).toEqual([
      // The refund still resolves to bill A-A-1, but its line is gone.
      ['A-A-1', null],
      // The sale row itself is gone, so nothing can be named or priced.
      [null, null],
      ['A-A-1', null],
    ]);
  });
});
