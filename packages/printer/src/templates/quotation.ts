import {
  fill,
  formatIsoDate,
  formatItemCount,
  formatReceiptDate,
  formatReceiptMoney,
  formatTaxRate,
} from '../format.ts';
import { resolvePaper } from '../layout.ts';
import type { Block } from '../types.ts';
import {
  labelsFrom,
  pushCenter,
  pushFooter,
  pushJobEnd,
  pushPair,
  pushPoweredBy,
  pushReceiptItems,
  pushShopHeader,
  subtotalLabel,
  type TemplateSettings,
} from './common.ts';
import type { ReceiptLabels, ReceiptLine, ReceiptShop } from './types.ts';

export type QuotationReceiptInput = {
  shop: ReceiptShop;
  quote: {
    quoteNo: string;
    createdAt: number;
    businessDate: string;
    validUntil: string;
    customerName: string | null;
    staffName: string | null;
    itemsQtyMilli: number;
    itemDiscountTotal: number;
    subtotal: number;
    billDiscount: number;
    taxRateBp: number;
    tax: number;
    taxInclusive: boolean;
    rounding: number;
    total: number;
    note: string;
  };
  lines: ReceiptLine[];
  labels?: Partial<ReceiptLabels>;
};

/** Quotation slip blocks (screens/21, 06 §4.3): not a tax invoice and no payment rows. */
export function buildQuotationReceipt(
  input: QuotationReceiptInput,
  settings: TemplateSettings = {},
): Block[] {
  const paper = resolvePaper(settings);
  const labels = labelsFrom(input.labels);
  const { shop, quote } = input;
  const money = (paisa: number): string =>
    formatReceiptMoney(paisa, shop.numberGrouping);
  const blocks: Block[] = [];
  pushShopHeader(
    blocks,
    shop,
    paper.charsPerLine,
    labels,
    settings.printLogo !== false,
  );
  blocks.push({ t: 'rule', char: '-' });
  pushCenter(blocks, labels.quotationTitle, {
    bold: true,
    size: 'double-height',
  });
  pushCenter(blocks, labels.quotationOnly);
  blocks.push({ t: 'rule', char: '-' });
  pushPair(blocks, labels.quotationNumber, quote.quoteNo);
  pushPair(
    blocks,
    labels.date,
    formatReceiptDate(quote.createdAt, shop.timeZone),
  );
  pushPair(blocks, labels.validUntil, formatIsoDate(quote.validUntil));
  const staff = quote.staffName?.trim() ?? '';
  if (shop.showCashierOnReceipt && staff.length > 0)
    pushPair(blocks, labels.cashier, staff);
  const customer = quote.customerName?.trim() ?? '';
  if (customer.length > 0) pushPair(blocks, labels.customer, customer);
  blocks.push({ t: 'rule', char: '-' });
  pushReceiptItems(
    blocks,
    input.lines,
    shop,
    labels,
    paper.charsPerLine,
    paper.itemLayout,
  );
  blocks.push({ t: 'rule', char: '-' });
  pushPair(
    blocks,
    subtotalLabel(
      formatItemCount(quote.itemsQtyMilli),
      paper.itemLayout,
      labels,
    ),
    money(quote.subtotal),
  );
  if (quote.billDiscount > 0)
    pushPair(blocks, labels.discount, `-${money(quote.billDiscount)}`);
  if (quote.tax > 0 && !quote.taxInclusive)
    pushPair(
      blocks,
      fill(labels.salesTax, {
        label: shop.taxLabel,
        rate: formatTaxRate(quote.taxRateBp),
      }),
      money(quote.tax),
    );
  if (quote.rounding !== 0)
    pushPair(blocks, labels.rounding, money(quote.rounding));
  blocks.push({ t: 'rule', char: '=' });
  pushPair(blocks, labels.total, money(quote.total), {
    bold: true,
    size: 'double-height',
  });
  if (quote.tax > 0 && quote.taxInclusive)
    pushPair(
      blocks,
      fill(labels.includesTax, {
        label: shop.taxLabel,
        rate: formatTaxRate(quote.taxRateBp),
      }),
      money(quote.tax),
    );
  if (quote.note.trim().length > 0) {
    blocks.push({ t: 'rule', char: '-' });
    blocks.push({
      t: 'text',
      text: `${labels.terms}: ${quote.note.trim()}`,
      align: 'left',
    });
  }
  blocks.push({ t: 'rule', char: '-' });
  pushCenter(blocks, labels.quotationOnly);
  pushCenter(
    blocks,
    fill(labels.pricesValidUntil, { date: formatIsoDate(quote.validUntil) }),
  );
  pushFooter(blocks, shop.receiptFooter);
  pushPoweredBy(blocks);
  pushJobEnd(blocks, false);
  return blocks;
}
