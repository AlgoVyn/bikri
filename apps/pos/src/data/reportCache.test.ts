import { addDays, businessDate } from '@bikri/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedSampleDay } from '../dev/sampleDay.ts';
import { mergeRows, mergeScope } from '../sync/merge.ts';
import { rebuildCaches } from './caches.ts';
import { reportBundle } from './reportBundle.ts';
import {
  dateRuns,
  ensureReportDays,
  REPORT_RUN_MAX_DAYS,
} from './reportCache.ts';
import {
  invalidateReportDates,
  REPORT_CACHE_EPOCH_KEY,
  reportDayKey,
} from './reportCacheKeys.ts';
import { clearFirstBusinessDayCache } from './reportRange.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, readyDb } from './testShop.ts';
import { writeAction, writeScope } from './write.ts';

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = businessDate(NOW, TZ);
const YESTERDAY = addDays(TODAY, -1);

async function sample(prefix: string) {
  const db = await readyDb(prefix);
  await addShop(db, { timezone: TZ, created_at: NOW - 10 * 86_400_000 });
  await seedSampleDay(db, TODAY, NOW);
  return db;
}

const options = {
  now: NOW,
  today: TODAY,
  timeZone: TZ,
  slowMovers: false,
};

describe('daily report cache', () => {
  it('matches the full summary and hourly chart for cached days', async () => {
    const db = await sample('rc-match');
    const full = await reportBundle(db, { from: TODAY, to: TODAY }, options);
    const cached = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { ...options, summaryOnly: true },
    );
    expect(cached.summary).toEqual(full.summary);
    expect(await db.kv.where('key').startsWith('report_day:').count()).toBe(1);
    expect(await db.kv.get(`report_day:${TODAY}`)).toBeDefined();
  });

  it('recomputes only affected days after a local write and a pulled row', async () => {
    const db = await sample('rc-invalidate');
    const range = { from: YESTERDAY, to: TODAY };
    const first = await reportBundle(db, range, {
      ...options,
      summaryOnly: true,
    });
    expect(first.summary.expenses).toBe(5000);
    expect(first.summary.udhaarReceived).toBe(10000);

    await writeAction(
      db,
      (w) =>
        w.insert('expenses', {
          id: 'exp-extra',
          category_id: 'ec-1',
          amount: 2500,
          method: 'cash',
          payee: '',
          note: '',
          reverses_id: null,
          branch_id: 'br-1',
          device_id: 'dev-1',
          staff_id: 'st-1',
          business_date: TODAY,
          created_at: NOW + 50,
        }),
      { now: NOW + 50, actor: 'st-1', tables: writeScope('expenses') },
    );
    const afterWrite = await reportBundle(db, range, {
      ...options,
      summaryOnly: true,
    });
    expect(afterWrite.summary.expenses).toBe(7500);

    await db.transaction('rw', mergeScope(['payments'], false), (tx) =>
      mergeRows(
        tx,
        [
          {
            tbl: 'payments',
            row: {
              id: 'pay-pulled',
              direction: 'in',
              method: 'cash',
              purpose: 'customer_payment',
              amount: 1234,
              cash_tendered: null,
              change_given: null,
              reference: '',
              sale_id: null,
              refund_id: null,
              purchase_id: null,
              supplier_return_id: null,
              party_type: 'customer',
              party_id: 'cust-1',
              note: '',
              branch_id: 'br-1',
              device_id: 'dev-1',
              staff_id: 'st-1',
              business_date: YESTERDAY,
              created_at: NOW - 10_000,
            },
          },
        ],
        { caches: false },
      ),
    );
    const afterPull = await reportBundle(db, range, {
      ...options,
      summaryOnly: true,
    });
    expect(afterPull.summary.udhaarReceived).toBe(11234);
    expect(afterPull.summary.expenses).toBe(7500);
    const full = await reportBundle(db, range, options);
    expect(afterPull.summary).toEqual(full.summary);
  });

  it('serves a fully cached range without reading the source tables', async () => {
    const db = await sample('rc-hit');
    const range = { from: TODAY, to: TODAY };
    await reportBundle(db, range, { ...options, summaryOnly: true });
    clearFirstBusinessDayCache();
    const original = db.sales.where.bind(db.sales);
    db.sales.where = (() => {
      throw new Error('read the source table');
    }) as typeof db.sales.where;
    try {
      const cached = await reportBundle(db, range, {
        ...options,
        summaryOnly: true,
      });
      expect(cached.summary.bills).toBe(2);
    } finally {
      db.sales.where = original;
    }
  });

  it('filters cached days by device and matches the full bundle', async () => {
    const db = await sample('rc-device');
    const base = {
      branch_id: 'br-1',
      device_id: 'dev-2',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 80,
    };
    await writeAction(
      db,
      async (w) => {
        await w.insert('sales', {
          ...base,
          id: 'sale-dev2',
          invoice_no: 'B-1',
          invoice_seq: 1,
          customer_id: null,
          line_count: 1,
          items_qty_milli: 1000,
          gross_total: 8000,
          item_discount_total: 0,
          bundle_discount_total: 0,
          subtotal: 8000,
          bill_discount_type: null,
          bill_discount_value: 0,
          bill_discount: 0,
          tax_rate_bp: 0,
          tax: 0,
          tax_inclusive: 0,
          rounding: 0,
          total: 8000,
          paid_total: 8000,
          udhaar_amount: 0,
          cash_tendered: 8000,
          change_given: 0,
          status: 'paid',
          replaces_sale_id: null,
          note: '',
        });
        await w.insert('sale_lines', {
          id: 'line-dev2',
          sale_id: 'sale-dev2',
          line_no: 1,
          product_id: null,
          name_snapshot: 'Other item',
          sku_snapshot: '',
          qty_milli: 1000,
          unit_price: 8000,
          gross: 8000,
          discount_type: null,
          discount_value: 0,
          discount: 0,
          net: 8000,
          bill_discount_alloc: 0,
          tax_alloc: 0,
          rounding_alloc: 0,
          unit_cost_snapshot: 4000,
          below_cost: 0,
          serial: null,
          warranty_until: null,
          business_date: TODAY,
          created_at: NOW + 80,
        });
        await w.insert('payments', {
          ...base,
          id: 'pay-dev2',
          direction: 'in',
          method: 'card',
          purpose: 'sale',
          amount: 8000,
          cash_tendered: null,
          change_given: null,
          reference: '',
          sale_id: 'sale-dev2',
          refund_id: null,
          purchase_id: null,
          supplier_return_id: null,
          party_type: null,
          party_id: null,
          note: '',
        });
      },
      {
        now: NOW + 80,
        actor: 'st-1',
        tables: writeScope('sales', 'sale_lines', 'payments'),
      },
    );
    const range = { from: TODAY, to: TODAY };
    const allCached = await reportBundle(db, range, {
      ...options,
      summaryOnly: true,
    });
    const allFull = await reportBundle(db, range, options);
    expect(allCached.summary).toEqual(allFull.summary);
    const deviceRange = { ...range, deviceId: 'dev-2' };
    const deviceFull = await reportBundle(db, deviceRange, options);
    const deviceCached = await reportBundle(db, deviceRange, {
      ...options,
      summaryOnly: true,
    });
    expect(deviceCached.summary).toEqual(deviceFull.summary);
    expect(deviceCached.summary.bills).toBe(1);
    expect(deviceCached.summary.paymentMix.card).toBe(8000);
  });

  it('drops cached days when caches are rebuilt', async () => {
    const db = await sample('rc-rebuild');
    const range = { from: TODAY, to: TODAY };
    await reportBundle(db, range, { ...options, summaryOnly: true });
    expect(await db.kv.where('key').startsWith('report_day:').count()).toBe(1);
    await rebuildCaches(db);
    expect(await db.kv.where('key').startsWith('report_day:').count()).toBe(0);
    const cached = await reportBundle(db, range, {
      ...options,
      summaryOnly: true,
    });
    const full = await reportBundle(db, range, options);
    expect(cached.summary).toEqual(full.summary);
  });

  it('handles invalid dates, stale versions, split runs and warm inputs', async () => {
    const db = await sample('rc-mixed');
    await invalidateReportDates(db, ['not-a-date', '2026-02-31', null]);
    await expect(
      ensureReportDays(db, ['bad-date', '2026-02-31'], TZ),
    ).resolves.toHaveProperty('size', 0);
    await expect(ensureReportDays(db, [TODAY])).resolves.toHaveProperty(
      'size',
      1,
    );
    await db.kv.put({
      key: reportDayKey(TODAY),
      value: { version: 99, timeZone: TZ, byDevice: {} },
    });
    const recomputed = await ensureReportDays(
      db,
      [addDays(TODAY, -2), addDays(TODAY, -1), TODAY],
      TZ,
    );
    expect(recomputed.size).toBe(3);
    // A split run (cached middle day) covers multiple source scans.
    const d1 = addDays(TODAY, -10);
    const d2 = addDays(TODAY, -9);
    const d3 = addDays(TODAY, -8);
    await db.kv.put({
      key: reportDayKey(d2),
      value: { version: 2, timeZone: TZ, byDevice: {} },
    });
    const split = await ensureReportDays(db, [d1, d2, d3], TZ);
    expect(split.size).toBe(3);
    // A concurrent invalidation after the epoch read recomputes the run under the
    // new epoch instead of returning stale values or discarding the missing days.
    const d4 = addDays(TODAY, -12);
    const d5 = addDays(TODAY, -11);
    const d6 = addDays(TODAY, -10);
    await db.kv.put({
      key: reportDayKey(d5),
      value: { version: 2, timeZone: TZ, byDevice: {} },
    });
    const originalBulkGet = db.kv.bulkGet.bind(db.kv);
    let raced = false;
    db.kv.bulkGet = (async (...args: Parameters<typeof db.kv.bulkGet>) => {
      const rows = await originalBulkGet(...args);
      if (!raced) {
        raced = true;
        await db.kv.put({ key: REPORT_CACHE_EPOCH_KEY, value: 999 });
      }
      return rows;
    }) as typeof db.kv.bulkGet;
    try {
      const racedEntries = await ensureReportDays(db, [d4, d5, d6], TZ);
      expect(racedEntries.size).toBe(3);
      expect(await db.kv.get(reportDayKey(d4))).toBeDefined();
      expect(await db.kv.get(reportDayKey(d6))).toBeDefined();
    } finally {
      db.kv.bulkGet = originalBulkGet;
    }
  });

  it('returns fresh uncached totals instead of throwing after repeated epoch bumps', async () => {
    const db = await sample('rc-epoch-cap');
    const kv = db.kv as unknown as {
      get: (
        key: string,
      ) => Promise<{ key: string; value: unknown } | undefined>;
      put: (row: { key: string; value: unknown }) => Promise<string>;
    };
    const originalGet = kv.get.bind(kv);
    let epochReads = 0;
    kv.get = async (key) => {
      const row = await originalGet(key);
      if (key === REPORT_CACHE_EPOCH_KEY) {
        epochReads += 1;
        if (epochReads > 1) {
          const next = {
            key: REPORT_CACHE_EPOCH_KEY,
            value: Number(row?.value ?? 0) + 1,
          };
          await kv.put(next);
          return next;
        }
      }
      return row;
    };
    try {
      const onRun = vi.fn();
      const entries = await ensureReportDays(db, [TODAY], TZ, { onRun });
      expect(entries.size).toBe(1);
      expect(onRun).not.toHaveBeenCalled();
      expect(await db.kv.get(reportDayKey(TODAY))).toBeUndefined();
    } finally {
      kv.get = originalGet;
    }
  });

  it('includes card and wallet payment methods in the cached mix', async () => {
    const db = await sample('rc-mix-methods');
    const sale = await db.sales.toCollection().first();
    if (!sale) throw new Error('no sale');
    const base = {
      sale_id: sale.id,
      direction: 'in',
      purpose: 'sale',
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
      { ...base, id: 'pay-card', method: 'card', amount: 1000 },
      { ...base, id: 'pay-wallet', method: 'bank_wallet', amount: 2000 },
    ] as never);
    await invalidateReportDates(db, [TODAY]);
    const entries = await ensureReportDays(db, [TODAY], TZ);
    expect(entries.get(TODAY)?.byDevice['dev-1']?.mix.card).toBe(1000);
    expect(entries.get(TODAY)?.byDevice['dev-1']?.mix.bank_wallet).toBe(2000);
  });

  it('splits missing-day runs into bounded consecutive windows', () => {
    const long = Array.from({ length: REPORT_RUN_MAX_DAYS * 2 + 2 }, (_, i) =>
      addDays('2026-08-01', i),
    );
    const runs = dateRuns(long);
    expect(runs.map((run) => run.length)).toEqual([
      REPORT_RUN_MAX_DAYS,
      REPORT_RUN_MAX_DAYS,
      2,
    ]);
    expect(runs[0]?.[0]).toBe(long[0]);
    expect(runs[0]?.at(-1)).toBe(long[REPORT_RUN_MAX_DAYS - 1]);
    expect(runs[1]?.[0]).toBe(long[REPORT_RUN_MAX_DAYS]);
    expect(runs[2]?.[0]).toBe(long[REPORT_RUN_MAX_DAYS * 2]);
    // A calendar gap starts a new bounded run too.
    const gapped = ['2026-08-01', '2026-08-02', addDays('2026-08-02', 2)];
    expect(dateRuns(gapped)).toEqual([
      ['2026-08-01', '2026-08-02'],
      ['2026-08-04'],
    ]);
  });

  it('caches voided sales, backdated hours, refund sequences and expense reversals', async () => {
    const db = await sample('rc-edge');
    const sale = await db.sales.toCollection().first();
    const line = await db.sale_lines
      .where('sale_id')
      .equals(String(sale?.id))
      .first();
    if (!sale || !line) throw new Error('sample rows missing');
    const next = addDays(TODAY, 1);
    const base = {
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: next,
      created_at: NOW + 100,
    };
    await writeAction(
      db,
      async (w) => {
        // Second refund day for the same line: exercises cumulative refund qty
        // and chronological compare ordering.
        await w.insert('refunds', {
          ...base,
          id: 'refund-next',
          sale_id: sale.id,
          kind: 'partial',
          reason: 'Second',
          method: 'card',
          exact_amount: 50000,
          udhaar_part: 0,
          rounding: 0,
          amount: 50000,
        });
        await w.insert('refund_lines', {
          id: 'refund-line-next',
          refund_id: 'refund-next',
          sale_line_id: line.id,
          qty_milli: 1000,
          amount: 50000,
          restock: 0,
          business_date: next,
          created_at: NOW + 100,
        });
        await w.insert('payments', {
          ...base,
          id: 'pay-next',
          direction: 'out',
          method: 'card',
          purpose: 'refund',
          amount: 50000,
          cash_tendered: null,
          change_given: null,
          reference: '',
          sale_id: sale.id,
          refund_id: 'refund-next',
          purchase_id: null,
          supplier_return_id: null,
          party_type: null,
          party_id: null,
          note: '',
        });
        await w.insert('expenses', {
          ...base,
          id: 'expense-reversal',
          category_id: 'ec-1',
          amount: 5000,
          method: 'card',
          payee: '',
          note: '',
          reverses_id: 'missing',
        });
        // A backdated-created sale on the same business day stays out of hourly;
        // clearing the sale's status covers void exclusion.
        await w.insert('sales', {
          ...base,
          id: 'sale-backdated',
          invoice_no: 'B-2',
          invoice_seq: 2,
          customer_id: null,
          line_count: 1,
          items_qty_milli: 1000,
          gross_total: 10000,
          item_discount_total: 0,
          bundle_discount_total: 0,
          subtotal: 10000,
          bill_discount_type: null,
          bill_discount_value: 0,
          bill_discount: 0,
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
          created_at: NOW - 2 * 86_400_000,
        });
        await w.insert('sale_lines', {
          id: 'line-backdated',
          sale_id: 'sale-backdated',
          line_no: 1,
          product_id: null,
          name_snapshot: 'Backdated',
          sku_snapshot: '',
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
          business_date: next,
          created_at: NOW - 2 * 86_400_000,
        });
        await w.insert('payments', {
          ...base,
          id: 'pay-backdated',
          direction: 'out',
          method: 'bank_wallet',
          purpose: 'void',
          amount: 10000,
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
        });
      },
      {
        now: NOW + 100,
        actor: 'st-1',
        tables: writeScope(
          'refunds',
          'refund_lines',
          'payments',
          'expenses',
          'sales',
          'sale_lines',
        ),
      },
    );
    // An orphan line is ignored by both cached and full summaries.
    await db.sale_lines.add({
      id: 'orphan-line',
      sale_id: 'missing-sale',
      line_no: 1,
      business_date: next,
      qty_milli: 1000,
      unit_price: 1,
      gross: 1,
      discount: 0,
      net: 1,
      unit_cost_snapshot: 0,
      created_at: NOW,
    } as never);
    // Voiding the original partial-refunded sale exercises status exclusion.
    await db.sales.update(sale.id, { status: 'void' });
    const range = { from: TODAY, to: next };
    const cached = await reportBundle(db, range, {
      ...options,
      today: next,
      summaryOnly: true,
    });
    const full = await reportBundle(db, range, { ...options, today: next });
    expect(cached.summary).toEqual(full.summary);
    // Rebuild with no cached keys also covers the empty-clear path.
    await rebuildCaches(db);
    await rebuildCaches(db);
  });
});
