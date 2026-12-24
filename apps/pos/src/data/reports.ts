import {
  computeDayClose,
  lineRevenue as coreLineRevenue,
  mulDivRound,
  recordedRefundAllocation,
  refundedCost,
  refundedRevenue,
} from '@bikri/core';
import type { BikriDb, SyncedRow } from '@bikri/db';
import { byIds, rowsAnyOfChunked } from './bulk.ts';
import { readDataRevision } from './exportRevision.ts';

/** Business-date range (inclusive), optionally one device (07 §9). */
export type ReportRange = { from: string; to: string; deviceId?: string };

export type Summary = {
  sold: number;
  grossSold: number;
  refunded: number;
  refundCount: number;
  /** Recorded refund quantity above the sold quantity (milli-units), shown separately. */
  refundExcessMilli: number;
  bills: number;
  creditBills: number;
  grossProfit: number;
  udhaarGiven: number;
  udhaarReceived: number;
};

const n = (v: unknown) => Number(v ?? 0);

/** 07 §1: profit uses revenue ex-tax and ex-rounding. */
export function lineRevenue(line: SyncedRow, taxInclusive: boolean): number {
  return coreLineRevenue(
    n(line.net),
    n(line.bill_discount_alloc),
    n(line.tax_alloc),
    taxInclusive,
  );
}

function inRange(row: SyncedRow, range: ReportRange): boolean {
  const date = String(row.business_date);
  if (date < range.from || date > range.to) return false;
  return range.deviceId === undefined || row.device_id === range.deviceId;
}

const rowsForIds = rowsAnyOfChunked;

/** Sold, bills, gross profit and udhaar figures for a range (07 §9). Refunds count on their own date. */
export async function summary(
  db: BikriDb,
  range: ReportRange,
): Promise<Summary> {
  const sales = (
    await db.sales
      .where('business_date')
      .between(range.from, range.to, true, true)
      .toArray()
  ).filter((s) => inRange(s, range) && s.status !== 'void');
  const refunds = (
    await db.refunds
      .where('business_date')
      .between(range.from, range.to, true, true)
      .toArray()
  ).filter((r) => inRange(r, range));
  const out: Summary = {
    sold: 0,
    grossSold: 0,
    refunded: 0,
    refundCount: 0,
    refundExcessMilli: 0,
    bills: sales.length,
    creditBills: 0,
    grossProfit: 0,
    udhaarGiven: 0,
    udhaarReceived: 0,
  };
  const saleById = new Map(sales.map((sale) => [String(sale.id), sale]));
  // A sale line carries its sale's business date (D-228), so a range summary reads
  // only the lines of the selected days instead of every line the shop ever wrote.
  const saleLines = (
    await db.sale_lines
      .where('business_date')
      .between(range.from, range.to, true, true)
      .toArray()
  ).filter((line) => saleById.has(String(line.sale_id)));
  for (const sale of sales) {
    out.sold += n(sale.total);
    out.grossSold += n(sale.total);
    out.udhaarGiven += n(sale.udhaar_amount);
    // Credit bills are activity: a bill that used udhaar today remains counted if it
    // is refunded later today. The two money figures above stay net of refunds.
    if (n(sale.udhaar_amount) > 0) out.creditBills += 1;
  }
  for (const line of saleLines) {
    const sale = saleById.get(String(line.sale_id));
    if (!sale) continue;
    out.grossProfit +=
      lineRevenue(line, sale.tax_inclusive === 1) -
      mulDivRound(n(line.qty_milli), n(line.unit_cost_snapshot), 1000);
  }
  if (refunds.length > 0) {
    const refundById = new Map(
      refunds.map((refund) => [String(refund.id), refund]),
    );
    const refundLines = await rowsForIds(db.refund_lines, 'refund_id', [
      ...refundById.keys(),
    ]);
    const touchedLineIds = [
      ...new Set(refundLines.map((line) => String(line.sale_line_id))),
    ];
    const originalLines = await byIds<SyncedRow>(db.sale_lines, touchedLineIds);
    const originalSales = await byIds<SyncedRow>(
      db.sales,
      [
        ...new Set(
          [...originalLines.values()].map((line) => String(line.sale_id)),
        ),
      ].filter((id) => !saleById.has(id)),
    );
    // Every refund of a touched line, including refunds outside this range, decides the
    // cumulative quantity each refund returns (07 §6).
    const allLineRefunds = await rowsForIds(
      db.refund_lines,
      'sale_line_id',
      touchedLineIds,
    );
    const previousByRefundLine = new Map<string, number>();
    const byLine = new Map<string, SyncedRow[]>();
    for (const line of allLineRefunds) {
      const key = String(line.sale_line_id);
      const list = byLine.get(key) ?? [];
      list.push(line);
      byLine.set(key, list);
    }
    for (const list of byLine.values()) {
      list.sort(
        (a, b) =>
          n(a.created_at) - n(b.created_at) ||
          String(a.id).localeCompare(String(b.id)),
      );
      let previous = 0;
      for (const line of list) {
        previousByRefundLine.set(String(line.id), previous);
        previous += n(line.qty_milli);
      }
    }
    for (const refund of refunds) {
      const amount = n(refund.amount) + n(refund.udhaar_part);
      out.sold -= amount;
      out.refunded += amount;
      out.refundCount += 1;
      out.udhaarGiven -= n(refund.udhaar_part);
    }
    for (const rl of refundLines) {
      const line = originalLines.get(String(rl.sale_line_id));
      if (!line) continue;
      const sale =
        saleById.get(String(line.sale_id)) ??
        originalSales.get(String(line.sale_id));
      const prev = previousByRefundLine.get(String(rl.id)) ?? 0;
      const q = n(rl.qty_milli);
      const allocation = recordedRefundAllocation(n(line.qty_milli), prev, q);
      out.refundExcessMilli += allocation.excessMilli;
      if (allocation.allocatedMilli > 0) {
        out.grossProfit -=
          refundedRevenue(
            lineRevenue(line, sale?.tax_inclusive === 1),
            n(line.qty_milli),
            allocation.startMilli,
            allocation.allocatedMilli,
          ) -
          refundedCost(
            n(line.unit_cost_snapshot),
            allocation.startMilli,
            allocation.allocatedMilli,
          );
      }
    }
  }
  const received = await db.payments
    .where('business_date')
    .between(range.from, range.to, true, true)
    .toArray();
  for (const p of received) {
    if (
      inRange(p, range) &&
      p.purpose === 'customer_payment' &&
      p.direction === 'in'
    )
      out.udhaarReceived += n(p.amount);
  }
  return out;
}

