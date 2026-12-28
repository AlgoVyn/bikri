/**
 * Receipt data for Sale complete (screens/07, T-018): the printer package's input built from
 * local rows, reprint jobs, and the WhatsApp share text/link (REQ-B04).
 */
import { businessDate, saleLineFinal } from '@bikri/core';
import type { BikriDb, SyncedRow } from '@bikri/db';
import {
  formatIsoDate,
  formatItemCount,
  formatReceiptDate,
  formatReceiptMoney,
  type ReceiptPayment,
  receiptLabelsFor,
  type SaleReceiptInput,
} from '@bikri/printer';
import { customerBalance } from './customers.ts';
import { receiptShop } from './printerConfig.ts';
import { auditLog, writeAction, writeScope } from './write.ts';

export type { PrinterKv, ReceiptPaper } from './printerConfig.ts';
export {
  hasConfiguredPrinter,
  printerKind,
  receiptPaper,
  receiptShop,
  resolveReceiptLanguage,
  savedCommercialLines,
  waLink,
  waNumber,
} from './printerConfig.ts';
export {
  latestSaleJob,
  queueSalePrint,
  salePrintState,
} from './printJobs.ts';

const PAY_METHODS = new Set(['cash', 'card', 'bank_wallet']);

/** Everything the sale receipt prints, read from this shop's local database. */
export async function loadSaleReceipt(
  db: BikriDb,
  saleId: string,
  options: { reprint?: boolean } = {},
): Promise<(SaleReceiptInput & { receiptLanguage?: 'ur' | 'en' }) | null> {
  const sale = await db.sales.get(saleId);
  if (!sale) return null;
  const { shop, receiptLanguage } = await receiptShop(db);
  const lines = await db.sale_lines
    .where('sale_id')
    .equals(saleId)
    .sortBy('line_no');
  const payments = (await db.payments.where('sale_id').equals(saleId).toArray())
    .filter((p) => p.direction === 'in' && PAY_METHODS.has(String(p.method)))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const staff = sale.staff_id
    ? await db.staff.get(String(sale.staff_id))
    : undefined;
  const customerId = sale.customer_id ? String(sale.customer_id) : null;
  const customer = customerId ? await db.customers.get(customerId) : undefined;
  const udhaar = Number(sale.udhaar_amount ?? 0);
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const groupDiscounts = new Set<string>();
  let computedBundleDiscount = 0;
  for (const line of lines) {
    if (!line.bundle_group || groupDiscounts.has(String(line.bundle_group)))
      continue;
    groupDiscounts.add(String(line.bundle_group));
    computedBundleDiscount +=
      Number(line.bundle_discount ?? 0) * Number(line.bundle_qty ?? 0);
  }
  const saleBundleDiscount = Number(sale.bundle_discount_total ?? 0);
  return {
    shop,
    receiptLanguage:
      receiptLanguage === 'ur' ? ('ur' as const) : ('en' as const),
    sale: {
      id: saleId,
      invoiceNo: String(sale.invoice_no),
      createdAt: Number(sale.created_at),
      businessDate: String(sale.business_date),
      late:
        businessDate(Number(sale.created_at), shop.timeZone) !==
        String(sale.business_date),
      itemsQtyMilli: Number(sale.items_qty_milli ?? 0),
      itemDiscountTotal: Number(sale.item_discount_total ?? 0),
      bundleDiscount:
        saleBundleDiscount > 0 ? saleBundleDiscount : computedBundleDiscount,
      subtotal: Number(sale.subtotal ?? 0),
      billDiscount: Number(sale.bill_discount ?? 0),
      taxRateBp: Number(sale.tax_rate_bp ?? 0),
      tax: Number(sale.tax ?? 0),
      taxInclusive: sale.tax_inclusive === 1,
      rounding: Number(sale.rounding ?? 0),
      total: Number(sale.total ?? 0),
      udhaarAmount: udhaar,
      cashTendered: Number(sale.cash_tendered ?? 0),
      changeGiven: Number(sale.change_given ?? 0),
      customerName: customer ? String(customer.name) : null,
      khataBalancePaisa:
        udhaar > 0 && customerId ? await customerBalance(db, customerId) : null,
      note: String(sale.note ?? ''),
      reprint: options.reprint === true,
    },
    lines: lines.map((l: SyncedRow) => ({
      name: String(l.name_snapshot),
      qtyMilli: Number(l.qty_milli),
      unitPrice: Number(l.unit_price),
      discount: Number(l.discount ?? 0),
      net: Number(l.net),
      final: saleLineFinal(
        {
          net: Number(l.net),
          bill_discount_alloc: Number(l.bill_discount_alloc ?? 0),
          tax_alloc: Number(l.tax_alloc ?? 0),
          rounding_alloc: Number(l.rounding_alloc ?? 0),
        },
        sale.tax_inclusive === 1,
      ),
      warrantyUntil: l.warranty_until ? String(l.warranty_until) : null,
      bundleGroup: l.bundle_group ? String(l.bundle_group) : null,
      bundleName: l.bundle_name ? String(l.bundle_name) : null,
      bundleQty: l.bundle_qty ? Number(l.bundle_qty) : null,
      bundlePrice:
        l.bundle_price !== null && l.bundle_price !== undefined
          ? Number(l.bundle_price) - Number(l.bundle_discount ?? 0)
          : null,
    })),
    payments: payments.map(
      (p): ReceiptPayment => ({
        method: p.method as ReceiptPayment['method'],
        amount: Number(p.amount),
        reference:
          [text(p.note), text(p.reference)].filter(Boolean).join(' ') ||
          undefined,
      }),
    ),
    staffName: staff ? String(staff.name) : null,
    // Urdu receipts get Urdu labels (the whole receipt is rasterised, 06 §6).
    labels: receiptLabelsFor(receiptLanguage),
  };
}

