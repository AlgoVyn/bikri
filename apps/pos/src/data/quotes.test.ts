import { afterEach, describe, expect, it } from 'vitest';
import {
  addBundle,
  addProduct,
  addQuickSale,
  emptyCart,
  removeLine,
  setBundleDiscount,
  shopMoney,
  updateLine,
} from './cart.ts';
import { saveNewProduct } from './catalog.ts';
import { createCustomer } from './customers.ts';
import {
  cancelQuote,
  loadQuoteLineDiscounts,
  queueQuotePrint,
  quoteShareText,
  quoteStatus,
  quotesCsv,
  saveQuote,
  startNewQuote,
  startQuoteCart,
} from './quotes.ts';
import { completeSale } from './sale.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, sale, shopWithStock, t2Cart } from './testShop.ts';

afterEach(dropTestDbs);

const DAY = '2026-10-27';
const VALID = '2026-11-03';

async function quoteFixture(prefix = 'quote') {
  const fx = await shopWithStock(prefix);
  await addShop(fx.db);
  const money = shopMoney(await fx.db.shop.get('shop'));
  const cart = {
    ...t2Cart(fx.phone, fx.buds),
    quote: {
      quote_id: null,
      quote_no: null,
      valid_until: VALID,
      terms: '50% advance',
      mode: 'new' as const,
    },
  };
  await fx.db.carts.put(cart);
  return { ...fx, money, cart };
}

