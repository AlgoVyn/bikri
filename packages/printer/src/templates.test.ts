import { describe, expect, it } from 'vitest';
import {
  calendarDaysBetween,
  formatIsoDate,
  formatItemCount,
  formatReceiptDate,
  formatReceiptMoney,
  formatReceiptPhone,
  formatTaxRate,
} from './format.ts';
import { fromHexLines, toHexLines } from './golden.ts';
import {
  buildRefundReceipt,
  buildSaleReceipt,
  buildTestPrint,
  buildVoidNotice,
  POWERED_BY,
  type RefundReceipt,
  receiptTextLines,
  renderReceiptText,
  resolvePaper,
  type SaleReceiptInput,
} from './index.ts';
import { saleBasicInput } from './templates/saleBasicFixture.ts';

function text80(blocks: ReturnType<typeof buildSaleReceipt>): string {
  return renderReceiptText(blocks, resolvePaper({ paperMm: 80 }));
}

function variant(change: (input: SaleReceiptInput) => void): SaleReceiptInput {
  const input = saleBasicInput();
  change(input);
  return input;
}

describe('shop header', () => {
  it('omits the shop name when the logo already contains it', () => {
    const input = variant((i) => {
      i.shop.showShopName = false;
    });
    const text = text80(buildSaleReceipt(input));
    expect(text).not.toContain('Algovyn Mobiles');
    expect(text).toContain('Hall Road');
  });

  it('keeps the shop name and marks it bold for the HTML preview', () => {
    const lines = receiptTextLines(
      buildSaleReceipt(saleBasicInput()),
      resolvePaper({ paperMm: 80 }),
    );
    const name = lines.find((line) => line.text === 'Algovyn Mobiles');
    expect(name).toMatchObject({ align: 'center', bold: true });
    const title = lines.find((line) => line.text === 'SALE RECEIPT');
    expect(title).toMatchObject({ align: 'center', bold: true });
  });

  it('omits the logo when the shop hides it from receipts', () => {
    const input = variant((i) => {
      i.shop.showLogo = false;
    });
    const blocks = buildSaleReceipt(input, { printLogo: true });
    expect(blocks.some((b) => b.t === 'logo')).toBe(false);
  });

  it('prints a sale remark near the bottom of the receipt', () => {
    const input = variant((i) => {
      i.sale.note = 'Deliver after 6 pm';
    });
    const text = text80(buildSaleReceipt(input));
    expect(text).toContain('Remark: Deliver after 6 pm');
    expect(text.indexOf('Remark:')).toBeLessThan(text.indexOf(POWERED_BY));
  });
});

describe('receipt item details', () => {
  it('prints price before qty and a plain amount on 80 mm, omitting the qty x price line', () => {
    const t = text80(buildSaleReceipt(saleBasicInput()));
    expect(t).toMatch(/^ITEM +PRICE +QTY +AMOUNT$/m);
    expect(t).toMatch(/^Samsung A15 4\/128 Blue +42,000 +1 +40,000$/m);
    expect(t).toMatch(/^Earbuds +3,500 +1 +3,500$/m);
    expect(t).not.toMatch(/^ {4}1 x /m);
    // Overall totals keep their Rs prefix.
    expect(t).toMatch(/^TOTAL +Rs 43,000$/m);
    // 58 mm keeps the stacked qty x unit price line and Rs amounts.
    const narrow = renderReceiptText(
      buildSaleReceipt(saleBasicInput(), { paperMm: 58 }),
      resolvePaper({ paperMm: 58 }),
    );
    expect(narrow).toMatch(/^ {4}1 x 42,000 -2,000 +Rs 40,000$/m);
    expect(narrow).toMatch(/^ {4}1 x 3,500 +Rs 3,500$/m);
  });

  it('fits the price column on 42-column 80 mm printers', () => {
    const paper = resolvePaper({ paperMm: 80, charsPerLine: 42, dots: 512 });
    const t = renderReceiptText(
      buildSaleReceipt(saleBasicInput(), {
        paperMm: 80,
        charsPerLine: 42,
        dots: 512,
      }),
      paper,
    );
    expect(t).toMatch(/^ITEM +PRICE +QTY +AMOUNT$/m);
    expect(t).toMatch(/^Samsung A15 4\/128 +42,000 +1 +40,000$/m);
    expect(t).toMatch(/^Blue +$/m);
    expect(t).not.toMatch(/^ {4}1 x /m);
    expect(t).toMatch(/^TOTAL +Rs 43,000$/m);
    for (const line of t.trimEnd().split('\n')) {
      expect(line.length).toBeLessThanOrEqual(42);
    }
  });

  it('prints bold table headers on 80 mm and 58 mm', () => {
    const wide = receiptTextLines(
      buildSaleReceipt(saleBasicInput()),
      resolvePaper({ paperMm: 80 }),
    );
    expect(wide.find((line) => line.text.startsWith('ITEM '))).toMatchObject({
      bold: true,
    });
    const narrow = receiptTextLines(
      buildSaleReceipt(saleBasicInput(), { paperMm: 58 }),
      resolvePaper({ paperMm: 58 }),
    );
    expect(narrow.find((line) => line.text.startsWith('ITEM '))).toMatchObject({
      bold: true,
    });
  });
});

