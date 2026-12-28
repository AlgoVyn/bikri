/**
 * Local daily report cache (screens/16 AC 5).
 *
 * A 90-day report over 20k bills otherwise re-reads every sale, line, payment, refund and
 * expense row for the range on each open (~3–4 s). Keep one small KV row per business
 * date with per-device totals; summary reports then read 90 tiny rows. The cache is
 * derived local data: writes/pulls invalidate the affected days in the same transaction,
 * and an epoch in `kv` prevents a slow report computation from writing stale rows after
 * a concurrent sale or pull.
 */
import {
  addDays,
  isTimeZone,
  mulDivRound,
  recordedRefundAllocation,
  refundedCost,
  refundedRevenue,
  refundedTax,
} from '@bikri/core';
import type { BikriDb, SyncedRow } from '@bikri/db';
import type { Table } from 'dexie';
import { byIds, rowsAnyOfChunked } from './bulk.ts';
import {
  REPORT_CACHE_EPOCH_KEY,
  reportDate,
  reportDayKey,
} from './reportCacheKeys.ts';
import { lineRevenue } from './saleShared.ts';

export const REPORT_CACHE_VERSION = 3;

export type ReportDayMix = {
  cash: number;
  card: number;
  bank_wallet: number;
  udhaar: number;
};

export type ReportDayTotals = {
  grossSold: number;
  sold: number;
  bills: number;
  tax: number;
  udhaarGiven: number;
  udhaarReceived: number;
  grossProfit: number;
  revenue: number;
  refunded: number;
  refundCount: number;
  refundExcessMilli: number;
  expenses: number;
  mix: ReportDayMix;
  /** All rows on this business date bucketed by local recording hour (multi-day ranges). */
  hourlySold: number[];
  hourlyBills: number[];
  /** Rows recorded on the business date itself (single-day chart semantics). */
  dayHourlySold: number[];
  dayHourlyBills: number[];
};

export type ReportDayCache = {
  version: number;
  timeZone: string;
  byDevice: Record<string, ReportDayTotals>;
};

const n = (value: unknown): number => Number(value ?? 0);

function emptyMix(): ReportDayMix {
  return { cash: 0, card: 0, bank_wallet: 0, udhaar: 0 };
}

function addMix(target: ReportDayMix, method: string, amount: number): void {
  if (method === 'cash' || method === 'card' || method === 'bank_wallet')
    target[method] += amount;
}

function emptyTotals(): ReportDayTotals {
  return {
    grossSold: 0,
    sold: 0,
    bills: 0,
    tax: 0,
    udhaarGiven: 0,
    udhaarReceived: 0,
    grossProfit: 0,
    revenue: 0,
    refunded: 0,
    refundCount: 0,
    refundExcessMilli: 0,
    expenses: 0,
    mix: emptyMix(),
    hourlySold: Array.from({ length: 24 }, () => 0),
    hourlyBills: Array.from({ length: 24 }, () => 0),
    dayHourlySold: Array.from({ length: 24 }, () => 0),
    dayHourlyBills: Array.from({ length: 24 }, () => 0),
  };
}

function compareLedger(a: SyncedRow, b: SyncedRow): number {
  return (
    n(a.created_at) - n(b.created_at) ||
    String(a.id).localeCompare(String(b.id))
  );
}

/** Bound each missing-day scan so a long cold range never loads its whole history at once. */
export const REPORT_RUN_MAX_DAYS = 14;

/** Split sorted dates into bounded consecutive runs (calendar gaps also start a run). */
export function dateRuns(dates: readonly string[]): string[][] {
  const runs: string[][] = [];
  let current: string[] = [];
  let previous = '';
  for (const date of dates) {
    if (
      previous !== '' &&
      (addDays(previous, 1) !== date || current.length >= REPORT_RUN_MAX_DAYS)
    ) {
      runs.push(current);
      current = [];
    }
    current.push(date);
    previous = date;
  }
  runs.push(current);
  return runs;
}

