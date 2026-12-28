/** Builds the Option B A4 documents (sale, quote, refund, void, return, delivery, Z-report and test). */
import { amountInWords, formatMoney } from '@bikri/core';
import type { BikriDb } from '@bikri/db';
import {
  a4LabelsFor,
  englishDayCloseLabels,
  formatIsoDate,
  formatItemCount,
  formatReceiptDate,
  formatTaxRate,
  POWERED_BY,
  type RasterSource,
  type ReceiptLine,
  type ReceiptShop,
} from '@bikri/printer';
import { loadDayCloseReceipt } from '../data/dayCloseReceipt.ts';
import { shopLogoBitmap } from '../data/logoBitmap.ts';
import {
  type PrinterKv,
  resolveReceiptLanguage,
} from '../data/printerConfig.ts';
import { deliveryDetail } from '../data/purchases.ts';
import { loadQuotationReceipt } from '../data/quotationReceipt.ts';
import { loadSaleReceipt, receiptShop } from '../data/receipt.ts';
import { loadRefundReceipt } from '../data/refundReceipt.ts';
import { loadSupplierReturnReceipt } from '../data/supplierReturnReceipt.ts';
import type { A4Detail, A4Document, A4Line } from './a4Document.ts';

type A4Context = {
  lang: 'en' | 'ur';
  labels: ReturnType<typeof a4LabelsFor>;
  logo: RasterSource | null;
  printLogo: boolean;
  amountWords: boolean;
};

async function context(
  db: BikriDb,
  preloadedReceiptLanguage?: string,
): Promise<A4Context> {
  const [shopResult, logo, printerRow] = await Promise.all([
    preloadedReceiptLanguage !== undefined
      ? Promise.resolve({ receiptLanguage: preloadedReceiptLanguage })
      : receiptShop(db),
    shopLogoBitmap(db),
    db.kv.get('printer'),
  ]);
  const lang = resolveReceiptLanguage(shopResult.receiptLanguage);
  const printer = (printerRow?.value ?? null) as PrinterKv | null;
  return {
    lang,
    labels: a4LabelsFor(lang),
    logo,
    printLogo: printer?.print_logo !== false,
    amountWords: printer?.a4?.amount_words !== false,
  };
}

function money(paisa: number, shop: ReceiptShop): string {
  return formatMoney(paisa, shop.numberGrouping);
}

/** Hide both the bitmap and the initial-letter fallback when print-logo is off. */
function effectiveShop(
  shop: ReceiptShop,
  ctx: A4Context,
): { shop: ReceiptShop; logo: RasterSource | null } {
  const showLogo = shop.showLogo !== false && ctx.printLogo;
  return {
    shop: showLogo === shop.showLogo ? shop : { ...shop, showLogo },
    logo: showLogo ? ctx.logo : null,
  };
}

function paymentSummary(
  payments: readonly { method: string; amount: number }[],
  udhaar: number,
  labels: A4Context['labels'],
): string {
  const methods = payments.map((payment) =>
    payment.method === 'cash'
      ? labels.cash
      : payment.method === 'card'
        ? labels.card
        : labels.bankWallet,
  );
  if (udhaar > 0) methods.push(labels.udhaar);
  return methods.length > 0 ? methods.join(' + ') : labels.payment;
}

/** Receipt lines → the A4 table, with bundle components under one priced header. */
function saleLines(
  lines: readonly ReceiptLine[],
  shop: ReceiptShop,
  labels: A4Context['labels'],
  printWarranty: boolean,
): A4Line[] {
  const groups = new Map<string, ReceiptLine[]>();
  for (const line of lines) {
    if (!line.bundleGroup) continue;
    const group = groups.get(line.bundleGroup) ?? [];
    group.push(line);
    groups.set(line.bundleGroup, group);
  }
  const rendered = new Set<string>();
  const out: A4Line[] = [];
  for (const line of lines) {
    if (line.bundleGroup) {
      if (rendered.has(line.bundleGroup)) continue;
      rendered.add(line.bundleGroup);
      const group = groups.get(line.bundleGroup) ?? [line];
      const bundleQty = line.bundleQty ?? group[0]?.bundleQty ?? 1;
      const total =
        line.bundlePrice != null
          ? line.bundlePrice * bundleQty
          : group.reduce((sum, component) => sum + component.net, 0);
      out.push({
        name: (line.bundleName ?? '').trim() || labels.bundle,
        qty: String(bundleQty),
        rate:
          line.bundlePrice != null ? money(line.bundlePrice, shop) : undefined,
        amount: money(total, shop),
        bold: shop.showBundleItems !== false,
        components:
          shop.showBundleItems === false
            ? undefined
            : group.map((component) => ({
                name: component.name,
                qty: formatItemCount(component.qtyMilli),
              })),
      });
      continue;
    }
    const warranty =
      printWarranty && line.warrantyUntil
        ? labels.warrantyUntil.replace(
            '{date}',
            formatIsoDate(line.warrantyUntil),
          )
        : undefined;
    out.push({
      name: line.name,
      qty: formatItemCount(line.qtyMilli),
      rate: money(line.unitPrice, shop),
      discount: line.discount > 0 ? money(line.discount, shop) : undefined,
      amount: money(line.net, shop),
      detail: warranty,
    });
  }
  return out;
}

