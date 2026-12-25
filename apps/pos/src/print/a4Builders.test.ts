import { afterEach, describe, expect, it } from 'vitest';
import { addBundle, emptyCart, shopMoney } from '../data/cart.ts';
import { ledgerContext, saveNewProduct } from '../data/catalog.ts';
import { createCustomer } from '../data/customers.ts';
import { closeDay } from '../data/dayClose.ts';
import { saveDelivery } from '../data/purchases.ts';
import { saveQuote } from '../data/quotes.ts';
import { refundSale } from '../data/refunds.ts';
import { completeSale } from '../data/sale.ts';
import { createSupplier } from '../data/suppliers.ts';
import { dropTestDbs } from '../data/testDb.ts';
import { addShop, NOW, sale, shopWithStock, t2Cart } from '../data/testShop.ts';
import { voidSale } from '../data/voids.ts';
import { a4HeaderSpec, a4IdentityLayout } from './a4Document.ts';
import {
  dayCloseA4Document,
  deliveryA4Document,
  quotationA4Document,
  refundA4Document,
  saleA4Document,
  supplierReturnA4Document,
  testA4Document,
  voidA4Document,
} from './a4Documents.ts';

afterEach(dropTestDbs);

async function sold(prefix: string) {
  const fx = await shopWithStock(prefix);
  await addShop(fx.db);
  const input = sale(t2Cart(fx.phone, fx.buds), [
    { method: 'cash', amount: 5000000 },
  ]);
  await completeSale(fx.db, input, fx.ctx, NOW);
  return { ...fx, saleId: input.saleId };
}