describe('bundle receipts (06 §4, v1.1)', () => {
  it('prints one bundle header and component names without component prices', () => {
    const input = variant((i) => {
      i.lines = [
        {
          name: 'Galaxy A15',
          qtyMilli: 2000,
          unitPrice: 2_000_000,
          discount: 0,
          net: 4_000_000,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 2,
          bundlePrice: 4_000_000,
        },
        {
          name: 'Charger',
          qtyMilli: 2000,
          unitPrice: 500_000,
          discount: 0,
          net: 1_000_000,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 2,
          bundlePrice: 4_000_000,
        },
      ];
      i.sale.subtotal = 5_000_000;
      i.sale.total = 5_000_000;
      i.sale.itemsQtyMilli = 4000;
      i.payments = [{ method: 'cash', amount: 5_000_000 }];
    });
    const t = text80(buildSaleReceipt(input));
    expect(t).not.toContain('Bundle:');
    expect(t).toContain('Starter Pack');
    expect(t).toContain('Galaxy A15');
    expect(t).toContain('Charger');
    expect(t).toMatch(/^Starter Pack +40,000 +2 +80,000$/m);
    expect(t).not.toMatch(/^ {4}2 x 40,000 *$/m);
    const lines = receiptTextLines(buildSaleReceipt(input), {
      charsPerLine: 48,
      itemLayout: 'columns',
    });
    expect(lines.find((line) => line.text.startsWith('ITEM '))).toMatchObject({
      bold: true,
    });
    expect(
      lines.find((line) => line.text.startsWith('Starter Pack')),
    ).toMatchObject({ bold: true });
    // Components span the item + price columns and put only the quantity
    // under the QTY column.
    expect(t).toMatch(/^ {2}Galaxy A15 +2 +$/m);
    expect(t).toMatch(/^ {2}Charger +2 +$/m);
  });

  it('keeps long bundle component names on one row with qty under QTY at 80 mm and 42 columns', () => {
    for (const [charsPerLine, dots] of [
      [48, 576],
      [42, 512],
    ] as const) {
      const input = variant((i) => {
        i.lines = [
          {
            name: 'Samsung Galaxy A15 128 GB',
            qtyMilli: 2000,
            unitPrice: 2_000_000,
            discount: 0,
            net: 4_000_000,
            warrantyUntil: null,
            bundleGroup: 'g1',
            bundleName: 'Starter Pack',
            bundleQty: 2,
            bundlePrice: 5_350_000,
          },
        ];
        i.sale.subtotal = 5_350_000;
        i.sale.total = 5_350_000;
        i.sale.itemsQtyMilli = 2000;
      });
      const paper = resolvePaper({
        paperMm: 80,
        charsPerLine,
        dots,
      });
      const t = renderReceiptText(
        buildSaleReceipt(input, { paperMm: 80, charsPerLine, dots }),
        paper,
      );
      expect(t).toMatch(/^Starter Pack +53,500 +2 +107,000$/m);
      expect(t).toMatch(/^ {2}Samsung Galaxy A15 128 GB +2 +$/m);
      expect(t).not.toContain('Galaxy A15 128\n');
      for (const line of t.trimEnd().split('\n')) {
        expect(line.length).toBeLessThanOrEqual(charsPerLine);
      }
    }
  });

  it('prints a labelled component quantity on a 58 mm stacked receipt', () => {
    const input = variant((i) => {
      i.lines = [
        {
          name: 'Galaxy A15',
          qtyMilli: 2000,
          unitPrice: 2_000_000,
          discount: 0,
          net: 4_000_000,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 2,
          bundlePrice: 4_000_000,
        },
        {
          name: 'Charger',
          qtyMilli: 2000,
          unitPrice: 500_000,
          discount: 0,
          net: 1_000_000,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 2,
          bundlePrice: 4_000_000,
        },
      ];
    });
    const t = renderReceiptText(buildSaleReceipt(input, { paperMm: 58 }), {
      charsPerLine: 32,
      itemLayout: 'stacked',
    });
    // 06 §4.2: the component line reads `  <name> x <total qty>`, and no bare
    // unlabeled quantity line follows it.
    expect(t).toMatch(/^ {2}Galaxy A15 x 2\s*$/m);
    expect(t).toMatch(/^ {2}Charger x 2\s*$/m);
    expect(t).not.toMatch(/^ +2\s*$/m);
  });

  it('hides bundle components on both widths when the shop turns them off', () => {
    const input = variant((i) => {
      i.shop.showBundleItems = false;
      i.lines = [
        {
          name: 'Galaxy A15',
          qtyMilli: 2000,
          unitPrice: 2_000_000,
          discount: 0,
          net: 4_000_000,
          warrantyUntil: '2027-10-27',
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 2,
          bundlePrice: 4_000_000,
        },
        {
          name: 'Charger',
          qtyMilli: 2000,
          unitPrice: 500_000,
          discount: 0,
          net: 1_000_000,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 2,
          bundlePrice: 4_000_000,
        },
      ];
      i.sale.subtotal = 5_000_000;
      i.sale.total = 5_000_000;
      i.sale.itemsQtyMilli = 4000;
      i.payments = [{ method: 'cash', amount: 5_000_000 }];
    });
    const wide = text80(buildSaleReceipt(input));
    expect(wide).toMatch(/^Starter Pack +40,000 +2 +80,000$/m);
    expect(wide).not.toMatch(/^ {4}2 x 40,000 *$/m);
    const hiddenLines = receiptTextLines(buildSaleReceipt(input), {
      charsPerLine: 48,
      itemLayout: 'columns',
    });
    expect(
      hiddenLines.find((line) => line.text.startsWith('Starter Pack')),
    ).toMatchObject({ bold: false });
    expect(wide).not.toContain('Galaxy A15');
    expect(wide).not.toContain('Charger');
    expect(wide).not.toContain('Warranty');
    expect(wide).toContain('TOTAL');
    const narrow = renderReceiptText(buildSaleReceipt(input, { paperMm: 58 }), {
      charsPerLine: 32,
      itemLayout: 'stacked',
    });
    expect(narrow).toContain('Starter Pack');
    expect(narrow).toMatch(/^ {4}2 x 40,000 +Rs 80,000$/m);
    expect(narrow).not.toContain('Galaxy A15');
    expect(narrow).not.toContain('Charger');
    expect(narrow).toContain('Rs 50,000');
  });

  it('groups components that a non-bundle line separates', () => {
    const input = variant((i) => {
      i.lines = [
        {
          name: 'Galaxy A15',
          qtyMilli: 1000,
          unitPrice: 2_000_000,
          discount: 0,
          net: 2_000_000,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 1,
          bundlePrice: 2_400_000,
        },
        {
          name: 'Separator',
          qtyMilli: 1000,
          unitPrice: 100_000,
          discount: 0,
          net: 100_000,
          warrantyUntil: null,
          bundleGroup: null,
          bundleName: null,
          bundleQty: null,
          bundlePrice: null,
        },
        {
          name: 'Charger',
          qtyMilli: 1000,
          unitPrice: 500_000,
          discount: 0,
          net: 500_000,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 1,
          bundlePrice: 2_400_000,
        },
      ];
    });
    const t = text80(buildSaleReceipt(input));
    expect(t.match(/Starter Pack/g)).toHaveLength(1);
    const header = t.indexOf('Starter Pack');
    const first = t.indexOf('Galaxy A15');
    const second = t.indexOf('Charger');
    const between = t.indexOf('Separator');
    // Both components stay under the single header; the separator prints after.
    expect(header).toBeLessThan(first);
    expect(first).toBeLessThan(second);
    expect(second).toBeLessThan(between);
  });

  it('does not multiply the component fallback by bundle quantity', () => {
    const input = variant((i) => {
      i.lines = [
        {
          name: 'Galaxy A15',
          qtyMilli: 2000,
          unitPrice: 2_000_000,
          discount: 0,
          net: 4_000_000,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 2,
          bundlePrice: null,
        },
        {
          name: 'Charger',
          qtyMilli: 2000,
          unitPrice: 500_000,
          discount: 0,
          net: 1_000_000,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Starter Pack',
          bundleQty: 2,
          bundlePrice: null,
        },
      ];
    });
    const t = text80(buildSaleReceipt(input));
    // Component nets already cover both bundles: 5,000,000 paisa = Rs 50,000.
    expect(t).toMatch(/^Starter Pack +2 +50,000$/m);
    expect(t).not.toMatch(/^Starter Pack +2 +1,00,000$/m);
    // A bundle snapshot without a unit price leaves the price column empty.
    expect(t).toMatch(/^Starter Pack {20,}2 +50,000$/m);
  });

  it('keeps a free bundle at zero instead of using the component fallback', () => {
    const input = variant((i) => {
      i.lines = [
        {
          name: 'Galaxy A15',
          qtyMilli: 2000,
          unitPrice: 2_000_000,
          discount: 4_000_000,
          net: 0,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Free Pack',
          bundleQty: 2,
          bundlePrice: 0,
        },
        {
          name: 'Charger',
          qtyMilli: 2000,
          unitPrice: 500_000,
          discount: 1_000_000,
          net: 0,
          warrantyUntil: null,
          bundleGroup: 'g1',
          bundleName: 'Free Pack',
          bundleQty: 2,
          bundlePrice: 0,
        },
      ];
    });
    const t = text80(buildSaleReceipt(input));
    expect(t).toMatch(/^Free Pack +0 +2 +0$/m);
  });

  it('groups a whole-bundle refund under one header', () => {
    const base = saleBasicInput();
    const t = text80(
      buildRefundReceipt({
        shop: base.shop,
        staffName: 'Adnan',
        customerName: null,
        originalInvoiceNo: 'A-A-1',
        originalCreatedAt: base.sale.createdAt,
        refundCreatedAt: base.sale.createdAt,
        lines: [
          {
            name: 'Starter Pack',
            qtyMilli: 2000,
            amount: 4_000_000,
            bundle: {
              name: 'Starter Pack',
              quantity: 2,
              components: [
                { name: 'Galaxy A15', qtyMilli: 2000 },
                { name: 'Charger', qtyMilli: 2000 },
              ],
            },
          },
        ],
        exactAmount: 4_000_000,
        rounding: 0,
        amount: 4_000_000,
        method: 'cash',
        udhaarPart: 0,
        khataBalancePaisa: null,
        reason: 'Faulty',
      }),
    );
    expect(t).not.toContain('Bundle:');
    expect(t).toContain('Starter Pack');
    expect(t).toContain('Galaxy A15');
    expect(t).toContain('Charger');
    expect(t).toMatch(/^Starter Pack +2 +40,000$/m);
    expect(t).not.toMatch(/^ {4}2 x /m);
  });

  it('hides refund bundle components when the shop turns them off', () => {
    const base = saleBasicInput();
    const t = text80(
      buildRefundReceipt({
        shop: { ...base.shop, showBundleItems: false },
        staffName: null,
        customerName: null,
        originalInvoiceNo: 'A-A-1',
        originalCreatedAt: base.sale.createdAt,
        refundCreatedAt: base.sale.createdAt,
        lines: [
          {
            name: 'Starter Pack',
            qtyMilli: 2000,
            amount: 4_000_000,
            bundle: {
              name: 'Starter Pack',
              quantity: 2,
              components: [
                { name: 'Galaxy A15', qtyMilli: 2000 },
                { name: 'Charger', qtyMilli: 2000 },
              ],
            },
          },
        ],
        exactAmount: 4_000_000,
        rounding: 0,
        amount: 4_000_000,
        method: 'cash',
        udhaarPart: 0,
        khataBalancePaisa: null,
        reason: 'Faulty',
      }),
    );
    expect(t).toMatch(/^Starter Pack +2 +40,000$/m);
    expect(t).not.toContain('Galaxy A15');
    expect(t).not.toContain('Charger');
    expect(t).toContain('REFUND RECEIPT');
  });

  it('prints a labelled component quantity on a 58 mm refund', () => {
    const base = saleBasicInput();
    const blocks = buildRefundReceipt(
      {
        shop: base.shop,
        staffName: null,
        customerName: null,
        originalInvoiceNo: 'A-A-1',
        originalCreatedAt: base.sale.createdAt,
        refundCreatedAt: base.sale.createdAt,
        lines: [
          {
            name: 'Starter Pack',
            qtyMilli: 2000,
            amount: 4_000_000,
            bundle: {
              name: 'Starter Pack',
              quantity: 2,
              components: [{ name: 'Galaxy A15', qtyMilli: 2000 }],
            },
          },
        ],
        exactAmount: 4_000_000,
        rounding: 0,
        amount: 4_000_000,
        method: 'cash',
        udhaarPart: 0,
        khataBalancePaisa: null,
        reason: 'Faulty',
      },
      { paperMm: 58 },
    );
    const t = renderReceiptText(blocks, {
      charsPerLine: 32,
      itemLayout: 'stacked',
    });
    expect(t).toMatch(/^ {2}Galaxy A15 x 2\s*$/m);
    expect(t).not.toMatch(/^ +2\s*$/m);
  });
});