describe('quotes (D-305)', () => {
  it('saves a quote with its own number, lines and no stock or money rows', async () => {
    const fx = await quoteFixture('quote-save');
    const before = await fx.db.stock_levels.toArray();
    const result = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: '50% advance',
      staffId: 'st-1',
      now: NOW,
    });
    expect(result.created).toBe(true);
    expect(result.quote).toMatchObject({
      quote_no: 'QTN-A-1',
      quote_seq: 1,
      status: 'open',
      business_date: DAY,
      valid_until: VALID,
      total: 4300000,
      line_count: 2,
      note: '50% advance',
    });
    expect(
      await fx.db.quotation_lines
        .where('quote_id')
        .equals(result.quote.id)
        .count(),
    ).toBe(2);
    expect(await fx.db.stock_levels.toArray()).toEqual(before);
    expect(await fx.db.payments.count()).toBe(0);
    expect(await fx.db.ledger_entries.count()).toBe(0);
    expect(await fx.db.sales.count()).toBe(0);
    expect(await fx.db.kv.get('quote_seq')).toMatchObject({ value: 1 });
    expect((await fx.db.carts.get('c1'))?.lines).toEqual([]);
    const tables = new Set((await fx.db.outbox.toArray()).map((op) => op.tbl));
    expect(tables.has('quotations')).toBe(true);
    expect(tables.has('quotation_lines')).toBe(true);
    expect(tables.has('stock_movements')).toBe(false);
    expect(tables.has('payments')).toBe(false);
  });

  it('rejects a new quote for a deleted customer without writing documents (POS-M6)', async () => {
    const fx = await quoteFixture('quote-deleted-customer');
    const customer = await createCustomer(
      fx.db,
      { name: 'Gone Customer', phone: '+923001112233' },
      'st-1',
      NOW,
    );
    await fx.db.customers.update(customer.id, { deleted_at: NOW + 1 });
    const cart = { ...fx.cart, customer_id: customer.id };
    await fx.db.carts.put(cart);
    await expect(
      saveQuote(fx.db, {
        cartId: 'c1',
        cart,
        money: fx.money,
        validUntil: VALID,
        terms: '',
        staffId: 'st-1',
        now: NOW + 2,
      }),
    ).rejects.toMatchObject({ code: 'customer' });
    expect(await fx.db.quotations.count()).toBe(0);
    expect(
      (await fx.db.outbox.toArray()).some(
        (entry) => entry.tbl === 'quotations',
      ),
    ).toBe(false);
  });

  it('edits the quote in place and keeps its number', async () => {
    const fx = await quoteFixture('quote-edit');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: 'old',
      staffId: 'st-1',
      now: NOW,
    });
    const editCart = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'edit',
      now: NOW + 1000,
    });
    const firstLine = editCart.lines[0];
    if (!firstLine) throw new Error('missing line');
    const changed = updateLine(editCart, firstLine.key, { qty_milli: 2000 });
    await fx.db.carts.put(changed);
    const result = await saveQuote(fx.db, {
      cartId: 'c2',
      cart: changed,
      money: fx.money,
      validUntil: '2026-11-10',
      terms: 'new terms',
      staffId: 'st-1',
      now: NOW + 2000,
    });
    expect(result.created).toBe(false);
    expect(result.quote.id).toBe(quote.id);
    expect(result.quote.quote_no).toBe('QTN-A-1');
    expect(result.quote.note).toBe('new terms');
    expect(result.quote.valid_until).toBe('2026-11-10');
    expect(await fx.db.quotations.count()).toBe(1);
    expect(
      await fx.db.quotation_lines.where('quote_id').equals(quote.id).count(),
    ).toBe(2);
    const stored = await fx.db.quotation_lines
      .where('quote_id')
      .equals(quote.id)
      .toArray();
    expect(stored.find((line) => line.id === firstLine.key)?.qty_milli).toBe(
      2000,
    );
  });

  it('keeps a quote identity on a cross-till edit, queues the header and stamps the acting device', async () => {
    const fx = await quoteFixture('quote-cross-till');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    await fx.db.kv.put({
      key: 'device',
      value: {
        id: 'dev-2',
        name: 'Counter 2',
        code: 'B',
        branch_id: 'br-1',
        is_admin: false,
      },
    });
    const edit = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'edit',
      now: NOW + 1000,
    });
    const firstLine = edit.lines[0];
    if (!firstLine) throw new Error('quote has no line');
    firstLine.note = 'IMEI 123';
    await fx.db.carts.put({ ...edit, updated_at: NOW + 1000 });
    const saved = await saveQuote(fx.db, {
      cartId: 'c2',
      cart: edit,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW + 2000,
    });
    expect(saved.quote).toMatchObject({
      device_id: 'dev-1',
      branch_id: 'br-1',
    });
    const header = (await fx.db.outbox.toArray())
      .filter((entry) => entry.tbl === 'quotations')
      .at(-1);
    expect(header).toBeDefined();
    expect(header?.changed_fields).not.toContain('device_id');
    expect(header?.changed_fields).not.toContain('branch_id');
    await cancelQuote(fx.db, {
      quoteId: quote.id,
      reason: 'Cross till',
      staffId: 'st-1',
      now: NOW + 3000,
    });
    const audit = (await fx.db.audit_log.toArray()).find(
      (row) => row.action === 'quote_cancel',
    );
    expect(audit?.device_id).toBe('dev-2');
  });

  it('cancels an open quote without touching stock or money', async () => {
    const fx = await quoteFixture('quote-cancel');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    const cancelled = await cancelQuote(fx.db, {
      quoteId: quote.id,
      reason: 'Customer declined',
      staffId: 'st-1',
      now: NOW + 1000,
    });
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      cancelled_reason: 'Customer declined',
    });
    await expect(
      cancelQuote(fx.db, {
        quoteId: quote.id,
        reason: 'again',
        staffId: 'st-1',
      }),
    ).rejects.toMatchObject({ code: 'terminal' });
  });

  it('duplicates a cancelled quote instead of rejecting it', async () => {
    const fx = await quoteFixture('quote-duplicate-cancelled');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    await cancelQuote(fx.db, {
      quoteId: quote.id,
      reason: 'No',
      staffId: 'st-1',
      now: NOW + 1000,
    });
    const duplicate = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'duplicate',
      now: NOW + 2000,
    });
    expect(duplicate.quote).toMatchObject({ mode: 'new', quote_id: null });
    expect(duplicate.lines.length).toBeGreaterThan(0);
  });

  it('converts a quote into a normal sale and marks it converted', async () => {
    const fx = await quoteFixture('quote-convert');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    const convertCart = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'convert',
      now: NOW + 1000,
    });
    const result = await completeSale(
      fx.db,
      sale(convertCart, [{ method: 'cash', amount: 4300000 }], {
        quoteId: quote.id,
        saleId: 'sale-quote-1',
      }),
      fx.ctx,
      NOW + 2000,
    );
    expect(result.created).toBe(true);
    expect(await fx.db.sales.get('sale-quote-1')).toMatchObject({
      invoice_no: 'A-A-1',
      total: 4300000,
    });
    expect(await fx.db.quotations.get(quote.id)).toMatchObject({
      status: 'converted',
      converted_sale_id: 'sale-quote-1',
    });
    expect(
      (await fx.db.audit_log.toArray()).filter(
        (row) => row.action === 'quote_convert',
      ).length,
    ).toBe(1);
  });

  it('derives open/expired/converted/cancelled status and exports a share CSV', async () => {
    expect(
      quoteStatus({ status: 'open', valid_until: '2026-10-26' }, DAY),
    ).toBe('expired');
    expect(quoteStatus({ status: 'open', valid_until: DAY }, DAY)).toBe('open');
    expect(quoteStatus({ status: 'converted', valid_until: DAY }, DAY)).toBe(
      'converted',
    );
    const csv = quotesCsv(
      [
        {
          quote_no: 'QTN-A-1',
          business_date: DAY,
          valid_until: VALID,
          customer_name: 'Ali',
          customer_phone: '+923001234567',
          items_qty_milli: 1000,
          subtotal: 100000,
          item_discount_total: 0,
          bill_discount: 0,
          tax: 0,
          total: 100000,
          status: 'open',
          staff_id: 'st-1',
          device_id: 'dev-1',
        },
      ],
      new Map([['st-1', 'Adnan']]),
      new Map([['dev-1', 'Counter 1']]),
    );
    expect(csv.split('\r\n')[0]).toBe(
      'quote_no,date,valid_until,customer,phone,items,subtotal,discounts,tax,total,status,staff,device',
    );
    expect(csv).toContain('QTN-A-1');
    const expired = quotesCsv(
      [
        {
          quote_no: 'QTN-A-2',
          business_date: DAY,
          valid_until: '2026-10-26',
          customer_name: 'Ali',
          customer_phone: '+923001234567',
          items_qty_milli: 1000,
          subtotal: 100000,
          item_discount_total: 0,
          bill_discount: 0,
          tax: 0,
          total: 100000,
          status: 'open',
          staff_id: 'st-1',
          device_id: 'dev-1',
        },
      ],
      new Map(),
      new Map(),
      DAY,
    );
    expect(expired).toContain(',expired,');
  });

  it('rejects invalid quote input and terminal transitions', async () => {
    const fx = await quoteFixture('quote-errors');
    const base = {
      cartId: 'c1' as const,
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    };
    await expect(
      saveQuote(fx.db, { ...base, cart: { ...fx.cart, lines: [] } }),
    ).rejects.toMatchObject({ code: 'empty' });
    await expect(
      saveQuote(fx.db, { ...base, terms: 'x'.repeat(501) }),
    ).rejects.toMatchObject({ code: 'note' });
    await expect(
      saveQuote(fx.db, { ...base, validUntil: 'not-a-date' }),
    ).rejects.toMatchObject({ code: 'validity' });
    await expect(
      saveQuote(fx.db, { ...base, validUntil: '2026-10-26' }),
    ).rejects.toMatchObject({ code: 'validity' });
    await expect(
      saveQuote(fx.db, { ...base, validUntil: '2027-11-03' }),
    ).rejects.toMatchObject({ code: 'validity' });
    await expect(
      saveQuote(fx.db, {
        ...base,
        cart: {
          ...fx.cart,
          quote: {
            quote_id: 'missing',
            quote_no: 'QTN-A-9',
            valid_until: VALID,
            terms: '',
            mode: 'edit',
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'missing' });
    await expect(
      startQuoteCart(fx.db, { quoteId: 'missing', cartId: 'c1', mode: 'edit' }),
    ).rejects.toMatchObject({ code: 'missing' });
    const line = fx.cart.lines[0];
    if (!line) throw new Error('missing line');
    await expect(
      saveQuote(fx.db, {
        ...base,
        cart: {
          ...fx.cart,
          lines: Array.from({ length: 61 }, (_, index) => ({
            ...line,
            key: `line-${index}`,
          })),
        },
      }),
    ).rejects.toMatchObject({ code: 'empty' });
    await expect(startNewQuote(fx.db, 'c1', NOW)).rejects.toMatchObject({
      code: 'changed',
    });
    await expect(
      cancelQuote(fx.db, { quoteId: 'missing', reason: 'x', staffId: 'st-1' }),
    ).rejects.toMatchObject({ code: 'missing' });
    const { quote } = await saveQuote(fx.db, { ...base, cart: fx.cart });
    await expect(
      cancelQuote(fx.db, {
        quoteId: quote.id,
        reason: 'x'.repeat(121),
        staffId: 'st-1',
      }),
    ).rejects.toMatchObject({ code: 'note' });
    const cancelled = await cancelQuote(fx.db, {
      quoteId: quote.id,
      reason: 'No',
      staffId: 'st-1',
      now: NOW + 1000,
    });
    expect(quoteStatus(cancelled, DAY)).toBe('cancelled');
    await expect(
      startQuoteCart(fx.db, {
        quoteId: quote.id,
        cartId: 'c2',
        mode: 'edit',
      }),
    ).rejects.toMatchObject({ code: 'terminal' });
  });

  it('uses a converter guard on a converted quote', async () => {
    const fx = await quoteFixture('quote-guard');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    await fx.db.quotations.update(quote.id, {
      status: 'converted',
      converted_sale_id: 's1',
      converted_at: NOW,
    });
    await expect(
      startQuoteCart(fx.db, {
        quoteId: quote.id,
        cartId: 'c2',
        mode: 'convert',
      }),
    ).rejects.toMatchObject({ code: 'terminal' });
    await expect(
      startQuoteCart(fx.db, {
        quoteId: quote.id,
        cartId: 'c3',
        mode: 'edit',
      }),
    ).rejects.toMatchObject({ code: 'terminal' });
  });

  it('removes a line on edit and supports a normal cart and empty CSV maps', async () => {
    const fx = await quoteFixture('quote-remove');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    const editCart = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'edit',
      now: NOW + 1000,
    });
    const removed = removeLine(editCart, editCart.lines[0]?.key ?? '');
    await fx.db.carts.put(removed);
    const result = await saveQuote(fx.db, {
      cartId: 'c2',
      cart: removed,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW + 2000,
    });
    const active = await fx.db.quotation_lines
      .where('quote_id')
      .equals(quote.id)
      .filter((line) => line.deleted_at === null)
      .count();
    expect(active).toBe(1);
    expect(result.quote.line_count).toBe(1);

    const normal = {
      ...t2Cart(fx.phone, fx.buds),
      id: 'c3' as const,
    };
    await fx.db.carts.put(normal);
    const second = await saveQuote(fx.db, {
      cartId: 'c3',
      cart: normal,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW + 3000,
    });
    expect(second.quote.quote_no).toBe('QTN-A-2');
    expect(quotesCsv([], new Map(), new Map()).split('\r\n')).toHaveLength(1);
    expect(
      quoteShareText(
        { id: 'q', quote_no: 'Q', valid_until: VALID, total: 100 } as never,
        [],
        'Shop',
      ),
    ).toContain('Shop');
  });

  it('rejects an edit of a cancelled quote and a stale cart', async () => {
    const fx = await quoteFixture('quote-terminal');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    await cancelQuote(fx.db, {
      quoteId: quote.id,
      reason: 'No',
      staffId: 'st-1',
      now: NOW + 1000,
    });
    const terminalCart = {
      ...fx.cart,
      id: 'c2' as const,
      quote: {
        quote_id: quote.id,
        quote_no: String(quote.quote_no),
        valid_until: VALID,
        terms: '',
        mode: 'edit' as const,
      },
    };
    await fx.db.carts.put(terminalCart);
    await expect(
      saveQuote(fx.db, {
        cartId: 'c2',
        cart: terminalCart,
        money: fx.money,
        validUntil: VALID,
        terms: '',
        staffId: 'st-1',
        now: NOW + 2000,
      }),
    ).rejects.toMatchObject({ code: 'terminal' });

    const stale = { ...fx.cart, id: 'c3' as const };
    await fx.db.carts.put({ ...stale, lines: [] });
    await expect(
      saveQuote(fx.db, {
        cartId: 'c3',
        cart: stale,
        money: fx.money,
        validUntil: VALID,
        terms: '',
        staffId: 'st-1',
        now: NOW + 3000,
      }),
    ).rejects.toMatchObject({ code: 'changed' });
  });

  it('snapshots a customer, a quick-sale line and a percentage bill discount', async () => {
    const fx = await quoteFixture('quote-lines');
    const customer = await createCustomer(
      fx.db,
      { name: 'Ali Traders', phone: '+923001112223' },
      'st-1',
      NOW,
    );
    let cart = addQuickSale(t2Cart(fx.phone, fx.buds), {
      name: 'Repair labour',
      price: 50000,
      qtyMilli: 1000,
    });
    cart = {
      ...cart,
      customer_id: customer.id,
      bill_discount: { type: 'percent', value: 500 },
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: VALID,
        terms: '',
        mode: 'new',
      },
    };
    await fx.db.carts.put(cart);
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    expect(quote.customer_name).toBe('Ali Traders');
    expect(quote.customer_phone).toBe('+923001112223');
    expect(quote.bill_discount_type).toBe('pct');
    await fx.db.carts.put(emptyCart('c2', NOW));
    const fresh = await startNewQuote(fx.db, 'c2', NOW);
    expect(fresh.quote?.mode).toBe('new');
    const load = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c1',
      mode: 'edit',
      now: NOW + 1000,
    });
    expect(load.lines.some((line) => line.product_id === null)).toBe(true);
    expect(load.customer_id).toBe(customer.id);
    expect(quotesCsv([{}], new Map(), new Map())).toContain('quote_no');
  });

  it('clears a deleted customer and blocks a changed bundle on conversion', async () => {
    const fx = await quoteFixture('quote-convert-guards');
    const customer = await createCustomer(
      fx.db,
      { name: 'Old Customer', phone: '+923004445556' },
      'st-1',
      NOW,
    );
    const bundle = await saveNewProduct(
      fx.db,
      {
        name_en: 'Convert Pack',
        sku: 'Q-CONV',
        unit: 'set',
        price: 700000,
        kind: 'bundle',
        track_stock: false,
        bundle_items: [
          { component_product_id: fx.phone.id, qty_milli: 1000 },
          { component_product_id: fx.buds.id, qty_milli: 1000 },
        ],
      },
      fx.ctx,
      { now: NOW },
    );
    const cart = {
      ...addBundle(
        emptyCart('c1', NOW),
        bundle,
        [
          { product: fx.phone, qty_milli: 1000 },
          { product: fx.buds, qty_milli: 1000 },
        ],
        1,
        'avg',
      ),
      customer_id: customer.id,
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: VALID,
        terms: '',
        mode: 'new' as const,
      },
    };
    await fx.db.carts.put(cart);
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    await fx.db.customers.update(customer.id, { deleted_at: NOW + 500 });
    const converted = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'convert',
      now: NOW + 1000,
    });
    expect(converted.customer_id).toBeNull();
    const recipe = await fx.db.bundle_items
      .where('bundle_id')
      .equals(bundle.id)
      .toArray();
    const first = recipe[0];
    if (!first) throw new Error('bundle recipe missing');
    await fx.db.bundle_items.update(first.id, { deleted_at: NOW + 1500 });
    await expect(
      startQuoteCart(fx.db, {
        quoteId: quote.id,
        cartId: 'c3',
        mode: 'convert',
        now: NOW + 2000,
      }),
    ).rejects.toMatchObject({ code: 'bundle_changed' });
  });

  it('writes quotation override approvals as audit rows', async () => {
    const fx = await quoteFixture('quote-override-audit');
    const cart = {
      ...fx.cart,
      overrides: [
        {
          permission: 'sale.discount' as const,
          approved_by: 'st-1',
          approved_at: NOW,
        },
      ],
    };
    await fx.db.carts.put(cart);
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    const approval = (await fx.db.audit_log.toArray()).find(
      (row) => row.action === 'override' && row.entity_id === quote.id,
    );
    expect(approval).toBeDefined();
    expect(JSON.parse(String(approval?.after_json))).toMatchObject({
      permission: 'sale.discount',
      approved_by: 'st-1',
    });
  });

  it('round-trips a bundle quote snapshot', async () => {
    const fx = await quoteFixture('quote-bundle');
    const bundle = await saveNewProduct(
      fx.db,
      {
        name_en: 'Starter Pack',
        sku: 'Q-BND',
        unit: 'set',
        price: 700000,
        kind: 'bundle',
        track_stock: false,
        bundle_items: [
          { component_product_id: fx.phone.id, qty_milli: 1000 },
          { component_product_id: fx.buds.id, qty_milli: 1000 },
        ],
      },
      fx.ctx,
      { now: NOW },
    );
    let cart = addBundle(
      emptyCart('c1', NOW),
      bundle,
      [
        { product: fx.phone, qty_milli: 1000 },
        { product: fx.buds, qty_milli: 1000 },
      ],
      1,
      'avg',
    );
    cart = {
      ...cart,
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: VALID,
        terms: 'Bundle terms',
        mode: 'new',
      },
    };
    await fx.db.carts.put(cart);
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart,
      money: fx.money,
      validUntil: VALID,
      terms: 'Bundle terms',
      staffId: 'st-1',
      now: NOW,
    });
    const lines = await fx.db.quotation_lines
      .where('quote_id')
      .equals(quote.id)
      .toArray();
    expect(lines.every((line) => line.bundle_id === bundle.id)).toBe(true);
    expect(lines.every((line) => line.bundle_group)).toBe(true);
    const loaded = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'edit',
      now: NOW + 1000,
    });
    expect(loaded.lines.every((line) => line.bundle_id === bundle.id)).toBe(
      true,
    );
    expect(loaded.lines[0]?.bundle_price).toBe(700000);
    const share = quoteShareText(quote, lines, 'Bilal Mobile');
    expect(share).toContain('Starter Pack');
    expect(share).toContain('Galaxy A15');
    expect(share).toContain('Total');
    const hiddenShare = quoteShareText(quote, lines, 'Bilal Mobile', 'intl', {
      showBundleItems: false,
    });
    expect(hiddenShare).toContain('Starter Pack');
    expect(hiddenShare).not.toContain('Galaxy A15');
    expect(hiddenShare).not.toContain('Earbuds');

    // An expired conversion at today's prices follows the current bundle shelf price.
    await fx.db.products.update(bundle.id, { price: 750000, updated_at: NOW });
    const repriced = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c3',
      mode: 'convert',
      pricing: 'today',
      now: NOW + 10 * 86_400_000,
    });
    expect(repriced.lines[0]?.bundle_base_price).toBe(750000);
    expect(repriced.lines[0]?.bundle_price).toBe(750000);
  });

  it("re-prices an expired quote at today's catalogue and audits quoted prices", async () => {
    const fx = await quoteFixture('quote-reprice');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: DAY,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    await fx.db.products.update(fx.phone.id, {
      price: 4500000,
      updated_at: NOW,
    });
    const today = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'convert',
      pricing: 'today',
      now: NOW + 3 * 86_400_000,
    });
    expect(
      today.lines.find((line) => line.product_id === fx.phone.id)?.unit_price,
    ).toBe(4500000);
    const quoted = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c3',
      mode: 'convert',
      pricing: 'quoted',
      approvedBy: 'st-1',
      staffId: 'st-1',
      now: NOW + 4 * 86_400_000,
    });
    expect(
      quoted.lines.find((line) => line.product_id === fx.phone.id)?.unit_price,
    ).toBe(4200000);
    expect(
      quoted.overrides?.some(
        (override) =>
          override.permission === 'catalog.edit' &&
          override.approved_by === 'st-1',
      ),
    ).toBe(true);
    expect(
      (await fx.db.audit_log.toArray()).filter(
        (row) => row.action === 'quote_expired_price_used',
      ),
    ).toHaveLength(1);
  });

  it('duplicates a quote into a fresh unsaved cart with a new number on save', async () => {
    const fx = await quoteFixture('quote-duplicate');
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: 'Original terms',
      staffId: 'st-1',
      now: NOW,
    });
    const copy = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'duplicate',
      now: NOW + 1000,
    });
    expect(copy.quote).toMatchObject({
      quote_id: null,
      quote_no: null,
      mode: 'new',
      terms: 'Original terms',
    });
    expect(copy.lines).toHaveLength(2);
    const saved = await saveQuote(fx.db, {
      cartId: 'c2',
      cart: copy,
      money: fx.money,
      validUntil: VALID,
      terms: copy.quote?.terms ?? '',
      staffId: 'st-1',
      now: NOW + 2000,
    });
    expect(saved.quote.quote_no).toBe('QTN-A-2');
    expect(saved.quote.id).not.toBe(quote.id);
    expect(await fx.db.quotations.count()).toBe(2);
  });

  it('keeps a note and a deleted product snapshot when reloading a quote', async () => {
    const fx = await quoteFixture('quote-deleted');
    let cart = addQuickSale(t2Cart(fx.phone, fx.buds), {
      name: 'Repair labour',
      price: 50000,
      qtyMilli: 1000,
    });
    const quick = cart.lines.find((line) => line.product_id === null);
    if (!quick) throw new Error('missing quick line');
    cart = updateLine(cart, quick.key, { note: 'IMEI 123' });
    cart = {
      ...cart,
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: VALID,
        terms: '',
        mode: 'new',
      },
    };
    await fx.db.carts.put(cart);
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    await fx.db.products.delete(fx.phone.id);
    const loaded = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c2',
      mode: 'edit',
      now: NOW + 1000,
    });
    expect(loaded.lines.find((line) => line.note === 'IMEI 123')).toBeTruthy();
    expect(loaded.lines.some((line) => line.product_id === fx.phone.id)).toBe(
      true,
    );
    const repriced = await startQuoteCart(fx.db, {
      quoteId: quote.id,
      cartId: 'c3',
      mode: 'convert',
      pricing: 'today',
      now: NOW + 10 * 86_400_000,
    });
    expect(
      repriced.lines.find((line) => line.note === 'IMEI 123'),
    ).toBeTruthy();
  });

  it('starts a new quote cart and shares a readable text', async () => {
    const fx = await quoteFixture('quote-new');
    const cart = await startNewQuote(fx.db, 'c3', NOW);
    expect(cart.quote).toMatchObject({
      mode: 'new',
      valid_until: '2026-11-03',
      terms: '',
    });
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: fx.cart,
      money: fx.money,
      validUntil: VALID,
      terms: 'Terms',
      staffId: 'st-1',
      now: NOW,
    });
    const lines = await fx.db.quotation_lines
      .where('quote_id')
      .equals(quote.id)
      .toArray();
    const text = quoteShareText(
      { ...quote, customer_name: 'Ali', note: 'Terms' },
      lines,
      'Bilal Mobile',
    );
    expect(text).toContain('QTN-A-1');
    expect(text).toContain('Bilal Mobile');
    expect(text).toContain('not a tax invoice');
    expect(text).toContain('Customer: Ali');
    expect(text).toContain('Terms: Terms');
    const jobId = await queueQuotePrint(fx.db, quote.id, { now: NOW });
    expect(await fx.db.print_jobs.get(jobId)).toMatchObject({
      quotation_id: quote.id,
      kind: 'quotation',
      status: 'queued',
    });
  });

  it('shares the bill breakdown, hides the shop name and accepts receipt labels', () => {
    const text = quoteShareText(
      {
        id: 'q',
        quote_no: 'QTN-1',
        valid_until: '2026-11-10',
        subtotal: 196000,
        bill_discount: 4000,
        tax: 9800,
        rounding: -100,
        total: 201700,
        note: '',
      } as never,
      [],
      'Shop',
      'intl',
      {
        showShopName: false,
        labels: {
          quotationTitle: 'QUOTE',
          subtotal: 'Sub',
          discount: 'Disc',
          tax: 'Tax',
          rounding: 'Round',
          total: 'Due',
          quotationOnly: 'Only a quote',
        },
      },
    );
    expect(text).not.toContain('Shop');
    expect(text).toContain('QUOTE QTN-1');
    expect(text).toContain('Sub Rs 1,960');
    expect(text).toContain('Disc Rs 40');
    expect(text).toContain('Tax Rs 98');
    expect(text).toContain('Round');
    expect(text).toContain('Due Rs 2,017');
    expect(text).toContain('Only a quote');
    const noShop = quoteShareText(
      {
        id: 'q',
        quote_no: 'QTN-2',
        valid_until: '2026-11-10',
        total: 100,
      } as never,
      [],
      '',
    );
    expect(noShop.startsWith('QUOTATION')).toBe(true);
  });

  it('excludes bundle rounding residuals and counts bundle discounts once per pack in CSV', async () => {
    const fx = await quoteFixture('quote-bundle-csv');
    await fx.db.products.update(fx.buds.id, { avg_cost: 289_000 });
    const buds = (await fx.db.products.get(fx.buds.id))!;
    const bundle = await saveNewProduct(
      fx.db,
      {
        name_en: 'Starter Pack',
        sku: 'Q-BND-CSV',
        unit: 'set',
        price: 5_350_000,
        kind: 'bundle',
        track_stock: false,
        bundle_items: [
          { component_product_id: fx.phone.id, qty_milli: 1000 },
          { component_product_id: buds.id, qty_milli: 3000 },
        ],
      },
      fx.ctx,
      { now: NOW },
    );
    const components = [
      { product: fx.phone, qty_milli: 1000 },
      { product: buds, qty_milli: 3000 },
    ];
    const productMap = new Map([
      [fx.phone.id, fx.phone],
      [buds.id, buds],
      [bundle.id, bundle],
    ]);

    // 1. Two bundles with rounding residual and no manual discount -> CSV discounts = 0
    let cart1 = addBundle(emptyCart('c1', NOW), bundle, components, 2, 'avg');
    cart1 = {
      ...cart1,
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: VALID,
        terms: '',
        mode: 'new',
      },
    };
    await fx.db.carts.put(cart1);
    const saved1 = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: cart1,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    expect(Number(saved1.quote.item_discount_total)).toBeGreaterThan(0);

    // 2. Two bundles with Rs 100/pack manual discount -> CSV discounts = 200
    const group2 = 'grp-manual';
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
    cart2 = {
      ...cart2,
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: VALID,
        terms: '',
        mode: 'new',
      },
    };
    await fx.db.carts.put(cart2);
    const saved2 = await saveQuote(fx.db, {
      cartId: 'c2',
      cart: cart2,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW + 1000,
    });

    // 3. Mixed basket: 2 packs (Rs 100/pack) + simple item Rs 50 discount + Rs 75 bill discount -> 325
    const group3 = 'grp-mixed';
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
    cart3 = addProduct(cart3, fx.phone, 1000, 'avg');
    const simpleKey = cart3.lines.find((line) => !line.bundle_group)!.key;
    cart3 = updateLine(cart3, simpleKey, {
      discount_type: 'amount',
      discount_value: 5_000,
    });
    cart3 = {
      ...cart3,
      bill_discount: { type: 'amount', value: 7_500 },
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: VALID,
        terms: '',
        mode: 'new',
      },
    };
    await fx.db.carts.put(cart3);
    const saved3 = await saveQuote(fx.db, {
      cartId: 'c3',
      cart: cart3,
      money: fx.money,
      validUntil: VALID,
      terms: '',
      staffId: 'st-1',
      now: NOW + 2000,
    });

    // 4. Soft-deleted prior bundle line on saved1 must be ignored by loadQuoteLineDiscounts
    await fx.db.quotation_lines.add({
      id: 'ql-deleted-prior',
      quote_id: saved1.quote.id,
      line_no: 99,
      product_id: fx.phone.id,
      variant_id: null,
      name_snapshot: 'Old bundle line',
      sku_snapshot: '',
      qty_milli: 1000,
      unit_price: 50000,
      gross: 50000,
      discount_type: 'rs',
      discount_value: 5000,
      discount: 5000,
      net: 45000,
      unit_cost_snapshot: 0,
      below_cost: 0,
      serial: '',
      bundle_id: bundle.id,
      bundle_name: 'Starter Pack',
      bundle_qty: 1,
      bundle_price: 50000,
      bundle_discount: 10000,
      bundle_group: 'deleted-group',
      created_at: NOW,
      deleted_at: NOW,
      updated_at: NOW,
      rev: 1,
    });

    const lineDiscounts = await loadQuoteLineDiscounts(fx.db, [
      saved1.quote.id,
      saved2.quote.id,
      saved3.quote.id,
    ]);
    const csv = quotesCsv(
      [saved1.quote, saved2.quote, saved3.quote],
      new Map([['st-1', 'Adnan']]),
      new Map(),
      DAY,
      lineDiscounts,
    );
    const lines = csv.split('\r\n');
    const col = (row: string, name: string) => {
      const headers = lines[0]!.split(',');
      return row.split(',')[headers.indexOf(name)];
    };
    expect(col(lines[1]!, 'discounts')).toBe('0');
    expect(col(lines[2]!, 'discounts')).toBe('200');
    expect(col(lines[3]!, 'discounts')).toBe('325');
  });
});
