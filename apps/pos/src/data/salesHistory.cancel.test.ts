import type { SyncedRow } from '@bikri/db';
import type { Table } from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { salesHistory } from './salesHistory.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, readyDb } from './testShop.ts';

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = '2026-10-27';

function saleRow(id: string, status: string): SyncedRow {
  return {
    id,
    invoice_no: `A-${id}`,
    invoice_seq: 1,
    branch_id: 'br-1',
    device_id: 'dev-1',
    staff_id: 'st-1',
    customer_id: null,
    business_date: TODAY,
    created_at: NOW,
    line_count: 0,
    items_qty_milli: 0,
    gross_total: 1000,
    item_discount_total: 0,
    subtotal: 1000,
    bill_discount_type: null,
    bill_discount_value: 0,
    bill_discount: 0,
    bundle_discount_total: 0,
    tax_rate_bp: 0,
    tax: 0,
    tax_inclusive: 0,
    rounding: 0,
    total: 1000,
    paid_total: 1000,
    udhaar_amount: 0,
    cash_tendered: 1000,
    change_given: 0,
    status,
    replaces_sale_id: null,
    note: '',
  } as SyncedRow;
}

function batchesUntilAbort(controller: AbortController) {
  const batches: number[] = [];
  let release!: (rows: SyncedRow[]) => void;
  const first = new Promise<SyncedRow[]>((resolve) => {
    release = resolve;
  });
  return {
    batches,
    release: () => release([]),
    anyOf(ids: readonly string[]) {
      batches.push(ids.length);
      if (batches.length > 1) return Promise.resolve([]);
      queueMicrotask(() => controller.abort());
      return first;
    },
  };
}

describe('salesHistory cancellation inside lookup batches', () => {
  it('stops refund-sale batches after cancellation during the first query', async () => {
    const db = await readyDb('history-cancel-refunds');
    await addShop(db, { timezone: TZ });
    await db.sales.bulkAdd(
      Array.from({ length: 250 }, (_, index) =>
        saleRow(`sale-r-${index}`, 'part_refunded'),
      ) as never,
    );
    const controller = new AbortController();
    const lookup = batchesUntilAbort(controller);
    const source = {
      table(name: string) {
        const table = db.table(name);
        if (name !== 'refunds') return table;
        return {
          where: () => ({
            between: () => ({ toArray: async () => [] }),
            anyOf: (ids: readonly string[]) => ({
              toArray: () => lookup.anyOf(ids),
            }),
          }),
        } as unknown as Table;
      },
    };
    const pending = salesHistory(
      source,
      { from: TODAY, to: TODAY },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(lookup.batches).toEqual([100]));
    lookup.release();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    expect(lookup.batches).toEqual([100]);
  });

  it('stops failed-print-job batches after cancellation during the first query', async () => {
    const db = await readyDb('history-cancel-print-jobs');
    await addShop(db, { timezone: TZ });
    await db.sales.bulkAdd(
      Array.from({ length: 250 }, (_, index) =>
        saleRow(`sale-j-${index}`, 'paid'),
      ) as never,
    );
    await db.print_jobs.bulkAdd(
      Array.from({ length: 250 }, (_, index) => ({
        id: `job-${index}`,
        sale_id: `sale-j-${index}`,
        status: 'failed',
        created_at: NOW + index,
      })) as never,
    );
    const controller = new AbortController();
    const lookup = batchesUntilAbort(controller);
    const source = {
      table(name: string) {
        const table = db.table(name);
        if (name !== 'print_jobs') return table;
        return {
          where: (index: string) => {
            if (index !== 'sale_id') return table.where(index);
            return {
              anyOf: (ids: readonly string[]) => ({
                toArray: () => lookup.anyOf(ids),
              }),
            };
          },
        } as unknown as Table;
      },
    };
    const pending = salesHistory(
      source,
      { from: TODAY, to: TODAY },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(lookup.batches).toEqual([100]));
    lookup.release();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    expect(lookup.batches).toEqual([100]);
  });
});