describe('Option B A4 builders', () => {
  it('builds a quotation from the held quote', async () => {
    const fx = await shopWithStock('a4-quote');
    await addShop(fx.db);
    const cart = {
      ...t2Cart(fx.phone, fx.buds),
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: '2026-11-03',
        terms: '50% advance',
        mode: 'new' as const,
      },
    };
    await fx.db.carts.put(cart);
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart,
      money: shopMoney(await fx.db.shop.get('shop')),
      validUntil: '2026-11-03',
      terms: '50% advance',
      staffId: 'st-1',
      now: NOW,
    });
    const doc = await quotationA4Document(fx.db, quote.id);
    expect(doc).toMatchObject({
      title: 'QUOTATION',
      number: quote.quote_no,
      terms: '50% advance',
    });
    expect(doc?.details.map((row) => row.label)).toContain('Cashier');
  });

  it('honours inclusive tax, receipt footer, visibility toggles and late bills', async () => {
    const fx = await shopWithStock('a4-fidelity');
    await addShop(fx.db, {
      tax_rate_bp: 1700,
      tax_mode: 'inclusive',
      tax_label: 'GST',
      receipt_footer: 'Custom shop terms',
      show_cashier_on_receipt: 0,
      show_payment_details: 0,
      show_shop_name_on_receipt: 0,
      show_logo_on_receipt: 0,
    });
    const input = sale(
      t2Cart(fx.phone, fx.buds),
      [{ method: 'cash', amount: 5000000 }],
      { money: shopMoney(await fx.db.shop.get('shop')) },
    );
    await completeSale(fx.db, input, fx.ctx, NOW);
    await fx.db.sales.update(input.saleId, { business_date: '2026-10-26' });
    const doc = await saleA4Document(fx.db, input.saleId);
    expect(doc?.terms).toBe('Custom shop terms');
    expect(doc?.shop.showShopName).toBe(false);
    expect(doc?.shop.showLogo).toBe(false);
    const details = doc?.details.map((row) => row.label) ?? [];
    expect(details).not.toContain('Cashier');
    expect(details).not.toContain('Payment');
    expect(doc?.box).toBeUndefined();
    expect(doc?.totals.map((row) => row.label)).toContain('Includes GST 17%:');
    expect(doc?.note).toBe('RECORDED LATE');
    expect(doc?.date).toBe('26-10-2026');

    // The Settings test page must reflect the same shop toggles.
    const testDoc = await testA4Document(fx.db);
    const testDetails = testDoc.details.map((row) => row.label);
    expect(testDetails).not.toContain('Cashier');
    expect(testDetails).not.toContain('Payment');
    expect(testDoc.box).toBeUndefined();
  });

  it('labels the credit part Credit (not Udhaar) in the English A4 payment box', async () => {
    const fx = await shopWithStock('a4-udhaar');
    await addShop(fx.db);
    const ali = await createCustomer(
      fx.db,
      { name: 'Ali', phone: '+923001234567' },
      'st-1',
      NOW,
    );
    const cart = { ...t2Cart(fx.phone, fx.buds), customer_id: ali.id };
    const input = sale(cart, [
      { method: 'cash', amount: 100000 },
      { method: 'udhaar', amount: 4200000 },
    ]);
    await completeSale(fx.db, input, fx.ctx, NOW);
    const doc = await saleA4Document(fx.db, input.saleId);
    expect(doc?.box?.rows.map((row) => row.label)).toContain(
      'Credit (On Ledger)',
    );
    expect(JSON.stringify(doc)).not.toContain('Udhaar (on khata)');
    expect(JSON.stringify(doc)).not.toContain('Khata balance');
  });

  it('builds a refund receipt with its original bill link', async () => {
    const fx = await sold('a4-refund');
    const line = (
      await fx.db.sale_lines.where('sale_id').equals(fx.saleId).toArray()
    ).find((row) => row.name_snapshot === 'Earbuds');
    await refundSale(
      fx.db,
      {
        refundId: 'refund-a4',
        saleId: fx.saleId,
        lines: [{ saleLineId: line?.id ?? '', qtyMilli: 1000, restock: true }],
        method: 'cash',
        reason: 'Faulty',
      },
      fx.ctx,
      NOW,
    );
    const doc = await refundA4Document(fx.db, 'refund-a4');
    expect(doc).toMatchObject({
      title: 'REFUND RECEIPT',
      number: 'A-A-1',
    });
    expect(doc?.lines[0]?.name).toBe('Earbuds');
  });

  it('builds a cancellation notice from the void row', async () => {
    const fx = await sold('a4-void');
    await voidSale(
      fx.db,
      { voidId: 'void-a4', saleId: fx.saleId, reason: 'Customer changed mind' },
      fx.ctx,
      NOW,
    );
    const doc = await voidA4Document(fx.db, fx.saleId);
    expect(doc?.title).toBe('BILL CANCELLED');
    expect(doc?.notice).toContain('Customer changed mind');
  });

  it('builds a supplier return slip', async () => {
    const fx = await shopWithStock('a4-return');
    await addShop(fx.db);
    await fx.db.suppliers.put({
      id: 'sup-a4',
      name: 'Ali Traders',
      phone: '',
      address: '',
      note: '',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    } as never);
    await fx.db.supplier_returns.put({
      id: 'return-a4',
      supplier_id: 'sup-a4',
      purchase_id: null,
      reason: 'Damaged',
      total: 200000,
      refund_received: 200000,
      refund_method: 'cash',
      line_count: 1,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-10-27',
      created_at: NOW,
    } as never);
    await fx.db.supplier_return_lines.put({
      id: 'return-line-a4',
      return_id: 'return-a4',
      line_no: 1,
      product_id: String(fx.buds.id),
      purchase_line_id: null,
      qty_milli: 1000,
      unit_credit: 200000,
      line_total: 200000,
      cost_snapshot: 200000,
      created_at: NOW,
    } as never);
    const doc = await supplierReturnA4Document(fx.db, 'return-a4');
    expect(doc).toMatchObject({
      title: 'RETURN TO SUPPLIER',
      total: 'Rs 2,000',
    });
    expect(doc?.lines[0]?.name).toBe('Earbuds');
  });

  it('builds a delivery slip in the Option B layout', async () => {
    const fx = await shopWithStock('a4-delivery');
    await addShop(fx.db);
    const supplier = await createSupplier(
      fx.db,
      { name: 'Ali Traders', phone: '0300 1234567' },
      fx.ctx,
      'st-1',
      NOW,
    );
    await saveDelivery(
      fx.db,
      {
        purchaseId: 'delivery-a4',
        supplierId: supplier.id,
        invoiceNo: 'SUP-9',
        date: '2026-10-27',
        lines: [
          {
            productId: String(fx.buds.id),
            qtyMilli: 2000,
            unitCost: 200000,
          },
        ],
        otherCharges: 50000,
        paidNow: 100000,
        paidMethod: 'cash',
      },
      fx.ctx,
      { today: '2026-10-27', now: NOW },
    );
    const doc = await deliveryA4Document(fx.db, 'delivery-a4');
    expect(doc).toMatchObject({
      title: 'DELIVERY SLIP',
      number: 'SUP-9',
      date: '27-10-2026',
      totalLabel: 'TOTAL',
      total: 'Rs 4,500',
    });
    expect(doc?.party).toMatchObject({
      heading: 'Supplier',
      name: 'Ali Traders',
    });
    expect(doc?.lines[0]).toMatchObject({
      name: 'Earbuds',
      qty: '2',
      rate: 'Rs 2,000',
      amount: 'Rs 4,000',
    });
    expect(doc?.totals.map((row) => row.label)).toEqual([
      'Subtotal',
      'Other Charges',
    ]);
    expect(doc?.box?.rows.map((row) => row.value)).toEqual([
      'Rs 1,000',
      'Rs 3,500',
    ]);

    // Linked Returns appear under a bold heading and keep their refund amount.
    await fx.db.supplier_returns.put({
      id: 'delivery-return-a4',
      supplier_id: supplier.id,
      purchase_id: 'delivery-a4',
      reason: 'Damaged',
      total: 100000,
      refund_received: 100000,
      refund_method: 'cash',
      line_count: 1,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-10-28',
      created_at: NOW,
    } as never);
    const withReturn = await deliveryA4Document(fx.db, 'delivery-a4');
    expect(withReturn?.lines.at(-2)?.name).toBe('Returns');
    expect(withReturn?.lines.at(-1)).toMatchObject({
      name: '28-10-2026 · Damaged',
      muted: true,
      amount: 'Rs 1,000',
    });

    // Blank return reasons do not leave a trailing middot.
    await fx.db.supplier_returns.put({
      id: 'delivery-return-a4-blank',
      supplier_id: supplier.id,
      purchase_id: 'delivery-a4',
      reason: '   ',
      total: 50000,
      refund_received: 0,
      refund_method: 'cash',
      line_count: 1,
      note: '',
      branch_id: 'br-1',
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: '2026-10-29',
      created_at: NOW + 1,
    } as never);
    const withBlankReason = await deliveryA4Document(fx.db, 'delivery-a4');
    expect(withBlankReason?.lines.at(-1)?.name).toBe('29-10-2026');
  });

  it('prints bundle components without component prices', async () => {
    const fx = await shopWithStock('a4-bundle');
    await addShop(fx.db);
    const ctx = await ledgerContext(fx.db, 'st-1');
    const bundle = await saveNewProduct(
      fx.db,
      {
        name_en: 'Starter Pack',
        sku: 'A4-BND',
        unit: 'set',
        price: 4_000_000,
        kind: 'bundle',
        track_stock: false,
        bundle_items: [
          { component_product_id: fx.phone.id, qty_milli: 1000 },
          { component_product_id: fx.buds.id, qty_milli: 1000 },
        ],
      },
      ctx,
      { now: NOW },
    );
    const cart = addBundle(
      emptyCart('c1'),
      bundle,
      [
        { product: fx.phone, qty_milli: 1000 },
        { product: fx.buds, qty_milli: 1000 },
      ],
      1,
      'avg',
    );
    const input = sale(cart, [{ method: 'cash', amount: 4_000_000 }], {
      saleId: 'sale-a4-bundle',
    });
    await completeSale(fx.db, input, fx.ctx, NOW);
    const doc = await saleA4Document(fx.db, input.saleId);
    expect(doc?.lines[0]).toMatchObject({
      name: 'Starter Pack',
      qty: '1',
      bold: true,
    });
    expect(doc?.lines[0]?.components?.map((line) => line.name)).toEqual(
      expect.arrayContaining(['Galaxy A15', 'Earbuds']),
    );
    expect(doc?.lines[0]?.components?.some((line) => line.qty === '1')).toBe(
      true,
    );
    await fx.db.shop.update('shop', { show_bundle_items: 0 });
    const hidden = await saleA4Document(fx.db, input.saleId);
    expect(hidden?.shop.showBundleItems).toBe(false);
    expect(hidden?.lines[0]?.name).toBe('Starter Pack');
    expect(hidden?.lines[0]?.amount).toBe('Rs 40,000');
    expect(hidden?.lines[0]?.components).toBeUndefined();
  });

  it('hides bundle components on A4 Quotations and refunds when the shop turns them off', async () => {
    const fx = await shopWithStock('a4-bundle-hidden');
    await addShop(fx.db, { show_bundle_items: 0 });
    const ctx = await ledgerContext(fx.db, 'st-1');
    const bundle = await saveNewProduct(
      fx.db,
      {
        name_en: 'Starter Pack',
        sku: 'A4-HIDDEN-BND',
        unit: 'set',
        price: 4_000_000,
        kind: 'bundle',
        track_stock: false,
        bundle_items: [
          { component_product_id: fx.phone.id, qty_milli: 1000 },
          { component_product_id: fx.buds.id, qty_milli: 1000 },
        ],
      },
      ctx,
      { now: NOW },
    );
    const baseCart = addBundle(
      emptyCart('c1'),
      bundle,
      [
        { product: fx.phone, qty_milli: 1000 },
        { product: fx.buds, qty_milli: 1000 },
      ],
      1,
      'avg',
    );
    const quoteCart = {
      ...baseCart,
      quote: {
        quote_id: null,
        quote_no: null,
        valid_until: '2026-11-03',
        terms: '',
        mode: 'new' as const,
      },
    };
    await fx.db.carts.put(quoteCart);
    const { quote } = await saveQuote(fx.db, {
      cartId: 'c1',
      cart: quoteCart,
      money: shopMoney(await fx.db.shop.get('shop')),
      validUntil: '2026-11-03',
      terms: '',
      staffId: 'st-1',
      now: NOW,
    });
    const quoteDoc = await quotationA4Document(fx.db, quote.id);
    expect(quoteDoc?.lines[0]?.name).toBe('Starter Pack');
    expect(quoteDoc?.lines[0]?.components).toBeUndefined();

    const saleId = 'sale-a4-bundle-hidden';
    await completeSale(
      fx.db,
      sale(baseCart, [{ method: 'cash', amount: 4_000_000 }], { saleId }),
      fx.ctx,
      NOW,
    );
    const lines = await fx.db.sale_lines
      .where('sale_id')
      .equals(saleId)
      .toArray();
    await refundSale(
      fx.db,
      {
        refundId: 'refund-a4-bundle-hidden',
        saleId,
        lines: lines.map((line) => ({
          saleLineId: line.id,
          qtyMilli: Number(line.qty_milli),
          restock: true,
        })),
        reason: 'Faulty',
        method: 'cash',
      },
      fx.ctx,
      NOW + 1000,
    );
    const refundDoc = await refundA4Document(fx.db, 'refund-a4-bundle-hidden');
    expect(refundDoc?.lines[0]?.name).toBe('Starter Pack');
    expect(refundDoc?.lines[0]?.components).toBeUndefined();
    expect(refundDoc?.total).toBe('Rs 40,000');
  });

  it('prints counted denominations in the Z-report', async () => {
    const fx = await shopWithStock('a4-z-denom');
    await addShop(fx.db);
    const row = await closeDay(
      fx.db,
      {
        dayCloseId: 'close-a4-denom',
        countedCash: 500_000,
        denominations: { '5000': 2 },
        note: 'Counted',
      },
      fx.ctx,
      { now: NOW },
    );
    const doc = await dayCloseA4Document(fx.db, String(row.id));
    expect(doc?.lines.some((line) => line.name.includes(' × 2'))).toBe(true);
  });

  it('builds a Z-report with its stored totals', async () => {
    const fx = await shopWithStock('a4-z');
    await addShop(fx.db);
    const row = await closeDay(
      fx.db,
      { dayCloseId: 'close-a4', countedCash: 0 },
      fx.ctx,
      { now: NOW },
    );
    const doc = await dayCloseA4Document(fx.db, String(row.id));
    expect(doc).not.toBeNull();
    expect(doc?.title).toBe('DAY CLOSE');
    expect(doc?.totals.length).toBeGreaterThan(0);
  });
});