describe('sale receipt conditional rows (06 §4.1)', () => {
  it('prints the business date and RECORDED LATE for a backdated sale', () => {
    const t = text80(
      buildSaleReceipt(
        variant((i) => {
          i.sale.late = true;
          i.sale.businessDate = '2026-10-20';
        }),
      ),
    );
    expect(t).toContain('20-10-2026');
    expect(t).toContain('RECORDED LATE');
  });

  it('adds the tax row for tax-exclusive sales', () => {
    const t = text80(
      buildSaleReceipt(
        variant((i) => {
          i.sale.taxRateBp = 1700;
          i.sale.tax = 731_000;
        }),
      ),
    );
    expect(t).toMatch(/^Sales Tax 17% +Rs 7,310$/m);
  });

  it('prints "Includes … tax" after TOTAL for tax-inclusive sales and no tax row (T9)', () => {
    const t = text80(
      buildSaleReceipt(
        variant((i) => {
          i.sale.taxRateBp = 1700;
          i.sale.tax = 170_000;
          i.sale.taxInclusive = true;
        }),
      ),
    );
    expect(t).toMatch(/^Includes Sales Tax 17%: +Rs 1,700$/m);
    expect(t).not.toMatch(/^Sales Tax/m);
    expect(t.indexOf('Includes')).toBeGreaterThan(t.indexOf('TOTAL'));
  });

  it('shows rounding, credit with ledger balance, customer, card and bank/wallet references', () => {
    const t = text80(
      buildSaleReceipt(
        variant((i) => {
          i.sale.rounding = -50;
          i.sale.udhaarAmount = 1_000_000;
          i.sale.khataBalancePaisa = 2_500_000;
          i.sale.customerName = 'Bilal Hussain';
          i.payments = [
            { method: 'card', amount: 2_000_000, reference: '4421' },
            { method: 'bank_wallet', amount: 1_299_950, reference: 'JazzCash' },
          ];
        }),
      ),
    );
    expect(t).toMatch(/^Rounding +-Rs 0\.50$/m);
    expect(t).toMatch(/^Credit \(On Ledger\) +Rs 10,000$/m);
    expect(t).toMatch(/^Ledger Balance Now +Rs 25,000$/m);
    expect(t).toMatch(/^Customer +Bilal Hussain$/m);
    expect(t).toMatch(/^Card 4421 +Rs 20,000$/m);
    expect(t).toMatch(/^Bank\/Wallet JazzCash +Rs 12,999\.50$/m);
    expect(t).not.toContain('Amount Tendered');
  });

  it('hides payment rows and the cashier when the shop turns them off', () => {
    const t = text80(
      buildSaleReceipt(
        variant((i) => {
          i.shop.showPaymentDetails = false;
          i.shop.showCashierOnReceipt = false;
          i.sale.udhaarAmount = 50_000;
          i.sale.khataBalancePaisa = 250_000;
        }),
      ),
    );
    expect(t).not.toMatch(/^Cash /m);
    expect(t).not.toContain('Cashier');
    // Udhaar is part of the bill's trust, not a payment-detail row.
    expect(t).toMatch(/^Credit \(On Ledger\) +Rs 500$/m);
    expect(t).toMatch(/^Ledger Balance Now +Rs 2,500$/m);
  });

  it('prints warranty lines, you saved, NTN/STRN, header, REPRINT and the QR when enabled', () => {
    const input = variant((i) => {
      i.shop.showYouSaved = true;
      i.shop.ntn = '1234567-8';
      i.shop.strn = '32-77-8761-123-45';
      i.shop.receiptHeader = 'Open daily 11am to 10pm';
      i.sale.reprint = true;
      const [phone, buds] = i.lines;
      if (phone !== undefined) phone.warrantyUntil = '2027-10-27';
      if (buds !== undefined) buds.warrantyUntil = '2026-10-28';
    });
    const blocks = buildSaleReceipt(input, { qr: true, printLogo: false });
    const t = text80(blocks);
    // Long warranty lines wrap at the paper width (the 06 §4.1 sample line is wider than 48).
    const joined = t.replace(/ *\n/g, ' ');
    expect(joined).toContain(
      'Warranty: Samsung A15 4/128 Blue - 365 days (till 27-10-2027)',
    );
    expect(joined).toContain('Warranty: Earbuds - 1 day (till 28-10-2026)');
    expect(t).toMatch(/^You Saved +Rs 2,500$/m);
    expect(t).toContain('NTN: 1234567-8');
    expect(t).toContain('STRN: 32-77-8761-123-45');
    expect(t).toContain('Open daily 11am to 10pm');
    expect(t).toContain('REPRINT');
    expect(blocks).toContainEqual({ t: 'qr', data: input.sale.id });
    expect(blocks.some((b) => b.t === 'logo')).toBe(false);
  });

  it('skips warranty lines when the shop turns warranty printing off', () => {
    const input = variant((i) => {
      i.shop.printWarranty = false;
      const [phone] = i.lines;
      if (phone !== undefined) phone.warrantyUntil = '2027-10-27';
    });
    expect(text80(buildSaleReceipt(input))).not.toContain('Warranty');
  });

  it('uses lakh grouping and a smaller shop name size when the name is long', () => {
    const blocks = buildSaleReceipt(
      variant((i) => {
        i.shop.numberGrouping = 'lakh';
        i.shop.name = 'Algovyn Mobiles and Accessories Hall Road';
      }),
    );
    expect(blocks).toContainEqual(
      expect.objectContaining({ t: 'text', size: 'double-height', bold: true }),
    );
    expect(text80(blocks)).toMatch(/^Subtotal \(2 Items\) +Rs 43,500$/m);
  });

  it('takes branding only from the shop passed in (multi-tenant, 06 §4)', () => {
    const a = text80(buildSaleReceipt(saleBasicInput()));
    const b = text80(
      buildSaleReceipt(
        variant((i) => {
          i.shop.name = 'Hall Road Mobiles';
          i.shop.address = 'Shop 3, Hall Road, Lahore';
        }),
      ),
    );
    expect(a).toContain('Algovyn Mobiles');
    expect(b).toContain('Hall Road Mobiles');
    expect(b).not.toContain('Algovyn Mobiles');
    expect(a).not.toContain('Bikri');
  });

  it('uses the singular item label for one item and accepts label overrides', () => {
    const t = text80(
      buildSaleReceipt(
        variant((i) => {
          i.lines = i.lines.slice(0, 1);
          i.sale.itemsQtyMilli = 1000;
          i.labels = { saleTitle: 'BILL' };
        }),
      ),
    );
    expect(t).toContain('Subtotal (1 Item)');
    expect(t).toContain('BILL');
  });
});