export type ReportDayRun = {
  dates: readonly string[];
  sales: readonly SyncedRow[];
  saleLines: readonly SyncedRow[];
  refunds: readonly SyncedRow[];
  refundLines: readonly SyncedRow[];
  relatedRefundLines: readonly SyncedRow[];
  originalLines: ReadonlyMap<string, SyncedRow>;
  originalSales: ReadonlyMap<string, SyncedRow>;
};

export type EnsureReportDaysOptions = {
  /** Receives each bounded missing-day read so a detail can share its scan. */
  onRun?: (run: ReportDayRun) => void;
};

async function computeReportRun(
  db: BikriDb,
  dates: readonly string[],
  timeZone: string,
  onRun?: (run: ReportDayRun) => void,
): Promise<Map<string, ReportDayCache>> {
  const from = dates[0] as string;
  const to = dates[dates.length - 1] as string;
  const wanted = new Set(dates);
  const entries = new Map<string, ReportDayCache>();
  const totalsFor = (date: unknown, deviceId: string): ReportDayTotals => {
    const key = String(date);
    let entry = entries.get(key);
    if (entry === undefined) {
      entry = { version: REPORT_CACHE_VERSION, timeZone, byDevice: {} };
      entries.set(key, entry);
    }
    const existing = entry.byDevice[deviceId];
    if (existing !== undefined) return existing;
    const created = emptyTotals();
    entry.byDevice[deviceId] = created;
    return created;
  };
  const hourFormat = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    hour12: false,
    timeZone,
  });
  const dayFormat = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  });
  const addHour = (
    totals: ReportDayTotals,
    at: unknown,
    business: unknown,
    sold: number,
    bills: number,
  ) => {
    const hour = Number(hourFormat.format(n(at))) % 24;
    const soldDelta = totals.hourlySold[hour] ?? 0;
    const billsDelta = totals.hourlyBills[hour] ?? 0;
    totals.hourlySold[hour] = soldDelta + sold;
    totals.hourlyBills[hour] = billsDelta + bills;
    if (dayFormat.format(n(at)) !== String(business)) return;
    const daySoldDelta = totals.dayHourlySold[hour] ?? 0;
    const dayBillsDelta = totals.dayHourlyBills[hour] ?? 0;
    totals.dayHourlySold[hour] = daySoldDelta + sold;
    totals.dayHourlyBills[hour] = dayBillsDelta + bills;
  };

  // Start independent index reads together, but finish this bounded window
  // before fetching another. Do not keep a transaction open during aggregation.
  const read = (table: Table<SyncedRow, string>) =>
    table.where('business_date').between(from, to, true, true).toArray();
  const [saleRows, saleLines, refundRows, payments, expenses] =
    await Promise.all([
      read(db.sales),
      read(db.sale_lines),
      read(db.refunds),
      read(db.payments),
      read(db.expenses),
    ]);
  const sales = saleRows.filter(
    (sale) => wanted.has(String(sale.business_date)) && sale.status !== 'void',
  );
  const saleById = new Map(sales.map((sale) => [String(sale.id), sale]));
  for (const sale of sales) {
    const date = String(sale.business_date);
    const totals = totalsFor(date, String(sale.device_id));
    const total = n(sale.total);
    totals.grossSold += total;
    totals.sold += total;
    totals.bills += 1;
    totals.tax += n(sale.tax);
    const udhaar = n(sale.udhaar_amount);
    totals.udhaarGiven += udhaar;
    totals.mix.udhaar += udhaar;
    addHour(totals, sale.created_at, sale.business_date, total, 1);
  }

  for (const line of saleLines) {
    const sale = saleById.get(String(line.sale_id));
    if (!sale) continue;
    const totals = totalsFor(sale.business_date, String(sale.device_id));
    const lineRevenueValue = lineRevenue(line, sale.tax_inclusive === 1);
    const lineCost = mulDivRound(
      n(line.qty_milli),
      n(line.unit_cost_snapshot),
      1000,
    );
    totals.grossProfit += lineRevenueValue - lineCost;
    totals.revenue += lineRevenueValue;
  }

  const refunds = refundRows.filter((refund) =>
    wanted.has(String(refund.business_date)),
  );
  let refundLines: SyncedRow[] = [];
  let relatedRefundLines: SyncedRow[] = [];
  let originalLines = new Map<string, SyncedRow>();
  let originalSales = new Map<string, SyncedRow>();
  if (refunds.length > 0) {
    const refundById = new Map(
      refunds.map((refund) => [String(refund.id), refund]),
    );
    const refundIds = new Set(refundById.keys());
    refundLines = (await read(db.refund_lines)).filter((line) =>
      refundIds.has(String(line.refund_id)),
    );
    const touchedLineIds = [
      ...new Set(refundLines.map((line) => String(line.sale_line_id))),
    ];
    relatedRefundLines = await rowsAnyOfChunked(
      db.refund_lines,
      'sale_line_id',
      touchedLineIds,
    );
    originalLines = await byIds(db.sale_lines, touchedLineIds);
    const originalSaleIds = [
      ...new Set(
        [...originalLines.values()].map((line) => String(line.sale_id)),
      ),
    ].filter((id) => !saleById.has(id));
    originalSales = await byIds(db.sales, originalSaleIds);

    for (const refund of refunds) {
      const totals = totalsFor(refund.business_date, String(refund.device_id));
      const money = n(refund.amount);
      const khata = n(refund.udhaar_part);
      totals.sold -= money + khata;
      totals.udhaarGiven -= khata;
      totals.mix.udhaar -= khata;
      addMix(totals.mix, String(refund.method ?? ''), -money);
      totals.refunded += money + khata;
      totals.refundCount += 1;
      addHour(
        totals,
        refund.created_at,
        refund.business_date,
        -(money + khata),
        0,
      );
    }

    const bySaleLine = new Map<string, SyncedRow[]>();
    for (const line of relatedRefundLines) {
      const key = String(line.sale_line_id);
      const list = bySaleLine.get(key) ?? [];
      list.push(line);
      bySaleLine.set(key, list);
    }
    for (const [lineId, refundLinesForLine] of bySaleLine) {
      const line = originalLines.get(lineId);
      if (!line) continue;
      const sale =
        saleById.get(String(line.sale_id)) ??
        originalSales.get(String(line.sale_id));
      if (!sale) continue;
      const lineRevenueValue = lineRevenue(line, sale.tax_inclusive === 1);
      const soldQty = n(line.qty_milli);
      let previous = 0;
      for (const refundLine of [...refundLinesForLine].sort(compareLedger)) {
        const refundId = String(refundLine.refund_id);
        const qty = n(refundLine.qty_milli);
        if (refundIds.has(refundId)) {
          const refund = refundById.get(refundId);
          const totals = refund
            ? totalsFor(refund.business_date, String(refund.device_id))
            : undefined;
          if (refund && totals) {
            const allocation = recordedRefundAllocation(soldQty, previous, qty);
            totals.refundExcessMilli += allocation.excessMilli;
            if (allocation.allocatedMilli > 0) {
              const returnedRevenue = refundedRevenue(
                lineRevenueValue,
                soldQty,
                allocation.startMilli,
                allocation.allocatedMilli,
              );
              const returnedCost = refundedCost(
                n(line.unit_cost_snapshot),
                allocation.startMilli,
                allocation.allocatedMilli,
              );
              totals.grossProfit -= returnedRevenue - returnedCost;
              totals.tax -= refundedTax(
                n(line.tax_alloc),
                soldQty,
                allocation.startMilli,
                allocation.allocatedMilli,
              );
              totals.revenue -= returnedRevenue;
            }
          }
        }
        previous += qty;
      }
    }
  }
  onRun?.({
    dates,
    sales,
    saleLines,
    refunds,
    refundLines,
    relatedRefundLines,
    originalLines,
    originalSales,
  });

  for (const payment of payments) {
    const date = String(payment.business_date);
    if (!wanted.has(date)) continue;
    const deviceId = String(payment.device_id);
    const amount = n(payment.amount);
    if (payment.direction === 'in' && payment.purpose === 'sale') {
      if (payment.sale_id && saleById.has(String(payment.sale_id))) {
        addMix(totalsFor(date, deviceId).mix, String(payment.method), amount);
      }
    } else if (
      payment.direction === 'in' &&
      payment.purpose === 'customer_payment'
    ) {
      totalsFor(date, deviceId).udhaarReceived += amount;
    }
  }

  for (const expense of expenses) {
    if (!wanted.has(String(expense.business_date))) continue;
    totalsFor(expense.business_date, String(expense.device_id)).expenses +=
      n(expense.amount) * (expense.reverses_id ? -1 : 1);
  }
  for (const date of dates)
    if (!entries.has(date))
      entries.set(date, {
        version: REPORT_CACHE_VERSION,
        timeZone,
        byDevice: {},
      });
  return entries;
}