function saleBox(
  input: NonNullable<Awaited<ReturnType<typeof loadSaleReceipt>>>,
  labels: A4Context['labels'],
): A4Document['box'] {
  const rows: A4Detail[] =
    input.shop.showPaymentDetails === false
      ? []
      : input.payments.map((payment) => ({
          label:
            payment.method === 'cash'
              ? labels.cash
              : payment.method === 'card'
                ? labels.card
                : labels.bankWallet,
          value: money(payment.amount, input.shop),
        }));
  if (input.sale.udhaarAmount > 0) {
    rows.push({
      label: labels.udhaar,
      value: money(input.sale.udhaarAmount, input.shop),
    });
    if (input.sale.khataBalancePaisa !== null) {
      rows.push({
        label: labels.khataBalance,
        value: money(input.sale.khataBalancePaisa, input.shop),
      });
    }
  }
  const note = input.sale.note?.trim()
    ? `${labels.note}: ${input.sale.note.trim()}`
    : undefined;
  // Do not draw an empty bordered "Payment" box when the shop hid the payment
  // details and the bill has no udhaar or note to show there.
  if (rows.length === 0 && note === undefined) return undefined;
  return {
    heading: labels.payment,
    rows,
    note,
  };
}

export async function saleA4Document(
  db: BikriDb,
  saleId: string,
  options: { words?: boolean } = {},
): Promise<A4Document | null> {
  const [input, sale] = await Promise.all([
    loadSaleReceipt(db, saleId),
    db.sales.get(saleId),
  ]);
  if (!input) return null;
  const [ctx, customer, device, branch] = await Promise.all([
    context(db),
    sale?.customer_id ? db.customers.get(String(sale.customer_id)) : undefined,
    sale?.device_id ? db.devices.get(String(sale.device_id)) : undefined,
    sale?.branch_id ? db.branches.get(String(sale.branch_id)) : undefined,
  ]);
  const labels = ctx.labels;
  const receiptDate =
    input.sale.late === true
      ? formatIsoDate(input.sale.businessDate)
      : formatReceiptDate(input.sale.createdAt, input.shop.timeZone);
  const totals = [
    { label: labels.subtotal, value: money(input.sale.subtotal, input.shop) },
    ...(input.sale.billDiscount > 0
      ? [
          {
            label: labels.discount,
            value: money(-input.sale.billDiscount, input.shop),
          },
        ]
      : []),
    ...(!input.sale.taxInclusive && input.sale.tax > 0
      ? [
          {
            label: labels.salesTax
              .replace('{label}', input.shop.taxLabel)
              .replace('{rate}', formatTaxRate(input.sale.taxRateBp)),
            value: money(input.sale.tax, input.shop),
          },
        ]
      : []),
    ...(input.sale.taxInclusive && input.sale.tax > 0
      ? [
          {
            label: labels.includesTax
              .replace('{label}', input.shop.taxLabel)
              .replace('{rate}', formatTaxRate(input.sale.taxRateBp)),
            value: money(input.sale.tax, input.shop),
          },
        ]
      : []),
    ...(input.sale.rounding !== 0
      ? [
          {
            label: labels.rounding,
            value: money(input.sale.rounding, input.shop),
          },
        ]
      : []),
  ];
  return {
    lang: ctx.lang,
    labels,
    ...effectiveShop(input.shop, ctx),
    title: labels.invoiceTitle,
    number: input.sale.invoiceNo,
    date: receiptDate,
    detailsHeading: labels.invoiceDetails,
    party: input.sale.customerName?.trim()
      ? {
          heading: labels.billedTo,
          name: input.sale.customerName.trim(),
          lines: [
            customer?.phone ? String(customer.phone) : '',
            customer?.address ? String(customer.address) : '',
          ].filter(Boolean),
        }
      : undefined,
    details: [
      { label: labels.bill, value: input.sale.invoiceNo },
      { label: labels.date, value: receiptDate },
      ...(input.shop.showCashierOnReceipt === false
        ? []
        : [{ label: labels.cashier, value: input.staffName ?? '—' }]),
      { label: labels.branch, value: branch ? String(branch.name) : '—' },
      { label: labels.device, value: device ? String(device.name) : '—' },
      ...(input.shop.showPaymentDetails === false
        ? []
        : [
            {
              label: labels.payment,
              value: paymentSummary(
                input.payments,
                input.sale.udhaarAmount,
                labels,
              ),
            },
          ]),
    ],
    showRate: true,
    showDiscount: true,
    lines: saleLines(input.lines, input.shop, labels, input.shop.printWarranty),
    totals,
    totalLabel: labels.total,
    total: money(input.sale.total, input.shop),
    box: saleBox(input, labels),
    words:
      options.words === false || !ctx.amountWords
        ? undefined
        : amountInWords(input.sale.total, ctx.lang),
    terms: input.shop.receiptFooter.trim() || undefined,
    note: input.sale.late === true ? labels.recordedLate : undefined,
    poweredBy: POWERED_BY,
  };
}