describe('Powered by AlgoVyn footer (D-085)', () => {
  it('is the last text line of sale and refund receipts at 58 and 80 mm, after the QR', () => {
    for (const mm of [58, 80] as const) {
      const sale = buildSaleReceipt(saleBasicInput(), {
        paperMm: mm,
        qr: true,
      });
      const refund = buildRefundReceipt(
        {
          shop: saleBasicInput().shop,
          staffName: null,
          customerName: null,
          originalInvoiceNo: 'INV-A-1',
          originalCreatedAt: 0,
          refundCreatedAt: 0,
          lines: [],
          exactAmount: 0,
          rounding: 0,
          amount: 0,
          method: null,
          udhaarPart: 0,
          khataBalancePaisa: null,
          reason: 'x',
          labels: { saleTitle: 'X' },
        },
        { paperMm: mm },
      );
      for (const blocks of [sale, refund]) {
        const texts = blocks.filter((b) => b.t === 'text' || b.t === 'qr');
        expect(texts.at(-1)).toEqual({
          t: 'text',
          text: POWERED_BY,
          align: 'center',
          size: 'small',
        });
        const t = renderReceiptText(blocks, resolvePaper({ paperMm: mm }));
        expect(t.trimEnd().split('\n').at(-1)?.trim()).toBe(
          'Powered by AlgoVyn',
        );
      }
    }
  });
});

