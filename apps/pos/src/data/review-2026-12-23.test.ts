import { businessDate, newId } from '@bikri/core';
import type { SyncedRow } from '@bikri/db';
import { afterEach, describe, expect, it } from 'vitest';
import { mergeRows, mergeScope } from '../sync/merge.ts';
import {
  DiscardChangedError,
  discardFailed,
  retryFailed,
} from '../sync/push.ts';
import {
  addOverride,
  addProduct,
  cartSignature,
  emptyCart,
  shopMoney,
  updateLine,
} from './cart.ts';
import {
  ledgerContext,
  productDetail,
  saveNewProduct,
  saveProductEdit,
} from './catalog.ts';
import { createCustomer } from './customers.ts';
import { saveDelivery } from './purchases.ts';
import { saveQuote, startQuoteCart } from './quotes.ts';
import { reportBundle } from './reportBundle.ts';
import { ensureReportDays } from './reportCache.ts';
import { summary } from './reports.ts';
import { completeSale, SaleInvalidError } from './sale.ts';
import { updateBranchSettings } from './settings.ts';
import { DEFAULT_STATEMENT_ITEM_LABELS } from './statement.ts';
import { createSupplier } from './suppliers.ts';
import { dropTestDbs } from './testDb.ts';
import {
  addShop,
  NOW,
  readyDb,
  sale,
  shopWithStock,
  t2Cart,
} from './testShop.ts';
import { customerStatement, statementCsv } from './udhaar.ts';

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = businessDate(NOW, TZ);

