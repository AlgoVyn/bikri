import { addDays, businessDate, newId } from '@bikri/core';
import type { SyncedRow } from '@bikri/db';
import { afterEach, describe, expect, it } from 'vitest';
import { rebuildCaches, recomputeLastSoldDates } from './caches.ts';
import { ledgerContext } from './catalog.ts';
import { dayCloseData } from './dayClose.ts';
import { createExpense } from './expenses.ts';
import {
  bumpDataRevision,
  readPartyRevision,
  readPartyRevisionIn,
  readStockRevision,
  readStockRevisionIn,
} from './exportRevision.ts';
import { autoMap, previewImport, runImport } from './importProducts.ts';
import { clearFirstBusinessDayCache, firstBusinessDay } from './reportRange.ts';
import { loadSaleLineDiscounts } from './salesHistory.ts';
import { countedCountOf, expectedCountOf, onHandExact } from './stock.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, readyDb } from './testShop.ts';
import { writeAction, writeScope } from './write.ts';

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';

describe('28 Dec performance remediation helpers', () => {
  it('tracks stock/party cache revisions independently', async () => {
    const db = await readyDb('rev-domains');
    await db.transaction('rw', db.kv, (tx) => bumpDataRevision(tx));
    const stock0 = await readStockRevision(db);
    const party0 = await readPartyRevision(db);
    expect(stock0).not.toBe('');
    expect(party0).not.toBe('');

    await db.transaction('rw', db.kv, (tx) => bumpDataRevision(tx, []));
    expect(await readStockRevision(db)).toBe(stock0);
    expect(await readPartyRevision(db)).toBe(party0);

    await db.transaction('rw', db.kv, async (tx) => {
      await bumpDataRevision(tx, ['stock_movements']);
      expect(await readStockRevisionIn(tx)).not.toBe(stock0);
      expect(await readPartyRevisionIn(tx)).toBe(party0);
    });
    const stock1 = await readStockRevision(db);
    await db.transaction('rw', db.kv, (tx) =>
      bumpDataRevision(tx, ['ledger_entries']),
    );
    expect(await readStockRevision(db)).toBe(stock1);
    expect(await readPartyRevision(db)).not.toBe(party0);

    await db.transaction('rw', db.products, async (tx) => {
      expect(await readStockRevisionIn(tx)).toBe('');
      expect(await readPartyRevisionIn(tx)).toBe('');
    });
  });

  it('recomputes last sold dates around voids and empty products', async () => {
    const db = await readyDb('last-sold');
    await db.stock_levels.bulkPut([
      { product_id: 'p1', on_hand_milli: 1000, last_sold_date: '2026-10-29' },
      { product_id: 'p2', on_hand_milli: 1000, last_sold_date: '2026-10-29' },
      { product_id: 'p3', on_hand_milli: 1000, last_sold_date: '2026-10-29' },
      { product_id: 'p4', on_hand_milli: 1000, last_sold_date: '2026-10-29' },
    ]);
    await db.sale_lines.bulkAdd([
      {
        id: 'l1',
        sale_id: 's1',
        product_id: 'p1',
        business_date: '2026-10-29',
      },
      {
        id: 'l2',
        sale_id: 's2',
        product_id: 'p1',
        business_date: '2026-10-20',
      },
      {
        id: 'l3',
        sale_id: 's3',
        product_id: 'p3',
        business_date: '2026-10-25',
      },
      { id: 'l4', sale_id: 's4', product_id: 'p4' },
    ] as never);
    await db.sale_voids.bulkAdd([
      { id: 'v1', sale_id: 's1', business_date: '2026-10-29' },
      { id: 'v3', sale_id: 's3', business_date: '2026-10-25' },
    ] as never);
    await recomputeLastSoldDates(db, ['p1', 'p2', 'p3', 'p4', 'missing', '']);
    expect((await db.stock_levels.get('p1'))?.last_sold_date).toBe(
      '2026-10-20',
    );
    expect((await db.stock_levels.get('p2'))?.last_sold_date).toBeNull();
    expect((await db.stock_levels.get('p3'))?.last_sold_date).toBeNull();
    expect((await db.stock_levels.get('p4'))?.last_sold_date).toBeNull();
  });

  it('rebuilds party caches with credits before and after debits', async () => {
    const db = await readyDb('party-credit-first');
    await addShop(db);
    await db.ledger_entries.bulkAdd([
      {
        id: 'e1',
        party_type: 'customer',
        party_id: 'c1',
        amount: -1000,
        created_at: NOW,
        source_type: 'payment',
        note: '',
      },
      {
        id: 'e2',
        party_type: 'customer',
        party_id: 'c1',
        amount: 500,
        created_at: NOW + 1,
        source_type: 'sale',
        note: '',
      },
      {
        id: 'e3',
        party_type: 'customer',
        party_id: 'c1',
        amount: 5000,
        created_at: NOW + 2,
        source_type: 'sale',
        note: '',
      },
      {
        id: 'e4',
        party_type: 'customer',
        party_id: 'c1',
        amount: -2000,
        created_at: NOW + 3,
        source_type: 'payment',
        note: '',
      },
      {
        id: 'e5',
        party_type: 'customer',
        party_id: 'c1',
        amount: -5000,
        created_at: NOW + 4,
        source_type: 'payment',
        note: '',
      },
    ] as never);
    await rebuildCaches(db);
    expect(await db.party_balances.get(['customer', 'c1'])).toMatchObject({
      balance: -2500,
      oldest_unpaid_at: null,
    });
  });

  it('streams day-close activity with card/bank/void/expense/cash-move combinations', async () => {
    const db = await readyDb('dayclose-stream');
    await addShop(db, { timezone: TZ });
    const today = businessDate(NOW, TZ);
    const base = {
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: today,
      created_at: NOW - 1000,
    };
    await db.sales.bulkAdd([
      {
        id: 's-live',
        status: 'paid',
        total: 5000,
        udhaar_amount: 500,
        device_id: 'dev-1',
        business_date: today,
        created_at: NOW - 900,
      },
      {
        id: 's-void',
        status: 'void',
        total: 2000,
        udhaar_amount: 200,
        device_id: 'dev-1',
        business_date: today,
        created_at: NOW - 800,
      },
      {
        id: 's-other',
        status: 'paid',
        total: 1000,
        udhaar_amount: 0,
        device_id: 'dev-2',
        business_date: today,
        created_at: NOW - 700,
      },
    ] as never);
    await db.payments.bulkAdd([
      {
        ...base,
        id: 'p-card',
        direction: 'in',
        method: 'card',
        purpose: 'sale',
        amount: 100,
      },
      {
        ...base,
        id: 'p-bank',
        direction: 'in',
        method: 'bank_wallet',
        purpose: 'sale',
        amount: 200,
      },
      {
        ...base,
        id: 'p-cash',
        direction: 'in',
        method: 'cash',
        purpose: 'sale',
        amount: 300,
      },
      {
        ...base,
        id: 'p-null',
        direction: 'in',
        method: null,
        purpose: 'sale',
        amount: 50,
      },
      {
        ...base,
        id: 'p-void-card',
        direction: 'out',
        method: 'card',
        purpose: 'void',
        amount: 10,
      },
      {
        ...base,
        id: 'p-void-bank',
        direction: 'out',
        method: 'bank_wallet',
        purpose: 'void',
        amount: 20,
      },
      {
        ...base,
        id: 'p-udhaar',
        direction: 'in',
        method: 'cash',
        purpose: 'customer_payment',
        amount: 40,
      },
      {
        ...base,
        id: 'p-supp-in',
        direction: 'in',
        method: 'cash',
        purpose: 'supplier_refund',
        amount: 30,
      },
      {
        ...base,
        id: 'p-refund',
        direction: 'out',
        method: 'cash',
        purpose: 'refund',
        amount: 15,
      },
      {
        ...base,
        id: 'p-supp-out',
        direction: 'out',
        method: 'cash',
        purpose: 'supplier_payment',
        amount: 25,
      },
      {
        ...base,
        id: 'p-purchase',
        direction: 'out',
        method: 'cash',
        purpose: 'purchase_paid_now',
        amount: 35,
      },
    ] as never);
    await db.cash_moves.bulkAdd([
      { ...base, id: 'cm-in', kind: 'pay_in', amount: 60 },
      { ...base, id: 'cm-out', kind: 'pay_out', amount: 70 },
    ] as never);
    await db.expenses.bulkAdd([
      { ...base, id: 'ex-card', method: 'card', amount: 90, reverses_id: null },
      {
        ...base,
        id: 'ex-cash',
        method: 'cash',
        amount: 100,
        reverses_id: null,
      },
      {
        ...base,
        id: 'ex-rev',
        method: 'cash',
        amount: 20,
        reverses_id: 'ex-cash',
        created_at: NOW - 500,
      },
    ] as never);
    await db.refunds.bulkAdd([
      {
        ...base,
        id: 'r-card',
        method: 'card',
        amount: 110,
        udhaar_part: 10,
        sale_id: 's-1',
      },
      {
        ...base,
        id: 'r-bank',
        method: 'bank_wallet',
        amount: 120,
        udhaar_part: 0,
        sale_id: 's-1',
      },
    ] as never);
    await db.sale_voids.bulkAdd([
      {
        id: 'v-own',
        sale_id: 's-void',
        device_id: 'dev-1',
        created_at: NOW - 850,
      },
      {
        id: 'v-other',
        sale_id: 's-other',
        device_id: 'dev-2',
        created_at: NOW - 850,
      },
    ] as never);
    const data = await dayCloseData(db, 'dev-1', NOW);
    expect(data.components).toMatchObject({
      cash_sales: 300,
      pay_ins: 60,
      pay_outs: 70,
      cash_expenses: 80,
      cardTotal: 100 - 10 - 110,
      bankTotal: 200 - 20 - 120,
      udhaarGiven: 700 - 10 - 200,
      bills: 1,
      refunds: 2,
    });
    expect(data.days.at(-1)?.date).toBe(today);
  });

  it('derives refund line local columns both from the same page and existing rows', async () => {
    const db = await readyDb('merge-refund-local');
    await db.sale_lines.put({
      id: 'sl-1',
      sale_id: 's-1',
      product_id: 'p-1',
      bundle_id: null,
      business_date: '2026-10-27',
    } as never);
    await db.refunds.put({
      id: 'r-1',
      sale_id: 's-1',
      business_date: '2026-10-27',
    } as never);
    const { mergeRows, mergeScope } = await import('../sync/merge.ts');
    await db.transaction(
      'rw',
      mergeScope(['refund_lines', 'refunds', 'sale_lines'], false),
      (tx) =>
        mergeRows(
          tx,
          [
            {
              tbl: 'refund_lines',
              row: {
                id: 'rl-1',
                refund_id: 'r-1',
                sale_line_id: 'sl-1',
                qty_milli: 1000,
                amount: 100,
                restock: 1,
                created_at: 1,
              } as SyncedRow,
            },
          ],
          { caches: false },
        ),
    );
    const line = await db.refund_lines.get('rl-1');
    expect(line).toMatchObject({
      business_date: '2026-10-27',
      product_id: 'p-1',
      bundle_id: null,
    });
    await db.transaction(
      'rw',
      mergeScope(['refund_lines', 'refunds', 'sale_lines'], false),
      (tx) =>
        mergeRows(
          tx,
          [
            {
              tbl: 'sale_lines',
              row: {
                id: 'sl-2',
                sale_id: 's-1',
                product_id: 'p-2',
                bundle_id: 'b-2',
                business_date: '2026-10-27',
              } as SyncedRow,
            },
            {
              tbl: 'refund_lines',
              row: {
                id: 'rl-2',
                refund_id: 'r-1',
                sale_line_id: 'sl-2',
                qty_milli: 1000,
                amount: 100,
                restock: 1,
                business_date: '2026-10-27',
                product_id: 'p-2',
                bundle_id: 'b-2',
                created_at: 2,
              } as SyncedRow,
            },
          ],
          { caches: false },
        ),
    );
    expect(await db.refund_lines.get('rl-2')).toMatchObject({
      product_id: 'p-2',
      bundle_id: 'b-2',
    });
  });

  it('imports a cloned preview and previews null SKUs', async () => {
    const db = await readyDb('import-clone');
    await addShop(db);
    await db.products.put({
      id: 'existing',
      name_en: 'Existing',
      sku: null,
      price: 100,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    const grid = [
      ['name_en', 'sku', 'price'],
      ['Imported', '', '25'],
    ];
    const preview = await previewImport(db, grid, autoMap(grid[0] as string[]));
    const cloned = { ...preview };
    const result = await runImport(
      db,
      cloned,
      await (await import('./catalog.ts')).ledgerContext(db, 'st-1'),
    );
    expect(result.created).toBe(1);
  });

  it('filters dense sale-line discounts and counts null drafts', async () => {
    const db = await readyDb('dense-discount');
    await db.sale_lines.bulkAdd([
      {
        id: 'l1',
        sale_id: 's1',
        business_date: '2026-10-20',
        net: 1000,
        discount: 100,
        bundle_group: null,
        bundle_qty: 0,
        bundle_discount: 0,
      },
      {
        id: 'l2',
        business_date: '2026-10-20',
        net: 2000,
        discount: 0,
        bundle_group: null,
        bundle_qty: 0,
        bundle_discount: 0,
      },
    ] as never);
    const discounts = await loadSaleLineDiscounts(db, ['s1'], undefined, {
      dense: true,
      range: { from: '2026-10-20', to: '2026-10-20' },
    });
    expect(discounts.get('s1')).toBe(100);
    expect(countedCountOf(null)).toBe(0);
    const draft = {
      expected: { a: 0, b: 0 },
      counted: { a: 0 },
    } as never;
    expect(expectedCountOf(draft)).toBe(2);
    expect(countedCountOf(draft)).toBe(1);
  });

  it('appends older product history pages and handles empty sale dates', async () => {
    const db = await readyDb('history-older');
    await db.products.put({
      id: 'p-1',
      name_en: 'Phone',
      sku: 'PHONE',
      price: 1000,
      track_stock: 1,
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.stock_levels.put({ product_id: 'p-1', on_hand_milli: 3000 });
    await db.stock_movements.bulkAdd([
      {
        id: 'm1',
        product_id: 'p-1',
        qty_delta_milli: 1000,
        reason_code: 'opening',
        ref_type: 'opening',
        ref_id: 'p-1',
        business_date: '2026-10-20',
        created_at: NOW - 3000,
        staff_id: 'ghost',
      },
      {
        id: 'm2',
        product_id: 'p-1',
        qty_delta_milli: 1000,
        reason_code: 'opening',
        ref_type: 'opening',
        ref_id: 'p-1',
        business_date: '2026-10-21',
        created_at: NOW - 2000,
      },
      {
        id: 'm3',
        product_id: 'p-1',
        qty_delta_milli: -1000,
        reason_code: 'sale',
        ref_type: 'sale',
        ref_id: 's-old',
        business_date: '',
        created_at: NOW - 1000,
      },
    ] as never);
    await db.sales.put({
      id: 's-old',
      invoice_no: 'INV-old',
      business_date: '',
      branch_id: 'br-1',
      created_at: NOW - 1000,
    } as never);
    await db.sale_lines.put({
      id: 'sl-old',
      sale_id: 's-old',
      product_id: 'p-1',
      business_date: '',
      qty_milli: 1000,
      unit_price: 500,
      created_at: NOW - 1000,
    } as never);
    await db.audit_log.bulkAdd([
      {
        id: 'a1',
        action: 'track_stock_change',
        entity: 'products',
        entity_id: 'p-1',
        before_json: '{}',
        after_json: JSON.stringify({ track_stock: 1 }),
        staff_id: 'st-1',
        created_at: NOW - 1500,
      },
    ] as never);
    const { productStockHistoryOlder, productStockHistoryPage } = await import(
      './catalog.ts'
    );
    const first = await productStockHistoryPage(db, 'p-1', 2, 3000);
    expect(first.rows.length).toBeGreaterThan(0);
    expect(first.hasMore).toBe(true);
    const oldest = [...first.rows]
      .reverse()
      .find((row) => row.kind === 'movement');
    expect(oldest?.kind).toBe('movement');
    if (oldest?.kind !== 'movement') throw new Error('missing movement');
    const older = await productStockHistoryOlder(
      db,
      'p-1',
      {
        createdAt: Number(oldest.movement.created_at),
        id: String(oldest.movement.id),
        balanceAfter:
          oldest.balanceAfter - Number(oldest.movement.qty_delta_milli),
      },
      2,
    );
    expect(older.rows.some((row) => row.kind === 'movement')).toBe(true);
  });

  it('prunes old report day cache rows', async () => {
    const db = await readyDb('retention-report-days');
    await db.kv.bulkPut([
      { key: 'report_day:2020-01-01', value: {} },
      { key: 'report_day:2099-01-01', value: {} },
    ]);
    const { pruneLocalHistory } = await import('./retention.ts');
    await pruneLocalHistory(db, NOW);
    expect(await db.kv.get('report_day:2020-01-01')).toBeUndefined();
    expect(await db.kv.get('report_day:2099-01-01')).toBeDefined();
  });

  it('caches a shop logo bitmap by source key and skips keys when absent', async () => {
    const db = await readyDb('logo-cache');
    const bitmap = {
      width: 1,
      height: 1,
      data: new Uint8Array([0, 0, 0, 255]),
      format: 'rgba' as const,
    };
    await db.kv.bulkPut([
      { key: 'logo_bitmap', value: bitmap },
      { key: 'logo_bitmap_key', value: 'shop/logo-a.png' },
    ]);
    const { shopLogoBitmap } = await import('./logoBitmap.ts');
    expect(await shopLogoBitmap(db)).toMatchObject({
      width: 1,
      height: 1,
      format: 'rgba',
    });
    await db.kv.put({ key: 'logo_bitmap_key', value: 'shop/logo-b.png' });
    expect(await shopLogoBitmap(db)).toMatchObject({ format: 'rgba' });
    await db.kv.delete('logo_bitmap_key');
    expect(await shopLogoBitmap(db)).toMatchObject({ format: 'rgba' });
    await db.kv.delete('logo_bitmap');
    expect(await shopLogoBitmap(db)).toBeNull();
  });

  it('streams on-hand history past the first page even with duplicate timestamps', async () => {
    const db = await readyDb('onhand-pages');
    const rows = Array.from({ length: 2100 }, (_, index) => ({
      id: `m-${String(index).padStart(5, '0')}`,
      product_id: 'p1',
      qty_delta_milli: 1,
      reason_code: 'opening',
      ref_type: 'opening',
      ref_id: 'p1',
      business_date: '2026-10-20',
      created_at: NOW,
    }));
    await db.stock_movements.bulkAdd(rows as never);
    expect(await onHandExact(db, 'p1')).toBe(2100);
    expect(await onHandExact(db, 'missing')).toBe(0);
  });

  it('bounds streamed on-hand history to one product when later ids have rows', async () => {
    const db = await readyDb('onhand-cross-product');
    const rows = [
      ...Array.from({ length: 1_025 }, (_, index) => ({
        id: `p1-${String(index).padStart(5, '0')}`,
        product_id: 'p1',
        qty_delta_milli: 1,
        reason_code: 'opening',
        ref_type: 'opening',
        ref_id: 'p1',
        business_date: '2026-10-20',
        created_at: 10_000 + index,
      })),
      ...Array.from({ length: 1_100 }, (_, index) => ({
        id: `p2-${String(index).padStart(5, '0')}`,
        product_id: 'p2',
        qty_delta_milli: 2,
        reason_code: 'opening',
        ref_type: 'opening',
        ref_id: 'p2',
        business_date: '2026-10-20',
        created_at: 50_000 + index,
      })),
    ];
    await db.stock_movements.bulkAdd(rows as never);
    expect(await onHandExact(db, 'p1')).toBe(1_025);
    expect(await onHandExact(db, 'p2')).toBe(2_200);
  });

  it('includes quotations and audit rows in firstBusinessDay and clears the cache on backdated expense', async () => {
    const empty = await readyDb('first-day-empty');
    expect(await firstBusinessDay(empty)).toBeNull();
    const db = await readyDb('first-day-ext');
    await addShop(db, { timezone: TZ, created_at: NOW });
    await db.quotations.put({
      id: 'q-old',
      quote_no: 'Q-1',
      business_date: '2026-01-05',
    } as never);
    expect(await firstBusinessDay(db)).toBe('2026-01-05');
    await db.audit_log.put({
      id: 'audit-old',
      action: 'shop_created',
      entity: 'shop',
      entity_id: 'shop',
      device_id: '',
      staff_id: '',
      created_at: Date.UTC(2025, 11, 31, 10),
    } as never);
    clearFirstBusinessDayCache();
    expect(await firstBusinessDay(db)).toBe('2025-12-31');

    const expenses = await readyDb('first-day-expense');
    await addShop(expenses, { timezone: TZ, created_at: NOW });
    const today = businessDate(NOW, TZ);
    expect(await firstBusinessDay(expenses)).toBe(today);
    const ctx = await ledgerContext(expenses, 'st-1');
    const backdated = addDays(today, -5);
    await createExpense(
      expenses,
      {
        expenseId: newId(),
        categoryId: 'ec-1',
        amount: 100,
        method: 'cash',
        date: backdated,
      },
      ctx,
      { role: 'owner', today, now: NOW },
    );
    expect(await firstBusinessDay(expenses)).toBe(backdated);
  });

  it('consumes stock moves through a write action for the streamed day close', async () => {
    const db = await readyDb('dayclose-write');
    await addShop(db);
    const amount = await writeAction(
      db,
      async (w) => {
        await w.insert('ledger_entries', {
          id: 'le-1',
          party_type: 'customer',
          party_id: 'c-1',
          amount: 1000,
          source_type: 'sale',
          source_id: 's-1',
          note: '',
          branch_id: 'br-1',
          device_id: 'dev-1',
          staff_id: 'st-1',
          business_date: '2026-10-27',
          created_at: NOW,
        });
        return 1;
      },
      {
        now: NOW,
        actor: 'st-1',
        tables: writeScope('ledger_entries', 'party_balances'),
      },
    );
    expect(amount).toBe(1);
    expect((await db.party_balances.get(['customer', 'c-1']))?.balance).toBe(
      1000,
    );
  });
});