describe('refund receipt (06 §4.3)', () => {
  const base = (): RefundReceipt => ({
    shop: saleBasicInput().shop,
    staffName: 'Adnan',
    customerName: null,
    originalInvoiceNo: 'INV-A-1042',
    originalCreatedAt: Date.parse('2026-10-27T09:05:00.000Z'),
    refundCreatedAt: Date.parse('2026-10-28T10:00:00.000Z'),
    lines: [{ name: 'Earbuds', qtyMilli: 1000, amount: 349_950 }],
    exactAmount: 349_950,
    rounding: 50,
    amount: 350_000,
    method: 'cash',
    udhaarPart: 0,
    khataBalancePaisa: null,
    reason: 'Faulty',
  });

  it('prints original bill, exact, rounding, money back and reason; kicks the drawer for cash', () => {
    const blocks = buildRefundReceipt(base());
    const t = text80(blocks);
    expect(t).toContain('REFUND RECEIPT');
    expect(t).toMatch(/^Original Bill +INV-A-1042$/m);
    expect(t).toMatch(/^Exact +Rs 3,499\.50$/m);
    expect(t).toMatch(/^Rounding +Rs 0\.50$/m);
    expect(t).toMatch(/^Cash +Rs 3,500$/m);
    expect(t).toContain('Faulty');
    expect(blocks.at(-1)).toEqual({ t: 'drawer' });
  });

  it('prints the unit price in the 80 mm price column without a second line', () => {
    const blocks = buildRefundReceipt({
      ...base(),
      lines: [
        {
          name: 'Earbuds',
          qtyMilli: 1000,
          unitPrice: 350_000,
          amount: 349_950,
        },
      ],
    });
    const t = text80(blocks);
    expect(t).toMatch(/^Earbuds +3,500 +1 +3,499\.50$/m);
    expect(t).not.toMatch(/^ {4}1 x /m);
  });

  it('names card and bank/wallet refunds and does not open the drawer for them', () => {
    for (const method of ['card', 'bank_wallet'] as const) {
      const blocks = buildRefundReceipt({ ...base(), method }, { paperMm: 58 });
      expect(blocks.some((b) => b.t === 'drawer')).toBe(false);
      const t = renderReceiptText(blocks, resolvePaper({ paperMm: 58 }));
      expect(t).toMatch(method === 'card' ? /^Card /m : /^Bank\/Wallet /m);
    }
  });
});

