/** Refund receipt data and print job (screens/11). Loaded with the back-office screens. */
import type { BikriDb, SyncedRow } from '@bikri/db';
import {
  type ReceiptLabels,
  type RefundLine,
  type RefundReceipt,
  receiptLabelsFor,
} from '@bikri/printer';
import { customerBalance } from './customers.ts';
import { queuePrintJob } from './printJobs.ts';
import { receiptShop } from './receipt.ts';

/** Everything a refund receipt prints (screens/11), read from this shop's local database. */
export async function loadRefundReceipt(
  db: BikriDb,
  refundId: string,
): Promise<(RefundReceipt & { labels?: Partial<ReceiptLabels> }) | null> {
  const refund = await db.refunds.get(refundId);
  if (!refund) return null;
  const sale = await db.sales.get(String(refund.sale_id));
  if (!sale) return null;
  const { shop, receiptLanguage } = await receiptShop(db);
  const rows = await db.refund_lines
    .where('refund_id')
    .equals(refundId)
    .toArray();
  const saleLines = new Map(
    (await db.sale_lines.bulkGet(rows.map((r) => String(r.sale_line_id))))
      .filter((l): l is SyncedRow => l !== undefined)
      .map((l) => [l.id, l]),
  );
  const ordered = [...rows].sort((a, b) => {
    const left = saleLines.get(String(a.sale_line_id));
    const right = saleLines.get(String(b.sale_line_id));
    return Number(left?.line_no ?? 0) - Number(right?.line_no ?? 0);
  });
  const receiptLines: RefundLine[] = [];
  const bundlesSeen = new Set<string>();
  for (const row of ordered) {
    const saleLine = saleLines.get(String(row.sale_line_id));
    if (!saleLine) {
      receiptLines.push({
        name: '',
        qtyMilli: Number(row.qty_milli),
        amount: Number(row.amount),
      });
      continue;
    }
    if (saleLine.bundle_group) {
      const group = String(saleLine.bundle_group);
      if (bundlesSeen.has(group)) continue;
      bundlesSeen.add(group);
      const components = ordered
        .map((candidate) => saleLines.get(String(candidate.sale_line_id)))
        .filter(
          (line): line is SyncedRow =>
            line !== undefined && String(line.bundle_group) === group,
        );
      const perBundle = Number(
        components[0]?.bundle_component_qty_milli ?? 1000,
      );
      const quantity = Math.floor(
        Number(row.qty_milli) / Math.max(1, perBundle),
      );
      const bundlePrice =
        saleLine.bundle_price === null || saleLine.bundle_price === undefined
          ? undefined
          : Number(saleLine.bundle_price) -
            Number(saleLine.bundle_discount ?? 0);
      receiptLines.push({
        name: String(saleLine.bundle_name ?? ''),
        qtyMilli: Number(row.qty_milli),
        unitPrice: bundlePrice,
        amount: ordered
          .filter(
            (candidate) =>
              String(
                saleLines.get(String(candidate.sale_line_id))?.bundle_group ??
                  '',
              ) === group,
          )
          .reduce((sum, candidate) => sum + Number(candidate.amount), 0),
        bundle: {
          name: String(saleLine.bundle_name ?? ''),
          quantity,
          components: components.map((line) => ({
            name: String(line.name_snapshot ?? ''),
            qtyMilli: Number(
              ordered.find((candidate) => candidate.sale_line_id === line.id)
                ?.qty_milli ?? 0,
            ),
          })),
        },
      });
      continue;
    }
    receiptLines.push({
      name: String(saleLine.name_snapshot ?? ''),
      qtyMilli: Number(row.qty_milli),
      unitPrice: Number(saleLine.unit_price ?? 0),
      amount: Number(row.amount),
    });
  }
  const staff = refund.staff_id
    ? await db.staff.get(String(refund.staff_id))
    : undefined;
  const customerId = sale.customer_id ? String(sale.customer_id) : null;
  const customer = customerId ? await db.customers.get(customerId) : undefined;
  const udhaar = Number(refund.udhaar_part ?? 0);
  return {
    shop,
    staffName: staff ? String(staff.name) : null,
    customerName: customer ? String(customer.name) : null,
    originalInvoiceNo: String(sale.invoice_no),
    originalCreatedAt: Number(sale.created_at),
    refundCreatedAt: Number(refund.created_at),
    lines: receiptLines,
    exactAmount: Number(refund.exact_amount ?? 0),
    rounding: Number(refund.rounding ?? 0),
    amount: Number(refund.amount ?? 0),
    method: (refund.method as RefundReceipt['method']) ?? null,
    udhaarPart: udhaar,
    khataBalancePaisa:
      udhaar > 0 && customerId ? await customerBalance(db, customerId) : null,
    reason: String(refund.reason),
    labels: receiptLabelsFor(receiptLanguage),
  };
}

/** Queues the refund receipt printed after a refund (screens/11). */
export async function queueRefundPrint(
  db: BikriDb,
  refundId: string,
  options: { now?: number; reprint?: boolean } = {},
): Promise<string> {
  return queuePrintJob(
    db,
    {
      refund_id: refundId,
      kind: 'refund',
      reprint: options.reprint === true,
    },
    options.now,
  );
}