export async function quotationA4Document(
  db: BikriDb,
  quoteId: string,
  options: { words?: boolean } = {},
): Promise<A4Document | null> {
  const input = await loadQuotationReceipt(db, quoteId);
  if (!input) return null;
  const ctx = await context(db);
  const quote = await db.quotations.get(quoteId);
  const labels = ctx.labels;
  const totals = [
    { label: labels.subtotal, value: money(input.quote.subtotal, input.shop) },
    ...(input.quote.billDiscount > 0
      ? [
          {
            label: labels.discount,
            value: money(-input.quote.billDiscount, input.shop),
          },
        ]
      : []),
    ...(!input.quote.taxInclusive && input.quote.tax > 0
      ? [
          {
            label: labels.salesTax
              .replace('{label}', input.shop.taxLabel)
              .replace('{rate}', formatTaxRate(input.quote.taxRateBp)),
            value: money(input.quote.tax, input.shop),
          },
        ]
      : []),
    ...(input.quote.taxInclusive && input.quote.tax > 0
      ? [
          {
            label: labels.includesTax
              .replace('{label}', input.shop.taxLabel)
              .replace('{rate}', formatTaxRate(input.quote.taxRateBp)),
            value: money(input.quote.tax, input.shop),
          },
        ]
      : []),
    ...(input.quote.rounding !== 0
      ? [
          {
            label: labels.rounding,
            value: money(input.quote.rounding, input.shop),
          },
        ]
      : []),
  ];
  return {
    lang: ctx.lang,
    labels,
    ...effectiveShop(input.shop, ctx),
    title: labels.quotationTitle,
    number: input.quote.quoteNo,
    date: formatReceiptDate(input.quote.createdAt, input.shop.timeZone),
    detailsHeading: labels.details,
    party: input.quote.customerName?.trim()
      ? {
          heading: labels.billedTo,
          name: input.quote.customerName.trim(),
          lines: quote?.customer_phone ? [String(quote.customer_phone)] : [],
        }
      : undefined,
    details: [
      { label: labels.quotationNumber, value: input.quote.quoteNo },
      {
        label: labels.date,
        value: formatReceiptDate(input.quote.createdAt, input.shop.timeZone),
      },
      {
        label: labels.validUntil,
        value: formatIsoDate(input.quote.validUntil),
      },
      ...(input.shop.showCashierOnReceipt === false
        ? []
        : [{ label: labels.cashier, value: input.quote.staffName ?? '—' }]),
    ],
    showRate: true,
    showDiscount: true,
    lines: saleLines(input.lines, input.shop, labels, false),
    totals,
    totalLabel: labels.total,
    total: money(input.quote.total, input.shop),
    words:
      options.words === false || !ctx.amountWords
        ? undefined
        : amountInWords(input.quote.total, ctx.lang),
    terms: input.quote.note.trim() || undefined,
    footerNote: `${labels.quotationOnly} ${labels.pricesValidUntil.replace('{date}', formatIsoDate(input.quote.validUntil))}`,
    poweredBy: POWERED_BY,
  };
}