type ExpectedCashCacheEntry = {
  start: number;
  end: number;
  value: number;
};
const CASH_CACHE_LIMIT = 8;
const expectedCashCache = new WeakMap<
  BikriDb,
  Map<string, ExpectedCashCacheEntry>
>();

async function hasDeviceRowsBetween(
  db: BikriDb,
  deviceId: string,
  fromExclusive: number,
  toInclusive: number,
): Promise<boolean> {
  const tables = [db.payments, db.cash_moves, db.expenses];
  const found = await Promise.all(
    tables.map((table) =>
      table
        .where('[device_id+created_at]')
        .between(
          [deviceId, fromExclusive],
          [deviceId, toInclusive],
          false,
          true,
        )
        .limit(1)
        .first(),
    ),
  );
  return found.some((row) => row !== undefined);
}

/** Expected cash in this device's drawer since its last close (07 §8). */
export async function expectedCash(
  db: BikriDb,
  deviceId: string,
  now = Date.now(),
): Promise<number> {
  const last = await db.day_closes
    .where('[device_id+period_end]')
    .between([deviceId, 0], [deviceId, Number.MAX_SAFE_INTEGER])
    .last();
  const revision = await readDataRevision(db);
  const cacheKey = `${deviceId}\u0000${String(last?.id ?? '')}\u0000${String(last?.period_end ?? '')}\u0000${revision}`;
  const cache = expectedCashCache.get(db);
  const device = last ? undefined : await db.devices.get(deviceId);
  const start = last ? n(last.period_end) : n(device?.created_at);
  // A backwards clock correction can leave the last close after `now`; include it so
  // the drawer calculation starts from the real latest close instead of double-counting.
  const end = Math.max(now, start);
  const cached = cache?.get(cacheKey);
  if (cached !== undefined && cached.start === start) {
    if (cached.end === end) return cached.value;
    // Reuse only when no cash source row lies between the cached end and this one.
    // This keeps future-dated rows (clock skew/pulls) and backwards clock corrections
    // correct without rescanning the whole drawer period on every minute refresh.
    if (
      !(await hasDeviceRowsBetween(
        db,
        deviceId,
        Math.min(cached.end, end),
        Math.max(cached.end, end),
      ))
    ) {
      cached.end = end;
      return cached.value;
    }
  }
  const since = <T extends SyncedRow>(rows: T[]) =>
    rows.filter((r) => n(r.created_at) > start && n(r.created_at) <= end);
  const payments = since(
    await db.payments
      .where('[device_id+created_at]')
      .between([deviceId, start], [deviceId, end], false, true)
      .toArray(),
  ).filter((p) => p.method === 'cash');
  const sum = (rows: SyncedRow[]) => rows.reduce((s, r) => s + n(r.amount), 0);
  const pick = (direction: string, purposes: string[]) =>
    sum(
      payments.filter(
        (p) =>
          p.direction === direction && purposes.includes(String(p.purpose)),
      ),
    );
  const moves = since(
    await db.cash_moves
      .where('[device_id+created_at]')
      .between([deviceId, start], [deviceId, end], false, true)
      .toArray(),
  );
  const expenses = since(
    await db.expenses
      .where('[device_id+created_at]')
      .between([deviceId, start], [deviceId, end], false, true)
      .toArray(),
  ).filter((e) => e.method === 'cash');
  const value = computeDayClose({
    opening_cash: last ? n(last.counted_cash) : 0,
    cash_sales: pick('in', ['sale']),
    udhaar_cash_in: pick('in', ['customer_payment']),
    pay_ins: sum(moves.filter((m) => m.kind === 'pay_in')),
    supplier_cash_in: pick('in', ['supplier_refund']),
    cash_refunds: pick('out', ['refund', 'void']),
    cash_expenses:
      sum(expenses.filter((e) => !e.reverses_id)) -
      sum(expenses.filter((e) => e.reverses_id)),
    supplier_cash_out: pick('out', ['supplier_payment', 'purchase_paid_now']),
    pay_outs: sum(moves.filter((m) => m.kind === 'pay_out')),
    counted_cash: 0,
  }).expected_cash;
  let target = cache;
  if (target === undefined) {
    target = new Map();
    expectedCashCache.set(db, target);
  } else if (target.size >= CASH_CACHE_LIMIT) {
    target.clear();
  }
  target.set(cacheKey, { start, end, value });
  return value;
}