/**
 * Returns cached per-day totals for `days`, computing and persisting missing/invalid days.
 * The epoch is read before the raw scan and rechecked in a short kv transaction, so a
 * concurrent sale or pull that invalidates a day cannot be overwritten by stale totals.
 */
export async function ensureReportDays(
  db: BikriDb,
  days: readonly string[],
  rawTimeZone?: string,
  options: EnsureReportDaysOptions = {},
): Promise<Map<string, ReportDayCache>> {
  const sorted = [
    ...new Set(
      days
        .map((date) => reportDate(date))
        .filter((date): date is string => date !== undefined),
    ),
  ].sort();
  const out = new Map<string, ReportDayCache>();
  if (sorted.length === 0) return out;
  const timeZone = isTimeZone(rawTimeZone) ? rawTimeZone : 'Asia/Karachi';
  const kv = db.kv as Table<{ key: string; value: unknown }, string>;
  let epoch = Number((await kv.get(REPORT_CACHE_EPOCH_KEY))?.value ?? 0);
  const rows = await kv.bulkGet(sorted.map(reportDayKey));
  const missing: string[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const date = sorted[i] as string;
    const value = rows[i]?.value as ReportDayCache | undefined;
    if (
      value !== undefined &&
      value !== null &&
      value.version === REPORT_CACHE_VERSION &&
      value.timeZone === timeZone &&
      value.byDevice !== undefined &&
      typeof value.byDevice === 'object'
    ) {
      out.set(date, value);
    } else {
      missing.push(date);
    }
  }
  if (missing.length === 0) return out;
  // Persist each bounded 14-day run as soon as it finishes instead of discarding a
  // whole 90-day cold warm when one write lands. A run whose epoch changed during
  // its scan is recomputed under the new epoch, and onRun only sees published data
  // so callers cannot fold stale totals into their aggregate caches.
  const MAX_RUN_ATTEMPTS = 4;
  for (const run of dateRuns(missing)) {
    for (let attempt = 0; ; attempt += 1) {
      let runData: ReportDayRun | null = null;
      const computed = await computeReportRun(db, run, timeZone, (data) => {
        runData = data;
      });
      const published = await db.transaction('rw', db.kv, async () => {
        const current = Number(
          (await db.kv.get(REPORT_CACHE_EPOCH_KEY))?.value ?? 0,
        );
        if (current !== epoch) {
          epoch = current;
          return false;
        }
        await db.kv.bulkPut(
          [...computed].map(([date, value]) => ({
            key: reportDayKey(date),
            value,
          })),
        );
        return true;
      });
      if (published) {
        for (const [date, value] of computed) out.set(date, value);
        if (runData !== null) options.onRun?.(runData);
        break;
      }
      if (attempt + 1 >= MAX_RUN_ATTEMPTS) {
        // Under sustained writes, serve the freshly computed totals without caching
        // them or feeding callers' aggregate caches; throwing made the page fall back
        // to a main-thread scan that could fail the same way.
        for (const [date, value] of computed) out.set(date, value);
        break;
      }
    }
  }
  return out;
}