describe('test print (06 §4.3, §8)', () => {
  it('has the ruler at exactly chars_per_line, Urdu line, QR, cut and drawer', () => {
    const blocks = buildTestPrint({ charsPerLine: 42 });
    expect(blocks).toContainEqual({
      t: 'text',
      text: '123456789012345678901234567890123456789012',
    });
    expect(blocks).toContainEqual(
      expect.objectContaining({ text: 'اردو ٹیسٹ پرنٹ' }),
    );
    expect(blocks.some((b) => b.t === 'qr')).toBe(true);
    expect(blocks.slice(-2)).toEqual([{ t: 'cut' }, { t: 'drawer' }]);
    expect(
      buildTestPrint({
        charsPerLine: 32,
        drawer: false,
        printLogo: false,
      }).some((b) => b.t === 'drawer' || b.t === 'logo'),
    ).toBe(false);
  });
});

describe('void notice (06 §4.3)', () => {
  it('prints the cancellation, original bill, reason and replacement', () => {
    const shop = saleBasicInput().shop;
    const blocks = buildVoidNotice(
      {
        shop,
        staffName: 'Owner',
        originalInvoiceNo: 'INV-A-7',
        originalCreatedAt: Date.parse('2026-10-27T10:00:00Z'),
        voidCreatedAt: Date.parse('2026-10-27T11:00:00Z'),
        reason: 'Wrong Item',
        replacementInvoiceNo: 'INV-A-8',
      },
      { paperMm: 80 },
    );
    const text = renderReceiptText(blocks, resolvePaper({ paperMm: 80 }));
    expect(text).toContain('BILL CANCELLED');
    expect(text).toContain('INV-A-7');
    expect(text).toContain('Wrong Item');
    expect(text).toContain('INV-A-8');
    expect(text).toContain(POWERED_BY);
  });
});