/** Short plain-text bill for the WhatsApp message (the PNG carries the full layout). */
export function receiptShareText(input: SaleReceiptInput): string {
  const { shop, sale } = input;
  const money = (p: number) => formatReceiptMoney(p, shop.numberGrouping);
  const labels = input.labels ?? receiptLabelsFor('en');
  const items: string[] = [];
  // Merge a bundle's components even when another line sits between them; the
  // old contiguous-only loop printed the bundle header twice.
  const renderedGroups = new Set<string>();
  for (const line of input.lines) {
    if (line.bundleGroup) {
      if (renderedGroups.has(line.bundleGroup)) {
        continue;
      }
      renderedGroups.add(line.bundleGroup);
      const group = input.lines.filter(
        (candidate) => candidate.bundleGroup === line.bundleGroup,
      );
      const bundleQty = line.bundleQty ?? group[0]?.bundleQty ?? 1;
      // Ordinary lines show the post-discount/tax `final`; the bundle header must
      // match instead of quoting the pre-discount bundle price.
      const bundleTotal = group.reduce(
        (sum, component) => sum + (component.final ?? component.net),
        0,
      );
      items.push(
        `${line.bundleName?.trim() || labels.bundle || 'Bundle'} × ${bundleQty}  ${money(bundleTotal)}`,
      );
      // Component prices are an internal allocation (D-229); the message shows names and
      // quantities only, like the receipt picture.
      if (shop.showBundleItems !== false) {
        for (const component of group)
          items.push(
            `  ${component.name} × ${formatItemCount(component.qtyMilli)}`,
          );
      }
      continue;
    }
    items.push(
      `${line.name} × ${formatItemCount(line.qtyMilli)}  ${money(line.final ?? line.net)}`,
    );
  }
  const rows = [
    ...(shop.showShopName === false ? [] : [shop.name]),
    `${labels.bill} ${sale.invoiceNo} · ${
      sale.late
        ? formatIsoDate(sale.businessDate)
        : formatReceiptDate(sale.createdAt, shop.timeZone)
    }`,
    ...items,
    `${labels.total} ${money(sale.total)}`,
  ];
  if (sale.udhaarAmount > 0) {
    rows.push(`${labels.udhaar} ${money(sale.udhaarAmount)}`);
    if (sale.khataBalancePaisa !== null)
      rows.push(`${labels.khataBalance} ${money(sale.khataBalancePaisa)}`);
  }
  const remark = sale.note?.trim() ?? '';
  if (remark.length > 0) rows.push(`${labels.note}: ${remark}`);
  if (shop.receiptFooter.trim()) rows.push(shop.receiptFooter.trim());
  return rows.join('\n');
}

/** F9 "Open drawer" is audited (06 §7, permission `drawer.open`). */
export async function logDrawerOpen(
  db: BikriDb,
  ctx: { device_id: string; staff_id: string | null },
  now = Date.now(),
): Promise<void> {
  await writeAction(
    db,
    (w) =>
      auditLog(w, {
        action: 'drawer_open',
        entity: 'device',
        entity_id: ctx.device_id,
        before_json: null,
        after_json: null,
        device_id: ctx.device_id,
        staff_id: ctx.staff_id,
        created_at: now,
      }),
    { now, actor: ctx.staff_id, tables: writeScope('audit_log') },
  );
}