describe('23 Dec 2026 whole-app review regressions', () => {
  it('R02: over-refunded rows stay readable and keep both payouts visible', async () => {
    const db = await readyDb('r02-readers');
    await addShop(db, { created_at: NOW - 10 * 86_400_000 });
    const product = await saveNewProduct(
      db,
      { name_en: 'P', price: 1000, cost: 0, opening_milli: 1000 },
      await ledgerContext(db, 'st-1'),
      { now: NOW },
    );
    await db.sales.add({
      id: 's1',
      invoice_no: 'INV-A-1',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      customer_id: null,
      business_date: TODAY,
      created_at: NOW,
      tax_inclusive: 0,
      tax: 0,
      total: 1000,
      udhaar_amount: 0,
      status: 'paid',
      line_count: 1,
      items_qty_milli: 1000,
      gross_total: 1000,
      item_discount_total: 0,
      subtotal: 1000,
      bill_discount: 0,
      paid_total: 1000,
      cash_tendered: 1000,
      change_given: 0,
    } as never);
    await db.sale_lines.add({
      id: 'l1',
      sale_id: 's1',
      line_no: 1,
      product_id: product.id,
      business_date: TODAY,
      name_snapshot: 'P',
      sku_snapshot: '',
      qty_milli: 1000,
      unit_price: 1000,
      gross: 1000,
      discount_type: null,
      discount_value: 0,
      discount: 0,
      net: 1000,
      bill_discount_alloc: 0,
      tax_alloc: 0,
      rounding_alloc: 0,
      unit_cost_snapshot: 0,
      below_cost: 0,
      created_at: NOW,
    } as never);
    for (const [idx, at] of [
      [1, NOW + 1000],
      [2, NOW + 2000],
    ] as const) {
      await db.refunds.add({
        id: `r${idx}`,
        sale_id: 's1',
        kind: 'whole',
        reason: 'Faulty',
        method: 'cash',
        exact_amount: 1000,
        udhaar_part: 0,
        rounding: 0,
        amount: 1000,
        branch_id: 'br-1',
        device_id: idx === 1 ? 'dev-1' : 'dev-2',
        staff_id: 'st-1',
        business_date: TODAY,
        created_at: at,
      } as never);
      await db.refund_lines.add({
        id: `rl${idx}`,
        refund_id: `r${idx}`,
        sale_line_id: 'l1',
        qty_milli: 1000,
        amount: 1000,
        restock: 1,
        product_id: product.id,
        business_date: TODAY,
        created_at: at,
      } as never);
    }
    const direct = await summary(db, { from: TODAY, to: TODAY });
    expect(direct).toMatchObject({
      refunded: 2000,
      refundCount: 2,
      refundExcessMilli: 1000,
      grossProfit: 0,
    });
    const bundle = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      { now: NOW + 5000, today: TODAY, timeZone: TZ },
    );
    expect(bundle.summary.refunded).toBe(2000);
    expect(bundle.summary.refundExcessMilli).toBe(1000);
    expect(bundle.summary.grossProfit).toBe(0);
    const cached = await reportBundle(
      db,
      { from: TODAY, to: TODAY },
      {
        summaryOnly: true,
        now: NOW + 5000,
        today: TODAY,
        timeZone: TZ,
      },
    );
    expect(cached.summary).toEqual(bundle.summary);
    const detail = await productDetail(
      db,
      product.id,
      NOW + 5000,
      50,
      'avg',
      TZ,
    );
    expect(detail?.last14.at(-1)).toMatchObject({
      qty: 0,
      revenue: 0,
      refundExcessMilli: 1000,
    });
  });

  it('R04: a late refund invalidates later refund-day caches in the merge transaction', async () => {
    const db = await readyDb('r04-cache');
    await addShop(db, { created_at: Date.UTC(2026, 9, 1) });
    const refund = (id: string, date: string, at: number) => ({
      id,
      sale_id: 's1',
      kind: 'partial',
      reason: 'Faulty',
      method: 'cash',
      exact_amount: 100,
      udhaar_part: 0,
      rounding: 0,
      amount: 100,
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: date,
      created_at: at,
    });
    const refundLine = (
      id: string,
      refundId: string,
      date: string,
      at: number,
    ) => ({
      id,
      refund_id: refundId,
      sale_line_id: 'l1',
      qty_milli: 1000,
      amount: 100,
      restock: 1,
      product_id: 'p1',
      business_date: date,
      created_at: at,
    });
    await db.sales.add({
      id: 's1',
      invoice_no: 'INV-A-1',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: Date.UTC(2026, 9, 27, 9),
      tax_inclusive: 0,
      tax: 0,
      total: 300,
      udhaar_amount: 0,
      status: 'part_refunded',
      line_count: 1,
      items_qty_milli: 3000,
      gross_total: 300,
      item_discount_total: 0,
      subtotal: 300,
      bill_discount: 1,
      paid_total: 300,
      cash_tendered: 300,
      change_given: 0,
    } as never);
    await db.sale_lines.add({
      id: 'l1',
      sale_id: 's1',
      line_no: 1,
      product_id: 'p1',
      name_snapshot: 'P',
      qty_milli: 3000,
      unit_price: 100,
      gross: 300,
      discount_type: null,
      discount_value: 0,
      discount: 0,
      net: 300,
      bill_discount_alloc: 1,
      tax_alloc: 0,
      rounding_alloc: 0,
      unit_cost_snapshot: 0,
      created_at: Date.UTC(2026, 9, 27, 9),
      business_date: '2026-10-27',
    } as never);
    const r29 = refund('r29', '2026-10-29', Date.UTC(2026, 9, 29, 9));
    const rl29 = refundLine(
      'rl29',
      'r29',
      '2026-10-29',
      Date.UTC(2026, 9, 29, 9),
    );
    await db.refunds.add(r29 as never);
    await db.refund_lines.add(rl29 as never);
    const warm = () =>
      reportBundle(
        db,
        { from: '2026-10-29', to: '2026-10-29' },
        {
          summaryOnly: true,
          now: Date.UTC(2026, 9, 30, 9),
          today: '2026-10-30',
          timeZone: TZ,
        },
      );
    expect((await warm()).summary.grossProfit).toBe(-100);
    const r28 = refund('r28', '2026-10-28', Date.UTC(2026, 9, 28, 9));
    const rl28 = refundLine(
      'rl28',
      'r28',
      '2026-10-28',
      Date.UTC(2026, 9, 28, 9),
    );
    await db.transaction(
      'rw',
      mergeScope(['refunds', 'refund_lines'], false),
      (tx) =>
        mergeRows(
          tx,
          [
            { tbl: 'refunds', row: r28 as SyncedRow },
            { tbl: 'refund_lines', row: rl28 as SyncedRow },
          ],
          { caches: false },
        ),
    );
    expect((await warm()).summary.grossProfit).toBe(-99);
    await ensureReportDays(db, ['2026-10-29'], TZ);
    expect((await warm()).summary.grossProfit).toBe(-99);
  });

  it('R05: a cart product converted to a bundle cannot be paid as a simple line', async () => {
    const { db, ctx, phone, buds } = await shopWithStock('r05-bundle');
    await addShop(db);
    const cart = addProduct(emptyCart('c1'), buds, 1000, 'avg');
    await db.carts.put(cart);
    await saveProductEdit(
      db,
      buds.id,
      {
        name_en: String(buds.name_en),
        name_ur: String(buds.name_ur ?? ''),
        brand: String(buds.brand ?? ''),
        category_id: null,
        sku: String(buds.sku),
        unit: String(buds.unit ?? 'pc'),
        price: Number(buds.price),
        kind: 'bundle',
        track_stock: false,
        bundle_items: [{ component_product_id: phone.id, qty_milli: 1000 }],
      },
      ctx,
      { now: NOW + 1000 },
    );
    const outboxBefore = await db.outbox.count();
    const movesBefore = await db.stock_movements.count();
    await expect(
      completeSale(
        db,
        {
          saleId: 's-r05',
          cartId: 'c1',
          cart,
          money: shopMoney(await db.shop.get('shop')),
          rows: [{ method: 'cash', amount: 350000 }],
          print: false,
          maxDiscountBp: 10000,
        },
        ctx,
        NOW + 2000,
      ),
    ).rejects.toMatchObject({ message: 'product changed' });
    expect(await db.sales.count()).toBe(0);
    expect(await db.payments.count()).toBe(0);
    expect(await db.stock_movements.count()).toBe(movesBefore);
    expect(await db.outbox.count()).toBe(outboxBefore);
  });

  it('R06: concurrent hard-limit sales block the second until an explicit override', async () => {
    const { db, ctx, phone } = await shopWithStock('r06-credit');
    await addShop(db);
    const customer = await createCustomer(
      db,
      { name: 'Big', phone: '' },
      'st-1',
      NOW,
    );
    await db.customers.update(customer.id, {
      credit_limit: 5_000_000,
      hard_limit: 1,
    });
    const cart1 = {
      ...addProduct(emptyCart('c1'), phone, 1000, 'avg'),
      customer_id: customer.id,
    };
    const cart2 = {
      ...addProduct(emptyCart('c2'), phone, 1000, 'avg'),
      customer_id: customer.id,
    };
    const first = completeSale(
      db,
      sale(cart1, [{ method: 'udhaar', amount: 4_200_000 }], {
        saleId: 'r06-1',
        cartId: 'c1',
      }),
      ctx,
      NOW,
    );
    const second = completeSale(
      db,
      sale(cart2, [{ method: 'udhaar', amount: 4_200_000 }], {
        saleId: 'r06-2',
        cartId: 'c2',
      }),
      ctx,
      NOW,
    );
    const results = await Promise.allSettled([first, second]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(
      rejected?.status === 'rejected' &&
        rejected.reason instanceof SaleInvalidError,
    ).toBe(true);
    expect(
      (await db.party_balances.get(['customer', customer.id]))?.balance,
    ).toBe(4_200_000);
    expect(await db.sales.count()).toBe(1);
    const approved = addOverride(cart2, {
      permission: 'udhaar.hard_limit',
      approved_by: 'st-2',
      bound_cart: cartSignature(cart2),
      bound_udhaar: 4_200_000,
    });
    const retried = await completeSale(
      db,
      sale(approved, [{ method: 'udhaar', amount: 4_200_000 }], {
        saleId: 'r06-2',
        cartId: 'c2',
      }),
      ctx,
      NOW + 1,
    );
    expect(retried.created).toBe(true);
    expect(await db.sales.count()).toBe(2);
    expect(
      (await db.audit_log.toArray()).filter((row) => row.action === 'override'),
    ).toHaveLength(1);
  });

  it('R07: Discard refuses a transaction another tab retried in the race window', async () => {
    const { db, ctx, phone, buds } = await shopWithStock('r07-discard');
    await addShop(db);
    const cart = t2Cart(phone, buds);
    await db.carts.put(cart);
    await completeSale(
      db,
      sale(cart, [{ method: 'cash', amount: 5_000_000 }], { saleId: 's-r07' }),
      ctx,
      NOW,
    );
    await db.carts.put(cart);
    const ops = await db.outbox.toArray();
    await db.outbox
      .where('seq')
      .anyOf(ops.map((o) => o.seq as number))
      .modify({ status: 'failed' });
    const first = ops.find((o) => o.seq !== undefined);
    if (first?.seq === undefined) throw new Error('no op');
    const original = db.transaction.bind(db);
    let injected = false;
    (
      db as unknown as { transaction: (...args: unknown[]) => unknown }
    ).transaction = (...args: unknown[]) => {
      if (!injected && Array.isArray(args[1]) && args[1].includes('sales')) {
        injected = true;
        return (async () => {
          await retryFailed(db, [first.seq as number]);
          return (original as (...rest: unknown[]) => unknown)(...args);
        })();
      }
      return (original as (...rest: unknown[]) => unknown)(...args);
    };
    await expect(discardFailed(db, [first.seq])).rejects.toBeInstanceOf(
      DiscardChangedError,
    );
    expect(await db.sales.count()).toBe(1);
    expect(await db.outbox.count()).toBe(ops.length);
    expect(await db.outbox.where('status').equals('pending').count()).toBe(
      ops.length,
    );
  });

  it('R07/F3: Discard compares the dialog selection after Retry-then-fail', async () => {
    const { db, ctx, phone, buds } = await shopWithStock(
      'f3-discard-retry-fail',
    );
    await addShop(db);
    const cart = t2Cart(phone, buds);
    await db.carts.put(cart);
    await completeSale(
      db,
      sale(cart, [{ method: 'cash', amount: 5_000_000 }], { saleId: 's-f3' }),
      ctx,
      NOW,
    );
    await db.carts.put(cart);
    const ops = await db.outbox.toArray();
    await db.outbox
      .where('seq')
      .anyOf(ops.map((o) => o.seq as number))
      .modify({ status: 'failed' });
    const txId = String(ops[0]?.tx_id ?? '');
    const reviewed = await db.outbox.where('tx_id').equals(txId).toArray();
    const seqs = reviewed
      .map((entry) => entry.seq)
      .filter((seq): seq is number => seq !== undefined);
    await retryFailed(db, seqs);
    const retried = await db.outbox.where('tx_id').equals(txId).toArray();
    expect(retried.every((entry) => entry.op_id !== undefined)).toBe(true);
    expect(
      retried.some(
        (entry) =>
          reviewed.find((old) => old.seq === entry.seq)?.op_id !== entry.op_id,
      ),
    ).toBe(true);
    await db.outbox.where('tx_id').equals(txId).modify({ status: 'failed' });
    await expect(discardFailed(db, reviewed)).rejects.toBeInstanceOf(
      DiscardChangedError,
    );
    expect(await db.sales.count()).toBe(1);
    expect(await db.outbox.count()).toBe(reviewed.length);
    expect(await db.outbox.where('status').equals('failed').count()).toBe(
      reviewed.length,
    );
  });

  it('R08: concurrent deliveries compute the running weighted average under the lock', async () => {
    const { db, ctx, phone } = await shopWithStock('r08-delivery');
    await addShop(db);
    const supplier = await createSupplier(
      db,
      { name: 'Sup' },
      ctx,
      'st-1',
      NOW,
    );
    await Promise.all([
      saveDelivery(
        db,
        {
          purchaseId: 'd1',
          supplierId: supplier.id,
          date: TODAY,
          lines: [
            {
              productId: phone.id,
              qtyMilli: 1000,
              unitCost: 2_600_000,
            },
          ],
          otherCharges: 0,
          paidNow: 0,
        },
        ctx,
        { today: TODAY, now: NOW + 1000 },
      ),
      saveDelivery(
        db,
        {
          purchaseId: 'd2',
          supplierId: supplier.id,
          date: TODAY,
          lines: [
            {
              productId: phone.id,
              qtyMilli: 1000,
              unitCost: 500_000,
            },
          ],
          otherCharges: 0,
          paidNow: 0,
        },
        ctx,
        { today: TODAY, now: NOW + 2000 },
      ),
    ]);
    expect(Number((await db.products.get(phone.id))?.avg_cost)).toBe(2_300_000);
    expect((await db.stock_levels.get(phone.id))?.on_hand_milli).toBe(3000);
  });

  it('R09: a stale terms-only quote edit is refused and keeps the newer quantity', async () => {
    const { db, ctx, buds } = await shopWithStock('r09-quote');
    await addShop(db);
    const money = shopMoney(await db.shop.get('shop'));
    const baseCart = {
      ...addProduct(emptyCart('c1'), buds, 1000, 'avg'),
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: '2026-11-03',
        terms: '',
        mode: 'new' as const,
      },
    };
    await db.carts.put(baseCart);
    const { quote } = await saveQuote(db, {
      cartId: 'c1',
      cart: baseCart,
      money,
      validUntil: '2026-11-03',
      terms: 'old',
      staffId: 'st-1',
      now: NOW + 10,
    });
    const c2 = await startQuoteCart(db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'edit',
      now: NOW + 20,
    });
    const c3 = await startQuoteCart(db, {
      quoteId: quote.id,
      cartId: 'c3',
      mode: 'edit',
      now: NOW + 30,
    });
    const key = c2.lines[0]?.key ?? '';
    const c2qty = updateLine(c2, key, { qty_milli: 2000 });
    await db.carts.put(c2qty);
    await saveQuote(db, {
      cartId: 'c2',
      cart: c2qty,
      money,
      validUntil: '2026-11-03',
      terms: 'old',
      staffId: 'st-1',
      now: NOW + 40,
    });
    const c3new = {
      ...c3,
      quote: {
        ...c3.quote!,
        terms: 'new terms',
      },
    };
    await db.carts.put(c3new);
    await expect(
      saveQuote(db, {
        cartId: 'c3',
        cart: c3new,
        money,
        validUntil: '2026-11-03',
        terms: 'new terms',
        staffId: 'st-1',
        now: NOW + 50,
      }),
    ).rejects.toMatchObject({ code: 'stale' });
    const line = (
      await db.quotation_lines.where('quote_id').equals(quote.id).toArray()
    )[0];
    expect(line?.qty_milli).toBe(2000);
    expect((await db.quotations.get(quote.id))?.note).toBe('old');
    expect((await db.carts.get('c3'))?.lines[0]?.qty_milli).toBe(1000);
    expect(ctx).toBeDefined();
  });

  it('R09/F6: an old edit cart without a baseline is refused even before another edit', async () => {
    const { db, buds } = await shopWithStock('f6-old-quote-draft');
    await addShop(db);
    const money = shopMoney(await db.shop.get('shop'));
    const baseCart = {
      ...addProduct(emptyCart('c1'), buds, 1000, 'avg'),
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: '2026-11-03',
        terms: '',
        mode: 'new' as const,
      },
    };
    await db.carts.put(baseCart);
    const { quote } = await saveQuote(db, {
      cartId: 'c1',
      cart: baseCart,
      money,
      validUntil: '2026-11-03',
      terms: 'old',
      staffId: 'st-1',
      now: NOW + 10,
    });
    const c2 = await startQuoteCart(db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'edit',
      now: NOW + 20,
    });
    const c3 = await startQuoteCart(db, {
      quoteId: quote.id,
      cartId: 'c3',
      mode: 'edit',
      now: NOW + 30,
    });
    const key = c2.lines[0]?.key ?? '';
    const c2qty = updateLine(c2, key, { qty_milli: 2000 });
    await db.carts.put(c2qty);
    await saveQuote(db, {
      cartId: 'c2',
      cart: c2qty,
      money,
      validUntil: '2026-11-03',
      terms: 'old',
      staffId: 'st-1',
      now: NOW + 40,
    });
    // Simulate an edit cart persisted by 1.2.58 before base_signature existed.
    const oldQuote = { ...c3.quote! };
    delete (oldQuote as { base_signature?: string }).base_signature;
    const c3old = {
      ...c3,
      quote: { ...oldQuote, terms: 'old draft terms' },
    };
    await db.carts.put(c3old);
    await expect(
      saveQuote(db, {
        cartId: 'c3',
        cart: c3old,
        money,
        validUntil: '2026-11-03',
        terms: 'old draft terms',
        staffId: 'st-1',
        now: NOW + 50,
      }),
    ).rejects.toMatchObject({ code: 'stale' });
    const line = (
      await db.quotation_lines.where('quote_id').equals(quote.id).toArray()
    )[0];
    expect(line?.qty_milli).toBe(2000);
    expect((await db.quotations.get(quote.id))?.note).toBe('old');
    expect((await db.carts.get('c3'))?.lines[0]?.qty_milli).toBe(1000);
  });

  it('R10: two preloaded conversion carts cannot both pay on one till', async () => {
    const { db, ctx, buds } = await shopWithStock('r10-convert');
    await addShop(db);
    const money = shopMoney(await db.shop.get('shop'));
    const baseCart = {
      ...addProduct(emptyCart('c1'), buds, 1000, 'avg'),
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: '2026-11-03',
        terms: '',
        mode: 'new' as const,
      },
    };
    await db.carts.put(baseCart);
    const { quote } = await saveQuote(db, {
      cartId: 'c1',
      cart: baseCart,
      money,
      validUntil: '2026-11-03',
      terms: '',
      staffId: 'st-1',
      now: NOW + 10,
    });
    const conv2 = await startQuoteCart(db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'convert',
      now: NOW + 20,
    });
    const conv3 = await startQuoteCart(db, {
      quoteId: quote.id,
      cartId: 'c3',
      mode: 'convert',
      now: NOW + 30,
    });
    const total = conv2.lines[0]?.unit_price ?? 0;
    const rows = [{ method: 'cash' as const, amount: total }];
    const first = await completeSale(
      db,
      {
        saleId: 'r10-1',
        cartId: 'c2',
        cart: conv2,
        money,
        rows,
        print: false,
        maxDiscountBp: 10000,
        quoteId: quote.id,
      },
      ctx,
      NOW + 40,
    );
    expect(first.created).toBe(true);
    await expect(
      completeSale(
        db,
        {
          saleId: 'r10-2',
          cartId: 'c3',
          cart: conv3,
          money,
          rows,
          print: false,
          maxDiscountBp: 10000,
          quoteId: quote.id,
        },
        ctx,
        NOW + 50,
      ),
    ).rejects.toMatchObject({ message: 'quote converted' });
    expect(await db.sales.count()).toBe(1);
    expect(await db.payments.count()).toBe(1);
    expect((await db.quotations.get(quote.id))?.converted_sale_id).toBe(
      'r10-1',
    );
    // A retry of the original sale id is idempotent, not a second conversion.
    const replay = await completeSale(
      db,
      {
        saleId: 'r10-1',
        cartId: 'c2',
        cart: conv2,
        money,
        rows,
        print: false,
        maxDiscountBp: 10000,
        quoteId: quote.id,
      },
      ctx,
      NOW + 60,
    );
    expect(replay.created).toBe(false);
    expect(await db.sales.count()).toBe(1);
  });

  it('R11: a partial branch save preserves a remote field and audits only intent', async () => {
    const db = await readyDb('r11-branch');
    await addShop(db);
    await db.branches.update('br-1', {
      name: 'Main',
      bill_prefix: 'MAIN',
      address: 'Addr',
      phone: '0300-OLD',
    } as never);
    await db.branches.update('br-1', {
      phone: '0300-REMOTE',
      updated_at: NOW,
      rev: 2,
    } as never);
    await updateBranchSettings(
      db,
      'br-1',
      { name: 'Renamed' },
      'st-1',
      NOW + 1000,
    );
    const branch = await db.branches.get('br-1');
    expect(branch?.name).toBe('Renamed');
    expect(branch?.phone).toBe('0300-REMOTE');
    const last = (await db.outbox.where('tbl').equals('branches').toArray()).at(
      -1,
    );
    expect(last?.changed_fields).toEqual(['name']);
    const audit = (
      await db.audit_log.where('entity').equals('branches').toArray()
    ).at(-1);
    expect(JSON.parse(String(audit?.after_json))).toEqual({ name: 'Renamed' });
  });

  it('R15: bundle statements group one priced pack and unpriced components in CSV', async () => {
    const db = await readyDb('r15-statement');
    await addShop(db, { created_at: NOW - 10 * 86_400_000 });
    await db.ledger_entries.add({
      id: 'le15',
      party_type: 'customer',
      party_id: 'cust15',
      amount: 2500,
      source_type: 'sale',
      source_id: 's15',
      note: 'INV-1',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW,
    } as never);
    await db.sales.add({
      id: 's15',
      invoice_no: 'INV-1',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW,
      status: 'paid',
      line_count: 2,
      total: 2500,
      tax_inclusive: 0,
      udhaar_amount: 2500,
    } as never);
    await db.sale_lines.bulkAdd([
      {
        id: 'sl15a',
        sale_id: 's15',
        line_no: 1,
        product_id: 'c2',
        business_date: TODAY,
        name_snapshot: 'Two',
        qty_milli: 1000,
        unit_price: 1458,
        net: 1458,
        bill_discount_alloc: 0,
        tax_alloc: 0,
        rounding_alloc: 0,
        unit_cost_snapshot: 500,
        bundle_id: 'pack',
        bundle_group: 'g1',
        bundle_name: 'Pack',
        bundle_qty: 1,
        bundle_price: 2500,
        bundle_discount: 0,
        bundle_component_qty_milli: 1000,
        created_at: NOW,
      },
      {
        id: 'sl15b',
        sale_id: 's15',
        line_no: 2,
        product_id: 'c1',
        business_date: TODAY,
        name_snapshot: 'One',
        qty_milli: 1000,
        unit_price: 1042,
        net: 1042,
        bill_discount_alloc: 0,
        tax_alloc: 0,
        rounding_alloc: 0,
        unit_cost_snapshot: 700,
        bundle_id: 'pack',
        bundle_group: 'g1',
        bundle_name: 'Pack',
        bundle_qty: 1,
        bundle_price: 2500,
        bundle_discount: 0,
        bundle_component_qty_milli: 1000,
        created_at: NOW,
      },
    ] as never);
    const stmt = await customerStatement(
      db,
      'cust15',
      undefined,
      Number.POSITIVE_INFINITY,
      true,
      false,
    );
    expect(stmt.rows[0]?.items).toHaveLength(1);
    expect(stmt.rows[0]?.items?.[0]).toMatchObject({
      name: 'Pack',
      qtyMilli: 1000,
      amount: 2500,
      bundleComponents: [
        { name: 'Two', qtyMilli: 1000 },
        { name: 'One', qtyMilli: 1000 },
      ],
    });
    const csv = statementCsv(
      stmt.rows.map((row) => ({
        date: String(row.entry.business_date),
        description: row.kind,
        debit: row.debit,
        credit: row.credit,
        balance: row.balance,
        items: row.items,
      })),
      DEFAULT_STATEMENT_ITEM_LABELS,
    );
    expect(csv).toContain('Pack × 1 — Rs 25');
    expect(csv).toContain('Two × 1');
    expect(csv).toContain('One × 1');
    expect(csv).not.toContain('14.58 each');
    expect(csv).not.toContain('10.42 each');
    const hiddenCsv = statementCsv(
      stmt.rows.map((row) => ({
        date: String(row.entry.business_date),
        description: row.kind,
        debit: row.debit,
        credit: row.credit,
        balance: row.balance,
        items: row.items,
      })),
      DEFAULT_STATEMENT_ITEM_LABELS,
      false,
    );
    expect(hiddenCsv).toContain('Pack × 1 — Rs 25');
    expect(hiddenCsv).not.toContain('Two × 1');
    expect(hiddenCsv).not.toContain('One × 1');
    const urduCsv = statementCsv(
      stmt.rows.map((row) => ({
        date: String(row.entry.business_date),
        description: row.kind,
        debit: row.debit,
        credit: row.credit,
        balance: row.balance,
        items: row.items,
      })),
      {
        line: '{{name}} × {{qty}} · {{unitPrice}} فی عدد — {{amount}}',
        bundle: '{{name}} × {{qty}} — {{amount}}',
        component: '{{name}} × {{qty}}',
      },
    );
    expect(urduCsv).not.toContain(' each ');
  });

  it('R17: archive reference validation rejects an orphan product category', async () => {
    const db = await readyDb('r17-refs');
    await addShop(db, { created_at: NOW - 1000 });
    await db.expense_categories.clear();
    await db.categories.add({
      id: 'cat-new',
      name_en: 'New',
      sort_order: 0,
      created_at: NOW + 2000,
      updated_at: NOW + 2000,
      deleted_at: null,
      rev: 1,
    } as never);
    await db.products.add({
      id: 'old-prod',
      name_en: 'Old product',
      name_ur: '',
      brand: '',
      category_id: 'cat-new',
      sku: 'OLD-1',
      unit: 'pc',
      price: 1000,
      last_cost: 0,
      avg_cost: 0,
      min_stock_milli: 0,
      track_stock: 1,
      warranty_days: 0,
      notes: '',
      kind: 'simple',
      bundle_since: null,
      created_at: NOW,
      updated_at: NOW + 2000,
      deleted_at: null,
      rev: 2,
      updated_by: 'st-1',
    } as never);
    const { buildShopExport } = await import('./shopExport.ts');
    const { parseExportFile, validateRestoreReferences } = await import(
      '../admin/restore.ts'
    );
    const exported = await buildShopExport(db, { now: NOW + 1000 });
    // The producer detects the reclassified master row and restarts with a cutoff
    // that includes the referenced category.
    const parsed = await parseExportFile(exported.blob);
    const cats = await parsed.tables
      .find((t) => t.tbl === 'categories')
      ?.loadRows?.();
    const prods = await parsed.tables
      .find((t) => t.tbl === 'products')
      ?.loadRows?.();
    expect(cats?.some((row) => row.id === 'cat-new')).toBe(true);
    expect(
      prods?.some(
        (row) => row.id === 'old-prod' && row.category_id === 'cat-new',
      ),
    ).toBe(true);
    await expect(validateRestoreReferences(parsed)).resolves.toBeUndefined();
    expect(newId()).toBeTruthy();
  });
});