export async function refundA4Document(
  db: BikriDb,
  refundId: string,
): Promise<A4Document | null> {
  const [input, refund] = await Promise.all([
    loadRefundReceipt(db, refundId),
    db.refunds.get(refundId),
  ]);
  if (!input) return null;
  const [ctx, sale] = await Promise.all([
    context(db),
    refund?.sale_id ? db.sales.get(String(refund.sale_id)) : undefined,
  ]);
  const customer = sale?.customer_id
    ? await db.customers.get(String(sale.customer_id))
    : undefined;
  const labels = ctx.labels;
  const total = input.exactAmount + input.rounding;
  const rows: A4Detail[] = [];
  if (input.amount > 0 && input.method) {
    rows.push({
      label:
        input.method === 'cash'
          ? labels.cash
          : input.method === 'card'
            ? labels.card
            : labels.bankWallet,
      value: money(input.amount, input.shop),
    });
  }
  if (input.udhaarPart > 0) {
    rows.push({
      label: labels.takenOffKhata,
      value: money(input.udhaarPart, input.shop),
    });
    if (input.khataBalancePaisa !== null) {
      rows.push({
        label: labels.khataBalance,
        value: money(input.khataBalancePaisa, input.shop),
      });
    }
  }
  return {
    lang: ctx.lang,
    labels,
    ...effectiveShop(input.shop, ctx),
    title: labels.refundTitle,
    number: input.originalInvoiceNo,
    date: formatReceiptDate(input.refundCreatedAt, input.shop.timeZone),
    detailsHeading: labels.details,
    party: input.customerName?.trim()
      ? {
          heading: labels.billedTo,
          name: input.customerName.trim(),
          lines: [
            customer?.phone ? String(customer.phone) : '',
            customer?.address ? String(customer.address) : '',
          ].filter(Boolean),
        }
      : undefined,
    details: [
      { label: labels.originalBill, value: input.originalInvoiceNo },
      {
        label: labels.originalDate,
        value: formatReceiptDate(input.originalCreatedAt, input.shop.timeZone),
      },
      {
        label: labels.date,
        value: formatReceiptDate(input.refundCreatedAt, input.shop.timeZone),
      },
      ...(input.shop.showCashierOnReceipt === false
        ? []
        : [{ label: labels.cashier, value: input.staffName ?? '—' }]),
    ],
    showRate: false,
    showDiscount: false,
    lines: input.lines.map((line) => ({
      name: line.bundle?.name ?? line.name,
      // Bundle refunds are whole units; `qtyMilli` is the first component's
      // quantity, so use the bundle count for the header row.
      qty: line.bundle
        ? String(line.bundle.quantity)
        : formatItemCount(line.qtyMilli),
      amount: money(line.amount, input.shop),
      bold: Boolean(line.bundle) && input.shop.showBundleItems !== false,
      components:
        input.shop.showBundleItems === false
          ? undefined
          : line.bundle?.components.map((component) => ({
              name: component.name,
              qty: formatItemCount(component.qtyMilli),
            })),
    })),
    totals: [
      { label: labels.exact, value: money(input.exactAmount, input.shop) },
      ...(input.rounding !== 0
        ? [{ label: labels.rounding, value: money(input.rounding, input.shop) }]
        : []),
    ],
    totalLabel: labels.total,
    total: money(total, input.shop),
    box: {
      heading: labels.payment,
      rows,
      note: `${labels.reason}: ${input.reason}`,
    },
    words: ctx.amountWords ? amountInWords(total, ctx.lang) : undefined,
    poweredBy: POWERED_BY,
  };
}