describe('A4 logo-only header', () => {
  it('stacks the address and phone below a larger logo when the shop name is hidden', () => {
    const spec = a4HeaderSpec({
      shop: {
        name: 'Bilal Mobile',
        address: 'Main Bazaar',
        phone: '03001234567',
        receiptHeader: '',
        receiptFooter: '',
        showPaymentDetails: true,
        showCashierOnReceipt: true,
        taxLabel: 'Sales Tax',
        numberGrouping: 'intl',
        ntn: '',
        strn: '',
        printWarranty: false,
        showYouSaved: false,
        timeZone: 'Asia/Karachi',
        showShopName: false,
        showLogo: true,
      },
      logo: {
        width: 480,
        height: 140,
        format: 'gray',
        data: new Uint8Array(480 * 140),
      },
    });
    expect(spec.logoOnly).toBe(true);
    expect(spec.logoWidth).toBe(320);
    expect(spec.logoHeight).toBe(93);
    expect(spec.addressY).toBeGreaterThan(spec.logoY + spec.logoHeight);
    expect(spec.shift).toBe(25);
  });

  it('keeps the existing side-by-side header when the name is shown', () => {
    const spec = a4HeaderSpec({
      shop: {
        name: 'Bilal Mobile',
        address: 'Main Bazaar',
        phone: '03001234567',
        receiptHeader: '',
        receiptFooter: '',
        showPaymentDetails: true,
        showCashierOnReceipt: true,
        taxLabel: 'Sales Tax',
        numberGrouping: 'intl',
        ntn: '',
        strn: '',
        printWarranty: false,
        showYouSaved: false,
        timeZone: 'Asia/Karachi',
        showShopName: true,
        showLogo: true,
      },
      logo: null,
    });
    expect(spec.logoOnly).toBe(false);
    expect(spec.shift).toBe(0);
  });
});