describe('format helpers', () => {
  it('formats money with ASCII minus and both groupings', () => {
    expect(formatReceiptMoney(4_000_000)).toBe('Rs 40,000');
    expect(formatReceiptMoney(345_977)).toBe('Rs 3,459.77');
    expect(formatReceiptMoney(-50_000)).toBe('-Rs 500');
    expect(formatReceiptMoney(1_234_567_800, 'lakh')).toBe('Rs 1,23,45,678');
  });

  it('formats quantities, tax rates, dates and phones', () => {
    expect(formatItemCount(1250)).toBe('1.25');
    expect(formatItemCount(-500)).toBe('-0.5');
    expect(() => formatItemCount(1.5)).toThrow();
    expect(formatTaxRate(1750)).toBe('17.5');
    expect(formatTaxRate(-100)).toBe('-1');
    expect(() => formatTaxRate(0.5)).toThrow();
    expect(formatReceiptDate(Date.parse('2026-10-27T19:30:00Z'))).toBe(
      '28-10-2026 00:30',
    );
    expect(formatIsoDate('2026-10-27')).toBe('27-10-2026');
    expect(formatIsoDate('soon')).toBe('soon');
    expect(calendarDaysBetween('2026-10-27', 'x')).toBe(0);
    expect(formatReceiptPhone('+923001234567')).toBe('0300 1234567');
    expect(formatReceiptPhone('  ')).toBe('');
    expect(formatReceiptPhone('ext 12')).toBe('ext 12');
  });
});

describe('golden helpers', () => {
  it('round-trips bytes through hex lines and rejects junk', () => {
    const bytes = Uint8Array.from({ length: 20 }, (_, i) => i * 13);
    const hex = toHexLines(bytes);
    expect(hex.split('\n')).toHaveLength(3);
    expect([...fromHexLines(hex)]).toEqual([...bytes]);
    expect(() => fromHexLines('zz')).toThrow();
  });
});