/** A4 supplier-return slip: the same Option B language as the other A4 documents. */
export async function supplierReturnA4Document(
  db: BikriDb,
  returnId: string,
): Promise<A4Document | null> {
  const input = await loadSupplierReturnReceipt(db, returnId);
  if (!input) return null;
  const ctx = await context(db);
  const row = await db.supplier_returns.get(returnId);
  const supplier = row
    ? await db.suppliers.get(String(row.supplier_id))
    : undefined;
  const labels = ctx.labels;
  const balance = input.balanceAfter;
  const settlement: A4Detail[] = [];
  if (input.refundReceived > 0) {
    settlement.push({
      label: labels.moneyReceived,
      value: money(input.refundReceived, input.shop),
    });
    if (input.refundMethod) {
      settlement.push({
        label: labels.payment,
        value: input.refundMethod === 'cash' ? labels.cash : labels.bankWallet,
      });
    }
  }
  settlement.push({
    label: balance < 0 ? labels.advanceWithSupplier : labels.youOweNow,
    value: money(Math.abs(balance), input.shop),
  });
  return {
    lang: ctx.lang,
    labels,
    ...effectiveShop(input.shop, ctx),
    title: labels.supplierReturnTitle,
    number: input.purchaseInvoice ?? input.businessDate,
    date: formatIsoDate(input.businessDate),
    detailsHeading: labels.details,
    party: {
      heading: labels.supplier,
      name: input.supplierName,
      lines: [
        supplier?.phone ? String(supplier.phone) : '',
        supplier?.address ? String(supplier.address) : '',
      ].filter(Boolean),
    },
    details: [
      { label: labels.supplier, value: input.supplierName },
      {
        label: labels.delivery,
        value: input.purchaseInvoice ?? '—',
      },
      { label: labels.date, value: formatIsoDate(input.businessDate) },
      { label: labels.bill, value: returnId.slice(-8) },
    ],
    showRate: true,
    showDiscount: false,
    showQty: true,
    lines: input.lines.map((line) => ({
      name: line.name,
      qty: line.qty,
      rate: money(line.unitCredit, input.shop),
      amount: money(line.lineTotal, input.shop),
    })),
    totals: [],
    totalLabel: labels.supplierReturnTotal,
    total: money(input.total, input.shop),
    box: {
      heading: labels.payment,
      rows: settlement,
    },
    words: ctx.amountWords ? amountInWords(input.total, ctx.lang) : undefined,
    note: input.note.trim()
      ? `${labels.note}: ${input.note.trim()} · ${labels.reason}: ${input.reason}`
      : `${labels.reason}: ${input.reason}`,
  };
}

/**
 * Option B A4 delivery slip: the same white-paper layout as invoices and statements.
 * Returned quantities stay on their line; linked returns are listed under a bold
 * "Returns" row so the slip matches the delivery-detail dialog without a second layout.
 */
export async function deliveryA4Document(
  db: BikriDb,
  purchaseId: string,
): Promise<A4Document | null> {
  const input = await deliveryDetail(db, purchaseId);
  if (!input) return null;
  const { shop, receiptLanguage } = await receiptShop(db);
  const ctx = await context(db, receiptLanguage);
  const labels = ctx.labels;
  const invoiceNo = String(
    input.purchase.supplier_invoice_no || input.purchase.id,
  );
  const date = formatIsoDate(String(input.purchase.business_date));
  const paidNow = Number(input.purchase.paid_now);
  const method = input.purchase.paid_method;
  const methodLabel =
    method === 'cash'
      ? labels.cash
      : method === 'card'
        ? labels.card
        : method === 'bank_wallet'
          ? labels.bankWallet
          : '';
  const otherCharges = Number(input.purchase.other_charges);
  const balance = input.balance;
  const lines: A4Line[] = input.lines.map((line) => ({
    name: line.name,
    qty: formatItemCount(line.qtyMilli),
    rate: money(line.unitCost, shop),
    amount: money(line.lineTotal, shop),
    detail:
      line.returnedMilli > 0
        ? `${labels.returnedQty}: ${formatItemCount(line.returnedMilli)}`
        : undefined,
  }));
  if (input.returns.length > 0) {
    lines.push({ name: labels.returnsHeading, bold: true });
    for (const row of input.returns) {
      lines.push({
        name: [
          formatIsoDate(String(row.business_date)),
          String(row.reason ?? '').trim(),
        ]
          .filter(Boolean)
          .join(' · '),
        muted: true,
        detail: `${labels.moneyReceived}: ${money(Number(row.refund_received), shop)}`,
        amount: money(Number(row.total), shop),
      });
    }
  }
  const settlement: A4Detail[] = [];
  if (paidNow > 0)
    settlement.push({
      label: methodLabel
        ? `${labels.paidNow} · ${methodLabel}`
        : labels.paidNow,
      value: money(paidNow, shop),
    });
  settlement.push({
    label: balance < 0 ? labels.advanceWithSupplier : labels.youOweNow,
    value: money(Math.abs(balance), shop),
  });
  const note = String(input.purchase.note ?? '').trim();
  return {
    lang: ctx.lang,
    labels,
    ...effectiveShop(shop, ctx),
    title: labels.deliverySlipTitle,
    number: invoiceNo,
    date,
    detailsHeading: labels.details,
    party: {
      heading: labels.supplier,
      name: String(input.supplier.name),
      lines: [
        input.supplier.phone ? String(input.supplier.phone) : '',
        input.supplier.address ? String(input.supplier.address) : '',
      ].filter(Boolean),
    },
    details: [
      { label: labels.bill, value: invoiceNo },
      { label: labels.date, value: date },
      ...(methodLabel && paidNow > 0
        ? [{ label: labels.payment, value: methodLabel }]
        : []),
    ],
    showRate: true,
    showDiscount: false,
    showQty: true,
    lines,
    totals: [
      {
        label: labels.subtotal,
        value: money(Number(input.purchase.total) - otherCharges, shop),
      },
      ...(otherCharges !== 0
        ? [{ label: labels.otherCharges, value: money(otherCharges, shop) }]
        : []),
    ],
    totalLabel: labels.total,
    total: money(Number(input.purchase.total), shop),
    box: { heading: labels.payment, rows: settlement },
    words: ctx.amountWords
      ? amountInWords(Number(input.purchase.total), ctx.lang)
      : undefined,
    note: note ? `${labels.note}: ${note}` : undefined,
  };
}