describe('A4 header option matrix', () => {
  const shop = (showLogo: boolean, showShopName: boolean) => ({
    name: 'Bilal Mobile',
    address: 'Main Bazaar',
    phone: '03001234567',
    receiptHeader: '',
    receiptFooter: '',
    showPaymentDetails: true,
    showCashierOnReceipt: true,
    taxLabel: 'Sales Tax',
    numberGrouping: 'intl' as const,
    ntn: '',
    strn: '',
    printWarranty: false,
    showYouSaved: false,
    timeZone: 'Asia/Karachi',
    showLogo,
    showShopName,
  });
  const logo = {
    width: 480,
    height: 140,
    format: 'gray' as const,
    data: new Uint8Array(480 * 140),
  };

  it('keeps a logo column only when the logo is actually shown', () => {
    expect(
      a4IdentityLayout({ shop: shop(true, true), logo, lang: 'en' }).shopX,
    ).toBe(196);
    expect(
      a4IdentityLayout({ shop: shop(false, true), logo: null, lang: 'en' })
        .shopX,
    ).toBe(80);
    expect(
      a4IdentityLayout({ shop: shop(false, false), logo: null, lang: 'en' })
        .shopX,
    ).toBe(80);
    expect(
      a4IdentityLayout({ shop: shop(true, false), logo, lang: 'en' }).shopX,
    ).toBe(80);
  });

  it('moves the contact block up when neither identity line is shown', () => {
    const none = a4IdentityLayout({
      shop: shop(false, false),
      logo: null,
      lang: 'en',
    });
    expect(none.addressY).toBe(94);
    expect(none.contactY).toBe(118);
  });

  it('reserves the fallback mark column when no logo is uploaded', () => {
    const fallback = a4IdentityLayout({
      shop: shop(true, true),
      logo: null,
      lang: 'en',
    });
    expect(fallback.hasMark).toBe(true);
    expect(fallback.hasLogo).toBe(false);
    expect(fallback.shopX).toBe(196);
    expect(fallback.addressY).toBe(122);
    expect(fallback.contactY).toBe(146);
  });

  it('keeps the contact block beside a fallback mark when the name is hidden', () => {
    const fallback = a4IdentityLayout({
      shop: shop(true, false),
      logo: null,
      lang: 'en',
    });
    expect(fallback.shopX).toBe(196);
    expect(fallback.addressY).toBe(122);
    expect(fallback.contactY).toBe(146);
  });

  it('mirrors the identity column in Urdu', () => {
    const rtl = a4IdentityLayout({
      shop: shop(true, true),
      logo,
      lang: 'ur',
    });
    expect(rtl.shopX).toBe(1240 - 80 - 116);
    expect(rtl.shopMax).toBe(504);
  });

  it('reserves the right-hand title column whenever contact lines sit beside it', () => {
    const shortLogoOnly = a4IdentityLayout({
      shop: shop(true, false),
      logo: { ...logo, width: 576, height: 100 },
      lang: 'en',
    });
    expect(shortLogoOnly.addressY).toBe(124);
    expect(shortLogoOnly.shopMax).toBe(620);

    const tallLogoOnly = a4IdentityLayout({
      shop: shop(true, false),
      logo: { ...logo, width: 120, height: 120 },
      lang: 'ur',
    });
    expect(tallLogoOnly.addressY).toBe(188);
    expect(tallLogoOnly.shopMax).toBe(1080);

    const neither = a4IdentityLayout({
      shop: shop(false, false),
      logo: null,
      lang: 'en',
    });
    expect(neither.shopMax).toBe(620);
  });

  it('hides the fallback mark when printer.print_logo is disabled', async () => {
    const fx = await shopWithStock('a4-no-logo-pref');
    await addShop(fx.db, { show_logo_on_receipt: 1 });
    await fx.db.kv.put({
      key: 'printer',
      value: { kind: 'a4', print_logo: false },
    });
    const input = sale(t2Cart(fx.phone, fx.buds), [
      { method: 'cash', amount: 5000000 },
    ]);
    await completeSale(fx.db, input, fx.ctx, NOW);
    const doc = await saleA4Document(fx.db, input.saleId);
    expect(doc?.shop.showLogo).toBe(false);
    expect(doc?.logo).toBeNull();
    const layout = a4IdentityLayout(doc as NonNullable<typeof doc>);
    expect(layout.hasMark).toBe(false);
    expect(layout.shopX).toBe(80);
  });

  it('builds Urdu A4 documents with localized titles and labels', async () => {
    const fx = await shopWithStock('a4-ur-builders');
    await addShop(fx.db, { receipt_language: 'ur' });
    const input = sale(t2Cart(fx.phone, fx.buds), [
      { method: 'cash', amount: 5000000 },
    ]);
    await completeSale(fx.db, input, fx.ctx, NOW);
    const saleDoc = await saleA4Document(fx.db, input.saleId);
    expect(saleDoc?.lang).toBe('ur');
    expect(saleDoc?.title).toBe('انوائس');
    expect(saleDoc?.totalLabel).toBe('کل');

    const close = await closeDay(
      fx.db,
      { dayCloseId: 'close-ur', countedCash: 0, note: 'Counted' },
      fx.ctx,
      { now: NOW },
    );
    const closeDoc = await dayCloseA4Document(fx.db, String(close.id));
    expect(closeDoc?.lang).toBe('ur');
    expect(closeDoc?.title).toBe('ڈے کلوز');

    const supplier = await createSupplier(
      fx.db,
      { name: 'Ali Traders' },
      fx.ctx,
      'st-1',
      NOW,
    );
    await saveDelivery(
      fx.db,
      {
        purchaseId: 'delivery-ur',
        supplierId: supplier.id,
        invoiceNo: 'SUP-UR',
        date: '2026-10-27',
        lines: [
          {
            productId: String(fx.buds.id),
            qtyMilli: 1000,
            unitCost: 200000,
          },
        ],
        otherCharges: 0,
        paidNow: 0,
        paidMethod: null,
      },
      fx.ctx,
      { today: '2026-10-27', now: NOW },
    );
    const deliveryDoc = await deliveryA4Document(fx.db, 'delivery-ur');
    expect(deliveryDoc?.lang).toBe('ur');
    expect(deliveryDoc?.title).toBe('ڈیلیوری سلپ');
  });
});