export async function voidA4Document(
  db: BikriDb,
  saleId: string,
): Promise<A4Document | null> {
  const [voidRow, sale, shopInfo] = await Promise.all([
    db.sale_voids.where('sale_id').equals(saleId).first(),
    db.sales.get(saleId),
    receiptShop(db),
  ]);
  if (!voidRow || !sale) return null;
  const { shop, receiptLanguage } = shopInfo;
  const [ctx, customer, replacement, staff] = await Promise.all([
    context(db, receiptLanguage),
    sale.customer_id ? db.customers.get(String(sale.customer_id)) : undefined,
    voidRow.replacement_sale_id
      ? db.sales.get(String(voidRow.replacement_sale_id))
      : undefined,
    voidRow.staff_id ? db.staff.get(String(voidRow.staff_id)) : undefined,
  ]);
  const labels = ctx.labels;
  const notice = [
    `${labels.reason}: ${String(voidRow.reason)}`,
    replacement
      ? `${labels.replacementBill}: ${String(replacement.invoice_no)}`
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return {
    lang: ctx.lang,
    labels,
    ...effectiveShop(shop, ctx),
    title: labels.voidTitle,
    number: String(sale.invoice_no),
    date: formatReceiptDate(Number(voidRow.created_at), shop.timeZone),
    detailsHeading: labels.details,
    party: customer
      ? {
          heading: labels.billedTo,
          name: String(customer.name),
          lines: customer.phone ? [String(customer.phone)] : [],
        }
      : undefined,
    details: [
      { label: labels.originalBill, value: String(sale.invoice_no) },
      {
        label: labels.originalDate,
        value: formatReceiptDate(Number(sale.created_at), shop.timeZone),
      },
      {
        label: labels.date,
        value: formatReceiptDate(Number(voidRow.created_at), shop.timeZone),
      },
      ...(shop.showCashierOnReceipt === false
        ? []
        : [{ label: labels.cashier, value: staff ? String(staff.name) : '—' }]),
    ],
    showRate: false,
    showDiscount: false,
    lines: [],
    totals: [],
    totalLabel: '',
    total: '',
    notice,
    terms: undefined,
    poweredBy: POWERED_BY,
  };
}

/** Sample page for Settings → Printer → Test A4 invoice. */
export async function testA4Document(db: BikriDb): Promise<A4Document> {
  const { shop } = await receiptShop(db);
  const ctx = await context(db);
  const labels = ctx.labels;
  const amount = (paisa: number) => money(paisa, shop);
  const subtotal = 4_000_000;
  return {
    lang: ctx.lang,
    labels,
    ...effectiveShop(shop, ctx),
    title: labels.invoiceTitle,
    number: 'TEST-0001',
    date: formatReceiptDate(Date.now(), shop.timeZone),
    detailsHeading: labels.invoiceDetails,
    party: {
      heading: labels.billedTo,
      name: 'Test customer',
      lines: ['0300 0000000', 'Test address, Lahore'],
    },
    details: [
      { label: labels.bill, value: 'TEST-0001' },
      {
        label: labels.date,
        value: formatReceiptDate(Date.now(), shop.timeZone),
      },
      ...(shop.showCashierOnReceipt === false
        ? []
        : [{ label: labels.cashier, value: 'Test' }]),
      ...(shop.showPaymentDetails === false
        ? []
        : [{ label: labels.payment, value: labels.cash }]),
    ],
    showRate: true,
    showDiscount: true,
    lines: [
      {
        name: 'Test item',
        qty: '1',
        rate: amount(4_000_000),
        amount: amount(4_000_000),
        detail: labels.warrantyUntil.replace('{date}', '01-01-2099'),
      },
    ],
    totals: [{ label: labels.subtotal, value: amount(subtotal) }],
    totalLabel: labels.total,
    total: amount(subtotal),
    ...(shop.showPaymentDetails === false
      ? {}
      : {
          box: {
            heading: labels.payment,
            rows: [{ label: labels.cash, value: amount(subtotal) }],
          },
        }),
    words: ctx.amountWords ? amountInWords(subtotal, ctx.lang) : undefined,
    terms: shop.receiptFooter.trim() || undefined,
    poweredBy: POWERED_BY,
  };
}

/** Option B A4 Z-report (internal document; no Powered by line). */
export async function dayCloseA4Document(
  db: BikriDb,
  dayCloseId: string,
): Promise<A4Document | null> {
  const input = await loadDayCloseReceipt(db, dayCloseId);
  if (!input) return null;
  const ctx = await context(db);
  const day = { ...englishDayCloseLabels, ...(input.labels ?? {}) };
  const labels = { ...ctx.labels, item: ctx.labels.line };
  const amount = (paisa: number) => money(paisa, input.shop);
  const rows: { label: string; value: number }[] = [
    { label: day.opening, value: input.openingCash },
    { label: day.cashSales, value: input.cashSales },
    { label: day.udhaarIn, value: input.udhaarCashIn },
    { label: day.payIns, value: input.payIns },
    { label: day.supplierIn, value: input.supplierCashIn },
    { label: day.cashRefunds, value: -input.cashRefunds },
    { label: day.cashExpenses, value: -input.cashExpenses },
    { label: day.supplierOut, value: -input.supplierCashOut },
    { label: day.payOuts, value: -input.payOuts },
  ];
  const denominations = Object.entries(input.denominations ?? {})
    .map(([value, count]) => [Number(value), Number(count)] as const)
    .filter(([value, count]) => value > 0 && count > 0)
    .sort((a, b) => b[0] - a[0]);
  return {
    lang: ctx.lang,
    labels,
    ...effectiveShop(input.shop, ctx),
    title: day.title,
    number: input.deviceName,
    date: formatReceiptDate(input.periodEnd, input.shop.timeZone),
    detailsHeading: ctx.labels.details,
    details: [
      { label: day.device, value: input.deviceName },
      {
        label: day.from,
        value: formatReceiptDate(input.periodStart, input.shop.timeZone),
      },
      {
        label: day.to,
        value: formatReceiptDate(input.periodEnd, input.shop.timeZone),
      },
      { label: day.closedBy, value: input.staffName ?? '—' },
    ],
    showRate: false,
    showDiscount: false,
    showQty: false,
    lines: [
      ...rows.map((row) => ({
        name: row.label,
        amount: amount(row.value),
      })),
      ...denominations.map(([value, count]) => ({
        name: `${day.denominations} · ${amount(value * 100)} × ${count}`,
        amount: amount(value * count * 100),
        muted: true,
      })),
    ],
    totals: [
      { label: day.expected, value: amount(input.expectedCash) },
      { label: day.counted, value: amount(input.countedCash) },
      { label: day.difference, value: amount(input.difference), strong: true },
    ],
    totalLabel: day.counted,
    total: amount(input.countedCash),
    box: {
      heading: ctx.labels.payment,
      rows: [
        { label: day.card, value: amount(input.cardTotal) },
        { label: day.bank, value: amount(input.bankTotal) },
        { label: day.udhaarGiven, value: amount(input.udhaarGiven) },
        { label: day.bills, value: String(input.bills) },
        { label: day.refunds, value: String(input.refunds) },
      ],
      note: input.note.trim() ? `${day.note}: ${input.note.trim()}` : undefined,
    },
    poweredBy: undefined,
  };
}
