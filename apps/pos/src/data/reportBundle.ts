import {
  addDays,
  businessDate,
  isTimeZone,
  mulDivRound,
  recordedRefundAllocation,
  refundedCost,
  refundedRevenue,
  refundedTax,
} from '@bikri/core';
import type { BikriDb, MasterRow, StockLevel, SyncedRow } from '@bikri/db';
import { byIds, rowsAnyOfChunked } from './bulk.ts';
import {
  type EnsureReportDaysOptions,
  ensureReportDays,
  type ReportDayRun,
} from './reportCache.ts';
import {
  clampReportRange,
  firstBusinessDay,
  monthChunks,
} from './reportRange.ts';
import type { ReportRange } from './reports.ts';
import { lineRevenue } from './saleShared.ts';

const DAY = 86_400_000;
const n = (v: unknown): number => Number(v ?? 0);

function projectReportProduct(product: MasterRow): MasterRow {
  return {
    id: product.id,
    name_en: product.name_en,
    name_ur: product.name_ur,
    sku: product.sku,
    unit: product.unit,
    min_stock_milli: product.min_stock_milli,
    avg_cost: product.avg_cost,
    track_stock: product.track_stock,
    created_at: product.created_at,
    updated_at: product.updated_at,
    deleted_at: product.deleted_at,
    updated_by: product.updated_by,
    rev: product.rev,
  };
}

export type PaymentMix = {
  cash: number;
  card: number;
  bank_wallet: number;
  udhaar: number;
};

export type HourlyPoint = {
  hour: number;
  sold: number;
  bills: number;
};

export type DailyPoint = {
  date: string;
  sold: number;
  bills: number;
  grossProfit: number;
  expenses: number;
  netProfit: number;
  tax: number;
  udhaarGiven: number;
  udhaarReceived: number;
  /** Recorded refund quantity above the sold quantity (milli-units). */
  refundExcessMilli: number;
  mix: PaymentMix;
};

export type ReportSummary = {
  grossSold: number;
  sold: number;
  bills: number;
  avgBill: number;
  grossProfit: number;
  expenses: number;
  netProfit: number;
  marginBp: number;
  udhaarGiven: number;
  udhaarReceived: number;
  tax: number;
  refunded: number;
  refundCount: number;
  refundExcessMilli: number;
  paymentMix: PaymentMix;
  daily: DailyPoint[];
  hourly: HourlyPoint[];
};

export type ProductReportRow = {
  key: string;
  productId: string | null;
  name: string;
  nameUr: string;
  sku: string;
  unit: string;
  categoryId: string | null;
  brand: string;
  qtyMilli: number;
  revenue: number;
  cost: number;
  profit: number;
};

export type GroupReportRow = {
  key: string;
  name: string;
  nameUr: string;
  qtyMilli: number;
  revenue: number;
  cost: number;
  profit: number;
};

export type SlowMover = {
  product: MasterRow;
  onHand: number;
  lastSale: string | null;
};

export type ProductReports = {
  rows: ProductReportRow[];
  bestByQty: ProductReportRow[];
  bestByRevenue: ProductReportRow[];
  bestByProfit: ProductReportRow[];
  categories: GroupReportRow[];
  brands: GroupReportRow[];
  slowMovers: SlowMover[];
};

export type StockItem = {
  product: MasterRow;
  onHand: number;
  value: number;
  status: 'ok' | 'low' | 'out' | 'negative';
};

export type MovementSummaryRow = {
  reason: string;
  count: number;
  inQty: number;
  outQty: number;
  netQty: number;
};

export type SupplierReturnRow = {
  id: string;
  date: string;
  supplierId: string;
  supplierName: string;
  lineCount: number;
  total: number;
  difference: number;
};

export type StockReport = {
  value: number;
  items: StockItem[];
  lowStock: StockItem[];
  outOfStock: StockItem[];
  negativeStock: StockItem[];
  attention: StockItem[];
  movements: MovementSummaryRow[];
  supplierReturns: {
    count: number;
    credit: number;
    difference: number;
    rows: SupplierReturnRow[];
  };
};

export type AgeBucket = 'promise' | '0-7' | '8-30' | '31-60' | '60+';

export type UdhaarRow = {
  customer: MasterRow;
  balance: number;
  ageDays: number;
  promiseDate: string | null;
  bucket: AgeBucket;
};

export type UdhaarReport = {
  totalOwed: number;
  count: number;
  buckets: { key: AgeBucket; total: number; count: number }[];
  top: UdhaarRow[];
  rows: UdhaarRow[];
};

export type StaffReportRow = {
  staffId: string;
  name: string;
  bills: number;
  sold: number;
  discounts: number;
  refunds: number;
  refunded: number;
  voids: number;
  voided: number;
  netSold: number;
};

export type DayCloseReportRow = {
  close: SyncedRow;
  deviceName: string;
  staffName: string;
};

export type DayCloseReport = {
  rows: DayCloseReportRow[];
  expected: number;
  counted: number;
  difference: number;
  shortCount: number;
  shortTotal: number;
  overCount: number;
  overTotal: number;
};

export type ExpenseReportRow = {
  category: MasterRow | null;
  amount: number;
  shareBp: number;
};

export type ExpenseReportEntry = {
  id: string;
  date: string;
  category: MasterRow | null;
  payee: string;
  note: string;
  amount: number;
  method: string;
  reverses: boolean;
};

export type ExpenseReport = {
  total: number;
  rows: ExpenseReportRow[];
  entries: ExpenseReportEntry[];
};

export type ReportBundle = {
  range: ReportRange;
  summary: ReportSummary;
  products: ProductReports;
  stock: StockReport;
  udhaar: UdhaarReport;
  staff: StaffReportRow[];
  dayCloses: DayCloseReport;
  expenses: ExpenseReport;
  taxEnabled: boolean;
};

export type ReportOptions = {
  now?: number;
  today?: string;
  timeZone?: string;
  /**
   * Only the sales aggregation (summary, daily, hourly), served from the local daily
   * report cache and skipping stock and party scans.
   */
  summaryOnly?: boolean;
  /**
   * Detail sections to compute with the summary. Defaults to all sections; a tab asks
   * only for the section it shows, so its cold load does not scan unrelated data.
   */
  detail?: readonly ReportDetailSection[];
  /**
   * Worker-scoped holder shared by Products and Staff requests for the same range and
   * data version, so the sale/line aggregation runs once instead of once per tab.
   */
  saleAggregateCache?: ReportSaleAggregateCache;
  /** Defaults to true; the Reports tabs other than Products set false. */
  slowMovers?: boolean;
  /** Return only the slow-mover rows, without cloning the whole report bundle. */
  slowMoversOnly?: boolean;
};

export type ReportSaleAggregates = {
  productAgg: Map<string, ProductAgg>;
  staffAgg: Map<string, StaffReportRow>;
};

export type ReportSaleAggregateCache = {
  value?: ReportSaleAggregates;
  /** Sales already read during Summary. Fill the other dates only on demand. */
  partial?: { aggregates: ReportSaleAggregates; remaining: string[] };
};

export type ReportDetailSection =
  | 'products'
  | 'stock'
  | 'udhaar'
  | 'staff'
  | 'day_closes'
  | 'expenses';

export const ALL_REPORT_DETAIL_SECTIONS: readonly ReportDetailSection[] = [
  'products',
  'stock',
  'udhaar',
  'staff',
  'day_closes',
  'expenses',
];

/** Canonical sorted section list (`undefined` = all sections). */
export function reportDetailSections(
  detail?: readonly ReportDetailSection[],
): ReportDetailSection[] {
  if (detail === undefined) return [...ALL_REPORT_DETAIL_SECTIONS];
  const requested = new Set(detail);
  return ALL_REPORT_DETAIL_SECTIONS.filter((section) => requested.has(section));
}

export { addDays } from '@bikri/core';

/** Every business date in the inclusive range, oldest first. */
export function reportDays(from: string, to: string): string[] {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
    return [];
  const days: string[] = [];
  for (let at = start; at <= end; at += DAY) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

function inRange(row: SyncedRow, range: ReportRange): boolean {
  if (
    range.deviceId !== undefined &&
    String(row.device_id ?? '') !== range.deviceId
  )
    return false;
  return true;
}

function unique(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => id !== ''))];
}

function emptyMix(): PaymentMix {
  return { cash: 0, card: 0, bank_wallet: 0, udhaar: 0 };
}

function addMix(target: PaymentMix, method: string, amount: number): void {
  if (method === 'cash' || method === 'card' || method === 'bank_wallet')
    target[method] += amount;
}

function compareLedger(a: SyncedRow, b: SyncedRow): number {
  return (
    n(a.created_at) - n(b.created_at) ||
    String(a.id).localeCompare(String(b.id))
  );
}

type ProductAgg = {
  name: string;
  sku: string;
  productId: string | null;
  qty: number;
  revenue: number;
  cost: number;
};

function productKey(line: SyncedRow): string {
  return line.product_id
    ? String(line.product_id)
    : `quick:${String(line.name_snapshot ?? '')}`;
}

function addProductLine(
  agg: Map<string, ProductAgg>,
  line: SyncedRow,
  qty: number,
  revenue: number,
  cost: number,
): void {
  const key = productKey(line);
  const row = agg.get(key) ?? {
    name: String(line.name_snapshot ?? ''),
    sku: String(line.sku_snapshot ?? ''),
    productId: line.product_id ? String(line.product_id) : null,
    qty: 0,
    revenue: 0,
    cost: 0,
  };
  row.qty += qty;
  row.revenue += revenue;
  row.cost += cost;
  agg.set(key, row);
}

/** Placeholders for a summary-only bundle; no screen renders them. */
function emptySections(): Pick<
  ReportBundle,
  'products' | 'stock' | 'udhaar' | 'staff' | 'dayCloses' | 'expenses'
> {
  return {
    products: {
      rows: [],
      bestByQty: [],
      bestByRevenue: [],
      bestByProfit: [],
      categories: [],
      brands: [],
      slowMovers: [],
    },
    stock: {
      value: 0,
      items: [],
      lowStock: [],
      outOfStock: [],
      negativeStock: [],
      attention: [],
      movements: [],
      supplierReturns: { count: 0, credit: 0, difference: 0, rows: [] },
    },
    udhaar: { totalOwed: 0, count: 0, buckets: [], top: [], rows: [] },
    staff: [],
    dayCloses: {
      rows: [],
      expected: 0,
      counted: 0,
      difference: 0,
      shortCount: 0,
      shortTotal: 0,
      overCount: 0,
      overTotal: 0,
    },
    expenses: { total: 0, rows: [], entries: [] },
  };
}

/** Summary-only shape derived from a complete bundle (worker cache reuse). */
export function summaryOnlyBundle(bundle: ReportBundle): ReportBundle {
  return {
    range: bundle.range,
    summary: bundle.summary,
    ...emptySections(),
    taxEnabled: bundle.taxEnabled,
  };
}

function emptyDaily(date: string): DailyPoint {
  return {
    date,
    sold: 0,
    bills: 0,
    grossProfit: 0,
    expenses: 0,
    netProfit: 0,
    tax: 0,
    udhaarGiven: 0,
    udhaarReceived: 0,
    refundExcessMilli: 0,
    mix: emptyMix(),
  };
}

function emptyHourly(): HourlyPoint[] {
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    sold: 0,
    bills: 0,
  }));
}

function buildSummary(
  daily: DailyPoint[],
  hourly: HourlyPoint[],
  totals: {
    grossSold: number;
    revenue: number;
    refunded: number;
    refundCount: number;
  },
): ReportSummary {
  for (const day of daily) day.netProfit = day.grossProfit - day.expenses;
  const summaryTotals = daily.reduce(
    (out, day) => {
      out.sold += day.sold;
      out.bills += day.bills;
      out.grossProfit += day.grossProfit;
      out.expenses += day.expenses;
      out.tax += day.tax;
      out.udhaarGiven += day.udhaarGiven;
      out.udhaarReceived += day.udhaarReceived;
      out.refundExcessMilli += day.refundExcessMilli;
      for (const method of ['cash', 'card', 'bank_wallet', 'udhaar'] as const)
        out.paymentMix[method] += day.mix[method];
      return out;
    },
    {
      sold: 0,
      bills: 0,
      grossProfit: 0,
      expenses: 0,
      tax: 0,
      udhaarGiven: 0,
      udhaarReceived: 0,
      refundExcessMilli: 0,
      paymentMix: emptyMix(),
    },
  );
  return {
    ...summaryTotals,
    grossSold: totals.grossSold,
    avgBill:
      summaryTotals.bills > 0
        ? mulDivRound(summaryTotals.sold, 1, summaryTotals.bills)
        : 0,
    netProfit: summaryTotals.grossProfit - summaryTotals.expenses,
    marginBp:
      totals.revenue > 0
        ? mulDivRound(summaryTotals.grossProfit, 10000, totals.revenue)
        : 0,
    refunded: totals.refunded,
    refundCount: totals.refundCount,
    daily,
    hourly,
  };
}

function subscriptionSummary(
  summary: ReportSummary,
  taxEnabled: boolean,
  range: ReportRange,
): ReportBundle {
  return {
    range,
    summary,
    ...emptySections(),
    taxEnabled,
  };
}

function emptySaleAggregates(): ReportSaleAggregates {
  return { productAgg: new Map(), staffAgg: new Map() };
}

async function cachedSummary(
  db: BikriDb,
  range: ReportRange,
  days: readonly string[],
  timeZone: string,
  cache?: ReportSaleAggregateCache,
): Promise<ReportSummary> {
  // A cold Summary already reads everything needed for Products and Staff.
  // Retain only the totals from those reads, never the raw history. A fully
  // cached Summary must still be served without opening the sale stores.
  const options: EnsureReportDaysOptions = {};
  const computedDates = new Set<string>();
  const fresh =
    cache && !cache.value && !cache.partial ? emptySaleAggregates() : undefined;
  if (fresh) {
    options.onRun = (run) => {
      for (const date of run.dates) computedDates.add(date);
      accumulateSaleAggregates(fresh, range, run);
    };
  }
  const entries = await ensureReportDays(db, days, timeZone, options);
  if (cache && fresh && computedDates.size > 0) {
    const remaining = days.filter((date) => !computedDates.has(date));
    if (remaining.length === 0) cache.value = fresh;
    else cache.partial = { aggregates: fresh, remaining };
  }
  const dayMap = new Map<string, DailyPoint>();
  for (const date of days) dayMap.set(date, emptyDaily(date));
  const hourly = emptyHourly();
  const singleDay = days.length === 1;
  let grossSold = 0;
  let revenue = 0;
  let refunded = 0;
  let refundCount = 0;
  for (const date of days) {
    const entry = entries.get(date);
    if (!entry) continue;
    for (const [deviceId, totals] of Object.entries(entry.byDevice)) {
      if (range.deviceId !== undefined && deviceId !== range.deviceId) continue;
      const day = dayMap.get(date);
      if (!day) continue;
      day.sold += totals.sold;
      day.bills += totals.bills;
      day.grossProfit += totals.grossProfit;
      day.expenses += totals.expenses;
      day.tax += totals.tax;
      day.udhaarGiven += totals.udhaarGiven;
      day.udhaarReceived += totals.udhaarReceived;
      day.refundExcessMilli += totals.refundExcessMilli ?? 0;
      for (const method of ['cash', 'card', 'bank_wallet', 'udhaar'] as const)
        day.mix[method] += totals.mix[method];
      grossSold += totals.grossSold;
      revenue += totals.revenue;
      refunded += totals.refunded;
      refundCount += totals.refundCount;
      for (let hour = 0; hour < 24; hour += 1) {
        const point = hourly[hour];
        if (!point) continue;
        point.sold +=
          (singleDay ? totals.dayHourlySold[hour] : totals.hourlySold[hour]) ??
          0;
        point.bills +=
          (singleDay
            ? totals.dayHourlyBills[hour]
            : totals.hourlyBills[hour]) ?? 0;
      }
    }
  }
  return buildSummary([...dayMap.values()], hourly, {
    grossSold,
    revenue,
    refunded,
    refundCount,
  });
}

/** All report tabs for one range, computed on the device from Dexie (screens/16). */
export async function reportBundle(
  db: BikriDb,
  requestedRange: ReportRange,
  options: ReportOptions = {},
): Promise<ReportBundle> {
  const now = options.now ?? Date.now();
  const today = options.today ?? businessDate(now);
  // Clamp a mistyped year to the shop's real history before building day buckets
  // (review M4). The returned range is the one the bundle actually used.
  const range = clampReportRange(
    requestedRange,
    await firstBusinessDay(db),
    today,
  ).range;
  const days = reportDays(range.from, range.to);
  const timeZone = isTimeZone(options.timeZone)
    ? options.timeZone
    : 'Asia/Karachi';
  if (options.summaryOnly === true || options.detail !== undefined) {
    const requested = new Set<ReportDetailSection>(
      options.summaryOnly ? [] : reportDetailSections(options.detail),
    );
    const wantsProducts = requested.has('products');
    const wantsStock = requested.has('stock');
    const wantsUdhaar = requested.has('udhaar');
    const wantsStaff = requested.has('staff');
    const wantsDayCloses = requested.has('day_closes');
    const wantsExpenses = requested.has('expenses');
    const wantsSaleAggregates = wantsProducts || wantsStaff;
    const cache = options.saleAggregateCache ?? {};
    const collectSales =
      wantsSaleAggregates ||
      (options.summaryOnly && options.saleAggregateCache !== undefined);
    const [summary, shop] = await Promise.all([
      cachedSummary(
        db,
        range,
        days,
        timeZone,
        collectSales ? cache : undefined,
      ),
      db.shop.get('shop'),
    ]);
    const taxEnabled = n(shop?.tax_rate_bp) > 0 || summary.tax !== 0;
    if (options.summaryOnly)
      return subscriptionSummary(summary, taxEnabled, range);
    const empty = emptySections();
    const aggregates =
      cache.value ?? cache.partial?.aggregates ?? emptySaleAggregates();
    if (wantsSaleAggregates && !cache.value) {
      const remaining = cache.partial?.remaining ?? days;
      // If a read fails midway, retry from scratch instead of reusing totals
      // that may already include some of the remaining dates.
      cache.partial = undefined;
      await loadSaleAggregatesForDates(db, range, remaining, aggregates);
      cache.value = aggregates;
    }
    const [products, stock, udhaar, staff, dayCloses, expenses] =
      await Promise.all([
        wantsProducts
          ? productReports(db, {
              agg: aggregates.productAgg,
              today,
              withSlowMovers: options.slowMovers !== false,
            })
          : Promise.resolve(empty.products),
        wantsStock ? stockReport(db, range) : Promise.resolve(empty.stock),
        wantsUdhaar
          ? udhaarReport(db, { now, today })
          : Promise.resolve(empty.udhaar),
        wantsStaff
          ? staffReport(db, { range, staff: aggregates.staffAgg })
          : Promise.resolve(empty.staff),
        wantsDayCloses
          ? dayCloseReport(db, range)
          : Promise.resolve(empty.dayCloses),
        wantsExpenses
          ? expenseReportRange(db, range)
          : Promise.resolve(empty.expenses),
      ]);
    return {
      range,
      summary,
      products,
      stock,
      udhaar,
      staff,
      dayCloses,
      expenses,
      taxEnabled,
    };
  }

  const requestedSections = new Set<ReportDetailSection>(
    reportDetailSections(options.detail),
  );
  const wantsProducts = requestedSections.has('products');
  const wantsStock = requestedSections.has('stock');
  const wantsUdhaar = requestedSections.has('udhaar');
  const wantsStaff = requestedSections.has('staff');
  const wantsDayCloses = requestedSections.has('day_closes');
  const wantsExpenses = requestedSections.has('expenses');
  const empty = emptySections();

  const dayMap = new Map<string, DailyPoint>();
  for (const date of days) dayMap.set(date, emptyDaily(date));
  const hourly = emptyHourly();
  const hourFormat = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    hour12: false,
    timeZone,
  });
  const hourOf = (at: unknown) => Number(hourFormat.format(n(at))) % 24;
  // A backdated sale is recorded on a later day; its `created_at` hour belongs to the
  // recording day, not the business date. Keep it in the daily total but out of the
  // selected day's hourly chart. A cached formatter keeps the 20k-bill report fast.
  const dayFormat = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  });
  const singleDay = days.length === 1;
  const onBusinessDay = (at: unknown, business: unknown) =>
    !singleDay || dayFormat.format(n(at)) === String(business);

  const productAgg = new Map<string, ProductAgg>();
  const staffAgg = new Map<string, StaffReportRow>();
  const expenseTotals = new Map<string, number>();
  const expenseEntries: ExpenseEntryRaw[] = [];
  let revenue = 0;
  let grossSold = 0;
  let refundCount = 0;
  let refunded = 0;

  // One calendar month at a time: a multi-year report must not keep every sale, line,
  // payment and refund in memory at once (review M4).
  for (const chunk of monthChunks(range.from, range.to)) {
    const sales = (
      await db.sales
        .where('business_date')
        .between(chunk.from, chunk.to, true, true)
        .toArray()
    ).filter((sale) => inRange(sale, range) && sale.status !== 'void');
    const saleById = new Map(sales.map((sale) => [sale.id, sale]));
    const saleLines = await db.sale_lines
      .where('business_date')
      .between(chunk.from, chunk.to, true, true)
      .toArray();
    const linesBySale = new Map<string, SyncedRow[]>();
    for (const line of saleLines) {
      if (!saleById.has(String(line.sale_id))) continue;
      const key = String(line.sale_id);
      const list = linesBySale.get(key) ?? [];
      list.push(line);
      linesBySale.set(key, list);
    }

    for (const sale of sales) {
      const day = dayMap.get(String(sale.business_date));
      if (!day) continue;
      const total = n(sale.total);
      grossSold += total;
      day.sold += total;
      day.bills += 1;
      day.tax += n(sale.tax);
      const hour = onBusinessDay(sale.created_at, sale.business_date)
        ? hourly[hourOf(sale.created_at)]
        : undefined;
      if (hour) {
        hour.sold += total;
        hour.bills += 1;
      }
      const udhaar = n(sale.udhaar_amount);
      day.udhaarGiven += udhaar;
      day.mix.udhaar += udhaar;
      const saleLinesForSale = linesBySale.get(sale.id) ?? [];
      if (wantsStaff) {
        const staff = staffRowFor(staffAgg, String(sale.staff_id));
        staff.bills += 1;
        staff.sold += total;
        // The bundle allocation residual is not a staff discount (07 §3.1).
        let bundleResidual = 0;
        for (const line of saleLinesForSale) {
          if (line.bundle_id) bundleResidual += n(line.discount);
        }
        staff.discounts +=
          n(sale.item_discount_total) -
          bundleResidual +
          n(sale.bill_discount) +
          n(sale.bundle_discount_total);
      }
      const taxInclusive = sale.tax_inclusive === 1;
      for (const line of saleLinesForSale) {
        const lineRevenueValue = lineRevenue(line, taxInclusive);
        const lineCost = mulDivRound(
          n(line.qty_milli),
          n(line.unit_cost_snapshot),
          1000,
        );
        day.grossProfit += lineRevenueValue - lineCost;
        revenue += lineRevenueValue;
        if (wantsProducts)
          addProductLine(
            productAgg,
            line,
            n(line.qty_milli),
            lineRevenueValue,
            lineCost,
          );
      }
    }
    const refunds = (
      await db.refunds
        .where('business_date')
        .between(chunk.from, chunk.to, true, true)
        .toArray()
    ).filter((refund) => inRange(refund, range));
    if (refunds.length > 0) {
      const refundById = new Map(refunds.map((refund) => [refund.id, refund]));
      const refundIds = new Set(refunds.map((refund) => String(refund.id)));
      const refundLines = (
        await db.refund_lines
          .where('business_date')
          .between(chunk.from, chunk.to, true, true)
          .toArray()
      ).filter((line) => refundIds.has(String(line.refund_id)));
      const touchedLineIds = unique(
        refundLines.map((line) => String(line.sale_line_id)),
      );
      const relatedRefundLines = await rowsAnyOfChunked(
        db.refund_lines,
        'sale_line_id',
        touchedLineIds,
      );
      const originalLines = await byIds(db.sale_lines, touchedLineIds);
      const originalSaleIds = unique(
        [...originalLines.values()].map((line) => String(line.sale_id)),
      ).filter((id) => !saleById.has(id));
      const originalSales = await byIds(db.sales, originalSaleIds);

      for (const refund of refunds) {
        const day = dayMap.get(String(refund.business_date));
        if (!day) continue;
        const money = n(refund.amount);
        const khata = n(refund.udhaar_part);
        day.sold -= money + khata;
        const refundHour = onBusinessDay(
          refund.created_at,
          refund.business_date,
        )
          ? hourly[hourOf(refund.created_at)]
          : undefined;
        if (refundHour) refundHour.sold -= money + khata;
        day.udhaarGiven -= khata;
        day.mix.udhaar -= khata;
        addMix(day.mix, String(refund.method ?? ''), -money);
        refundCount += 1;
        refunded += money + khata;
        if (wantsStaff) {
          const staff = staffRowFor(staffAgg, String(refund.staff_id));
          staff.refunds += 1;
          staff.refunded += money + khata;
        }
      }

      const allRefundLinesBySaleLine = new Map<string, SyncedRow[]>();
      for (const line of relatedRefundLines) {
        const key = String(line.sale_line_id);
        const list = allRefundLinesBySaleLine.get(key) ?? [];
        list.push(line);
        allRefundLinesBySaleLine.set(key, list);
      }
      for (const [lineId, refundLinesForLine] of allRefundLinesBySaleLine) {
        const line = originalLines.get(lineId);
        if (!line) continue;
        const sale =
          saleById.get(String(line.sale_id)) ??
          originalSales.get(String(line.sale_id));
        if (!sale) continue;
        const taxInclusive = sale.tax_inclusive === 1;
        const lineRevenueValue = lineRevenue(line, taxInclusive);
        const soldQty = n(line.qty_milli);
        let previous = 0;
        for (const refundLine of [...refundLinesForLine].sort(compareLedger)) {
          const refundId = String(refundLine.refund_id);
          const qty = n(refundLine.qty_milli);
          // Count every earlier refund into `previous`, but apply only this month's
          // header: related lines can span several months.
          if (refundIds.has(refundId)) {
            const refund = refundById.get(refundId);
            const day = refund
              ? dayMap.get(String(refund.business_date))
              : undefined;
            if (refund && day) {
              const allocation = recordedRefundAllocation(
                soldQty,
                previous,
                qty,
              );
              day.refundExcessMilli += allocation.excessMilli;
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
                day.grossProfit -= returnedRevenue - returnedCost;
                day.tax -= refundedTax(
                  n(line.tax_alloc),
                  soldQty,
                  allocation.startMilli,
                  allocation.allocatedMilli,
                );
                revenue -= returnedRevenue;
                if (wantsProducts)
                  addProductLine(
                    productAgg,
                    line,
                    -allocation.allocatedMilli,
                    -returnedRevenue,
                    -returnedCost,
                  );
              }
            }
          }
          previous += qty;
        }
      }
    }

    const payments = (
      await db.payments
        .where('business_date')
        .between(chunk.from, chunk.to, true, true)
        .toArray()
    ).filter((payment) => inRange(payment, range));
    for (const payment of payments) {
      const day = dayMap.get(String(payment.business_date));
      if (!day) continue;
      const amount = n(payment.amount);
      if (payment.direction === 'in' && payment.purpose === 'sale') {
        // A voided sale is excluded from Sold and Bills; its original payment and the
        // reversing void payout must not reappear in the method mix either.
        if (payment.sale_id && saleById.has(String(payment.sale_id)))
          addMix(day.mix, String(payment.method), amount);
      } else if (
        payment.direction === 'in' &&
        payment.purpose === 'customer_payment'
      )
        day.udhaarReceived += amount;
    }

    const expenses = (
      await db.expenses
        .where('business_date')
        .between(chunk.from, chunk.to, true, true)
        .toArray()
    ).filter((expense) => inRange(expense, range));
    for (const expense of expenses) {
      const day = dayMap.get(String(expense.business_date));
      if (!day) continue;
      const amount = n(expense.amount) * (expense.reverses_id ? -1 : 1);
      day.expenses += amount;
      if (wantsExpenses) {
        const category = String(expense.category_id);
        expenseTotals.set(
          category,
          (expenseTotals.get(category) ?? 0) + amount,
        );
        expenseEntries.push({
          id: String(expense.id),
          date: String(expense.business_date),
          categoryId: category,
          payee: String(expense.payee ?? ''),
          note: String(expense.note ?? ''),
          amount,
          method: String(expense.method ?? 'cash'),
          reverses: Boolean(expense.reverses_id),
          createdAt: n(expense.created_at),
        });
      }
    }
  }

  const daily = [...dayMap.values()];
  const summary = buildSummary(daily, hourly, {
    grossSold,
    revenue,
    refunded,
    refundCount,
  });
  const shop = await db.shop.get('shop');
  const taxEnabled = n(shop?.tax_rate_bp) > 0 || summary.tax !== 0;
  const withSlowMovers = wantsProducts && options.slowMovers !== false;
  let productRows: Map<string, MasterRow> | undefined;
  let trackedProducts: MasterRow[] | undefined;
  let allStockLevels: StockLevel[] | undefined;
  if (wantsProducts || wantsStock) {
    const productIds = wantsProducts
      ? [...productAgg.values()]
          .map((row) => row.productId)
          .filter((id): id is string => id !== null)
      : [];
    const [rows, tracked, levels] = await Promise.all([
      wantsProducts
        ? byIds(db.products, productIds)
        : Promise.resolve<Map<string, MasterRow>>(new Map()),
      wantsStock || withSlowMovers
        ? db.products
            .where('track_stock')
            .equals(1)
            .filter((product) => !product.deleted_at)
            .toArray()
        : Promise.resolve<MasterRow[] | undefined>(undefined),
      wantsStock || withSlowMovers
        ? db.stock_levels.toArray()
        : Promise.resolve<StockLevel[] | undefined>(undefined),
    ]);
    if (wantsProducts) productRows = rows;
    trackedProducts = tracked;
    allStockLevels = levels;
  }
  const [products, stock] = await Promise.all([
    wantsProducts
      ? productReports(db, {
          agg: productAgg,
          today,
          withSlowMovers,
          productRows,
          trackedProducts,
          allStockLevels,
        })
      : Promise.resolve(empty.products),
    wantsStock
      ? stockReport(db, range, trackedProducts, allStockLevels)
      : Promise.resolve(empty.stock),
  ]);
  const [udhaar, staff, dayCloses, expenseReport] = await Promise.all([
    wantsUdhaar
      ? udhaarReport(db, { now, today })
      : Promise.resolve(empty.udhaar),
    wantsStaff
      ? staffReport(db, { range, staff: staffAgg })
      : Promise.resolve(empty.staff),
    wantsDayCloses
      ? dayCloseReport(db, range)
      : Promise.resolve(empty.dayCloses),
    wantsExpenses
      ? expenseReportFor(db, expenseTotals, expenseEntries)
      : Promise.resolve(empty.expenses),
  ]);
  return {
    range,
    summary,
    products,
    stock,
    udhaar,
    staff,
    dayCloses,
    expenses: expenseReport,
    taxEnabled,
  };
}

// Missing dates are aggregated before cached ones. Never let that insertion
// order decide which tied product makes the top ten or where a CSV row lands.
function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function rankBy(metric: 'qtyMilli' | 'revenue' | 'profit') {
  return (a: GroupReportRow, b: GroupReportRow) =>
    b[metric] - a[metric] || compareKeys(a.key, b.key);
}

async function productReports(
  db: BikriDb,
  input: {
    agg: Map<string, ProductAgg>;
    today: string;
    withSlowMovers: boolean;
    productRows?: Map<string, MasterRow>;
    trackedProducts?: MasterRow[];
    allStockLevels?: StockLevel[];
  },
): Promise<ProductReports> {
  const agg = input.agg;
  const productIds = [...agg.values()]
    .map((row) => row.productId)
    .filter((id): id is string => id !== null);
  const productRows =
    input.productRows ?? (await byIds(db.products, productIds));
  const categories = (await db.categories.toArray()).filter(
    (category) => !category.deleted_at,
  );
  const categoryById = new Map(categories.map((c) => [c.id, c]));
  const rows: ProductReportRow[] = [...agg].map(([key, row]) => {
    const product = row.productId ? productRows.get(row.productId) : undefined;
    return {
      key,
      productId: row.productId,
      name: product ? String(product.name_en) : row.name,
      nameUr: product ? String(product.name_ur ?? '') : '',
      sku: product ? String(product.sku) : row.sku,
      unit: product ? String(product.unit ?? 'pc') : 'pc',
      categoryId: product?.category_id ? String(product.category_id) : null,
      brand: product ? String(product.brand ?? '') : '',
      qtyMilli: row.qty,
      revenue: row.revenue,
      cost: row.cost,
      profit: row.revenue - row.cost,
    };
  });
  const categoryRows = new Map<string, GroupReportRow>();
  const brandRows = new Map<string, GroupReportRow>();
  for (const row of rows) {
    const category = row.categoryId
      ? categoryById.get(row.categoryId)
      : undefined;
    const categoryKey = row.categoryId ?? 'none';
    const categoryRow = categoryRows.get(categoryKey) ?? {
      key: categoryKey,
      name: category ? String(category.name_en) : '',
      nameUr: category ? String(category.name_ur ?? '') : '',
      qtyMilli: 0,
      revenue: 0,
      cost: 0,
      profit: 0,
    };
    categoryRow.qtyMilli += row.qtyMilli;
    categoryRow.revenue += row.revenue;
    categoryRow.cost += row.cost;
    categoryRow.profit += row.profit;
    categoryRows.set(categoryKey, categoryRow);

    const brandKey = row.brand.trim();
    const brandRow = brandRows.get(brandKey) ?? {
      key: brandKey,
      name: brandKey,
      nameUr: '',
      qtyMilli: 0,
      revenue: 0,
      cost: 0,
      profit: 0,
    };
    brandRow.qtyMilli += row.qtyMilli;
    brandRow.revenue += row.revenue;
    brandRow.cost += row.cost;
    brandRow.profit += row.profit;
    brandRows.set(brandKey, brandRow);
  }

  const slowMovers = input.withSlowMovers
    ? await slowMoversReport(db, input.today, {
        trackedProducts: input.trackedProducts,
        allStockLevels: input.allStockLevels,
      })
    : [];

  const byQty = rows
    .filter((row) => row.qtyMilli > 0)
    .sort(rankBy('qtyMilli'))
    .slice(0, 10);
  const byProfit = [...rows].sort(rankBy('profit')).slice(0, 10);
  rows.sort(rankBy('revenue'));
  return {
    rows,
    bestByQty: byQty,
    bestByRevenue: rows.slice(0, 10).filter((row) => row.revenue > 0),
    bestByProfit: byProfit,
    categories: [...categoryRows.values()]
      .filter((row) => row.qtyMilli !== 0 || row.revenue !== 0)
      .sort(rankBy('revenue')),
    brands: [...brandRows.values()]
      .filter((row) => row.qtyMilli !== 0 || row.revenue !== 0)
      .sort(rankBy('revenue')),
    slowMovers,
  };
}

/**
 * Every void ever, not only the last 30 days: a void of an older bill must still hide
 * that bill as the product's `lastSale` (SYNC-L8). Voids are rare, so a cache refreshed
 * only when the newest void changes avoids scanning the table on every report.
 */
type VoidCache = {
  latest: number;
  latestId: string;
  count: number;
  ids: Set<string>;
};
const voidCache = new WeakMap<BikriDb, VoidCache>();

async function voidedSaleIds(db: BikriDb): Promise<Set<string>> {
  const [latestRow, count] = await Promise.all([
    db.sale_voids.orderBy('created_at').last(),
    db.sale_voids.count(),
  ]);
  const latest = Number(latestRow?.created_at ?? 0);
  const latestId = String(latestRow?.id ?? '');
  // `latest` alone misses an older void pulled from another till or same-ms collision;
  // check `(latest, latestId, count)` before reusing the cache (`H8`).
  const cached = voidCache.get(db);
  if (
    cached !== undefined &&
    cached.latest === latest &&
    cached.latestId === latestId &&
    cached.count === count
  )
    return cached.ids;
  const ids = new Set(
    (await db.sale_voids.toArray()).map((row) => String(row.sale_id)),
  );
  voidCache.set(db, { latest, latestId, count, ids });
  return ids;
}

/**
 * Products with stock that have not sold for 30 days. `stock_levels.last_sold_date`
 * is maintained by sales/pulls and rebuilt from `sale_lines`; the report is an O(P)
 * scan instead of one reverse seek per unsold SKU (H7).
 */
export async function slowMoversReport(
  db: BikriDb,
  today: string,
  preloaded?: { trackedProducts?: MasterRow[]; allStockLevels?: StockLevel[] },
): Promise<SlowMover[]> {
  const slowCutoff = addDays(today, -30);
  const products =
    preloaded?.trackedProducts ??
    (await db.products
      .where('track_stock')
      .equals(1)
      .filter((product) => !product.deleted_at)
      .toArray());
  const ids = products.map((product) => String(product.id));
  const loadLevelsById = async (): Promise<Map<string, StockLevel>> => {
    if (ids.length <= 500) {
      const fetched = await db.stock_levels.bulkGet(ids);
      const map = new Map<string, StockLevel>();
      for (const row of fetched) {
        if (row !== undefined) map.set(row.product_id, row);
      }
      return map;
    }
    const all = await db.stock_levels.toArray();
    return new Map(all.map((row) => [row.product_id, row]));
  };
  const levelById = preloaded?.allStockLevels
    ? new Map(
        preloaded.allStockLevels.map((level) => [level.product_id, level]),
      )
    : await loadLevelsById();
  const dates = new Map<string, string | null>();
  let missing = false;
  for (const id of ids) {
    const level = levelById.get(id);
    const value = level?.last_sold_date;
    if (level !== undefined && value === undefined) missing = true;
    dates.set(id, value ?? null);
  }
  // A till upgraded from an older build has levels without the date. Backfill once
  // from the sale history, excluding voided sales, then persist it so the next report
  // is a pure cache scan.
  let finalLevelById = levelById;
  if (missing) {
    const voided = await voidedSaleIds(db);
    // Primary-key traversal avoids 150k random PK seeks from the secondary `business_date` index (`C5`).
    await db.sale_lines.each((line) => {
      if (!line.product_id || voided.has(String(line.sale_id))) return;
      const date = String(line.business_date ?? '');
      if (date === '') return;
      const id = String(line.product_id);
      const previous = dates.get(id);
      if (previous === undefined) return;
      if (previous === null || date > previous) dates.set(id, date);
    });
    // Re-read inside a short write transaction: the scan above can take seconds and a
    // concurrent sale/delivery/pull may have changed on_hand_milli (or already set the
    // date) since `levelById` was read.
    const freshById = await db.transaction(
      'rw',
      [db.stock_levels],
      async () => {
        const map = await loadLevelsById();
        const updates: StockLevel[] = [];
        for (const product of products) {
          const id = String(product.id);
          const level = map.get(id);
          if (level === undefined) continue;
          const date = dates.get(id) ?? null;
          // Fill a missing legacy date. A `null` written during this scan by a
          // concurrent void is authoritative; only a null that was already there
          // when the scan started is the old corrupt-cache value we repair (POS-L1).
          if (level.last_sold_date === undefined) {
            const updated = { ...level, last_sold_date: date };
            updates.push(updated);
            map.set(id, updated);
          } else if (
            level.last_sold_date === null &&
            levelById.get(id)?.last_sold_date === null &&
            date !== null
          ) {
            const updated = { ...level, last_sold_date: date };
            updates.push(updated);
            map.set(id, updated);
          }
        }
        if (updates.length > 0) await db.stock_levels.bulkPut(updates);
        return map;
      },
    );
    finalLevelById = freshById;
  }
  const rows: SlowMover[] = [];
  for (const product of products) {
    const id = String(product.id);
    const finalLevel = finalLevelById.get(id);
    const onHand = finalLevel?.on_hand_milli ?? 0;
    if (onHand <= 0) continue;
    // If a concurrent void updated `last_sold_date` while our backfill ran, trust that
    // authoritative post-scan value instead of overwriting it with pre-void `computedDate` (`C5`).
    const preScanDate = levelById.get(id)?.last_sold_date;
    const storedDate = finalLevel?.last_sold_date ?? null;
    const changedDuringScan = missing && storedDate !== (preScanDate ?? null);
    const computedDate = dates.get(id) ?? null;
    const lastSale = changedDuringScan
      ? storedDate
      : storedDate === null
        ? computedDate
        : computedDate === null || storedDate >= computedDate
          ? storedDate
          : computedDate;
    if (lastSale !== null && lastSale > slowCutoff) continue;
    rows.push({ product: projectReportProduct(product), onHand, lastSale });
  }
  return rows.sort(
    (a, b) =>
      String(a.lastSale ?? '').localeCompare(String(b.lastSale ?? '')) ||
      String(a.product.name_en).localeCompare(String(b.product.name_en)),
  );
}

async function stockReport(
  db: BikriDb,
  range: ReportRange,
  preloadedProducts?: MasterRow[],
  preloadedLevels?: StockLevel[],
): Promise<StockReport> {
  const products =
    preloadedProducts ??
    (await db.products
      .where('track_stock')
      .equals(1)
      .filter((product) => !product.deleted_at)
      .toArray());
  const rawLevels = preloadedLevels ?? (await db.stock_levels.toArray());
  const levels = new Map(
    rawLevels.map((level) => [level.product_id, level.on_hand_milli]),
  );
  const items: StockItem[] = [];
  for (const product of products) {
    if (product.track_stock !== 1) continue;
    const onHand = levels.get(String(product.id)) ?? 0;
    const min = n(product.min_stock_milli);
    const status: StockItem['status'] =
      onHand < 0
        ? 'negative'
        : onHand === 0
          ? 'out'
          : min > 0 && onHand <= min
            ? 'low'
            : 'ok';
    items.push({
      product: projectReportProduct(product),
      onHand,
      value: onHand > 0 ? mulDivRound(onHand, n(product.avg_cost), 1000) : 0,
      status,
    });
  }
  const lowStock = items
    .filter((row) => row.status === 'low')
    .sort((a, b) => a.onHand - b.onHand);
  const outOfStock = items
    .filter((row) => row.status === 'out')
    .sort((a, b) =>
      String(a.product.name_en).localeCompare(String(b.product.name_en)),
    );
  const negativeStock = items
    .filter((row) => row.status === 'negative')
    .sort((a, b) => a.onHand - b.onHand);
  const value = items.reduce((total, item) => total + item.value, 0);

  const movementMap = new Map<string, MovementSummaryRow>();
  // Aggregate one calendar month at a time. A multi-year stock report must not hold
  // hundreds of thousands of movement rows in memory just to sum five counters.
  for (const chunk of monthChunks(range.from, range.to)) {
    const movements = (
      await db.stock_movements
        .where('business_date')
        .between(chunk.from, chunk.to, true, true)
        .toArray()
    ).filter((movement) => inRange(movement, range));
    for (const movement of movements) {
      const reason = String(movement.reason_code);
      const row = movementMap.get(reason) ?? {
        reason,
        count: 0,
        inQty: 0,
        outQty: 0,
        netQty: 0,
      };
      const delta = n(movement.qty_delta_milli);
      row.count += 1;
      row.inQty += Math.max(delta, 0);
      row.outQty += Math.max(-delta, 0);
      row.netQty += delta;
      movementMap.set(reason, row);
    }
  }

  const returns = (
    await db.supplier_returns
      .where('business_date')
      .between(range.from, range.to, true, true)
      .toArray()
  ).filter((row) => inRange(row, range));
  const returnLines = await rowsAnyOfChunked(
    db.supplier_return_lines,
    'return_id',
    returns.map((row) => row.id),
  );
  const lineTotals = new Map<string, number>();
  const lineCounts = new Map<string, number>();
  for (const line of returnLines) {
    const key = String(line.return_id);
    lineTotals.set(
      key,
      (lineTotals.get(key) ?? 0) +
        mulDivRound(n(line.qty_milli), n(line.cost_snapshot), 1000),
    );
    lineCounts.set(key, (lineCounts.get(key) ?? 0) + 1);
  }
  const supplierIds = unique(returns.map((row) => String(row.supplier_id)));
  const suppliers = await byIds(db.suppliers, supplierIds);
  const returnRows: SupplierReturnRow[] = returns.map((row) => ({
    id: row.id,
    date: String(row.business_date),
    supplierId: String(row.supplier_id),
    supplierName: String(suppliers.get(String(row.supplier_id))?.name ?? ''),
    lineCount: lineCounts.get(row.id) ?? n(row.line_count),
    total: n(row.total),
    difference: n(row.total) - (lineTotals.get(row.id) ?? 0),
  }));
  return {
    value,
    items: items.sort((a, b) =>
      String(a.product.name_en).localeCompare(String(b.product.name_en)),
    ),
    lowStock,
    outOfStock,
    negativeStock,
    attention: [...negativeStock, ...outOfStock, ...lowStock],
    movements: [...movementMap.values()].sort(
      (a, b) => Math.abs(b.netQty) - Math.abs(a.netQty),
    ),
    supplierReturns: {
      count: returns.length,
      credit: returns.reduce((total, row) => total + n(row.total), 0),
      difference: returnRows.reduce((total, row) => total + row.difference, 0),
      rows: returnRows.sort((a, b) => b.date.localeCompare(a.date)),
    },
  };
}

async function udhaarReport(
  db: BikriDb,
  options: { now: number; today: string },
): Promise<UdhaarReport> {
  const balances = await db.party_balances
    .where('[party_type+party_id]')
    .between(['customer', ''], ['customer', '\uffff'])
    .toArray();
  const customers = await byIds(
    db.customers,
    balances.map((balance) => balance.party_id),
  );
  const promises = (
    await db.promises
      .where('[status+promised_on]')
      .between(['open', ''], ['open', '\uffff'])
      .toArray()
  )
    .filter((promise) => !promise.deleted_at)
    .sort((a, b) => String(a.promised_on).localeCompare(String(b.promised_on)));
  const promiseByCustomer = new Map<string, SyncedRow>();
  for (const promise of promises) {
    const key = String(promise.customer_id);
    if (!promiseByCustomer.has(key)) promiseByCustomer.set(key, promise);
  }
  const rows: UdhaarRow[] = [];
  for (const balance of balances) {
    const customer = customers.get(balance.party_id);
    if (!customer || balance.balance <= 0) continue;
    const promise = promiseByCustomer.get(balance.party_id);
    const promiseDate = promise ? String(promise.promised_on) : null;
    const ageDays =
      balance.oldest_unpaid_at === null
        ? 0
        : Math.max(
            0,
            Math.floor((options.now - balance.oldest_unpaid_at) / DAY),
          );
    const bucket: AgeBucket =
      promiseDate !== null && promiseDate <= options.today
        ? 'promise'
        : ageDays <= 7
          ? '0-7'
          : ageDays <= 30
            ? '8-30'
            : ageDays <= 60
              ? '31-60'
              : '60+';
    rows.push({
      customer,
      balance: balance.balance,
      ageDays,
      promiseDate,
      bucket,
    });
  }
  rows.sort((a, b) => b.balance - a.balance);
  const bucketKeys: AgeBucket[] = ['promise', '0-7', '8-30', '31-60', '60+'];
  const buckets = bucketKeys.map((key) => {
    const matching = rows.filter((row) => row.bucket === key);
    return {
      key,
      total: matching.reduce((total, row) => total + row.balance, 0),
      count: matching.length,
    };
  });
  return {
    totalOwed: rows.reduce((total, row) => total + row.balance, 0),
    count: rows.length,
    buckets,
    top: rows.slice(0, 10),
    rows,
  };
}

function staffRowFor(
  staff: Map<string, StaffReportRow>,
  staffId: string,
): StaffReportRow {
  const row = staff.get(staffId) ?? {
    staffId,
    name: '',
    bills: 0,
    sold: 0,
    discounts: 0,
    refunds: 0,
    refunded: 0,
    voids: 0,
    voided: 0,
    netSold: 0,
  };
  staff.set(staffId, row);
  return row;
}

async function staffReport(
  db: BikriDb,
  input: { range: ReportRange; staff: Map<string, StaffReportRow> },
): Promise<StaffReportRow[]> {
  // The shared aggregate map may back other cached section bundles; copy each row
  // before adding voids and derived fields so one request cannot mutate another.
  const staff = new Map<string, StaffReportRow>();
  for (const [id, row] of input.staff) staff.set(id, { ...row });
  const voids = (
    await db.sale_voids
      .where('business_date')
      .between(input.range.from, input.range.to, true, true)
      .toArray()
  ).filter((row) => inRange(row, input.range));
  const voidedSales = await byIds(
    db.sales,
    voids.map((row) => String(row.sale_id)),
  );
  for (const voidRow of voids) {
    const row = staffRowFor(staff, String(voidRow.staff_id));
    row.voids += 1;
    row.voided += n(voidedSales.get(String(voidRow.sale_id))?.total);
  }
  const staffRows = await byIds(db.staff, [...staff.keys()]);
  for (const row of staff.values()) {
    row.name = String(staffRows.get(row.staffId)?.name ?? '');
    row.netSold = row.sold - row.refunded;
  }
  return [...staff.values()]
    .filter(
      (row) =>
        row.bills + row.refunds + row.voids > 0 ||
        row.sold !== 0 ||
        row.refunded !== 0,
    )
    .sort(
      (a, b) =>
        b.sold - a.sold ||
        a.name.localeCompare(b.name) ||
        compareKeys(a.staffId, b.staffId),
    );
}

async function dayCloseReport(
  db: BikriDb,
  range: ReportRange,
): Promise<DayCloseReport> {
  const closes = (
    await db.day_closes
      .where('business_date')
      .between(range.from, range.to, true, true)
      .toArray()
  ).filter((row) => inRange(row, range));
  const devices = await byIds(
    db.devices,
    unique(closes.map((row) => String(row.device_id))),
  );
  const staff = await byIds(
    db.staff,
    unique(closes.map((row) => String(row.staff_id))),
  );
  const rows: DayCloseReportRow[] = closes
    .map((close) => ({
      close,
      deviceName: String(
        devices.get(String(close.device_id))?.name ??
          devices.get(String(close.device_id))?.code ??
          '',
      ),
      staffName: String(staff.get(String(close.staff_id))?.name ?? ''),
    }))
    .sort(
      (a, b) =>
        String(b.close.business_date).localeCompare(
          String(a.close.business_date),
        ) || n(b.close.created_at) - n(a.close.created_at),
    );
  const difference = rows.reduce(
    (total, row) => total + n(row.close.difference),
    0,
  );
  const shortRows = rows.filter((row) => n(row.close.difference) < 0);
  const overRows = rows.filter((row) => n(row.close.difference) > 0);
  return {
    rows,
    expected: rows.reduce(
      (total, row) => total + n(row.close.expected_cash),
      0,
    ),
    counted: rows.reduce((total, row) => total + n(row.close.counted_cash), 0),
    difference,
    shortCount: shortRows.length,
    shortTotal: shortRows.reduce(
      (total, row) => total + Math.abs(n(row.close.difference)),
      0,
    ),
    overCount: overRows.length,
    overTotal: overRows.reduce(
      (total, row) => total + n(row.close.difference),
      0,
    ),
  };
}

type ExpenseEntryRaw = {
  id: string;
  date: string;
  categoryId: string;
  payee: string;
  note: string;
  amount: number;
  method: string;
  reverses: boolean;
  createdAt: number;
};

async function expenseReportFor(
  db: BikriDb,
  totals: Map<string, number>,
  entries: readonly ExpenseEntryRaw[],
): Promise<ExpenseReport> {
  const categoryIds = new Set(totals.keys());
  for (const entry of entries) categoryIds.add(entry.categoryId);
  const categories = await byIds(db.expense_categories, [...categoryIds]);
  const total = [...totals.values()].reduce(
    (sumValue, value) => sumValue + value,
    0,
  );
  return {
    total,
    rows: [...totals]
      .filter(([, amount]) => amount !== 0)
      .map(([id, amount]) => ({
        category: categories.get(id) ?? null,
        amount,
        shareBp: total > 0 ? mulDivRound(amount, 10000, total) : 0,
      }))
      .sort((a, b) => b.amount - a.amount),
    entries: [...entries]
      .sort(
        (a, b) =>
          b.date.localeCompare(a.date) ||
          b.createdAt - a.createdAt ||
          b.id.localeCompare(a.id),
      )
      .map((entry) => ({
        id: entry.id,
        date: entry.date,
        category: categories.get(entry.categoryId) ?? null,
        payee: entry.payee,
        note: entry.note,
        amount: entry.amount,
        method: entry.method,
        reverses: entry.reverses,
      })),
  };
}

type SaleAggregateRows = Pick<
  ReportDayRun,
  | 'sales'
  | 'saleLines'
  | 'refunds'
  | 'relatedRefundLines'
  | 'originalLines'
  | 'originalSales'
>;

/** Fold one bounded run of rows into Products/Staff aggregates without retaining them. */
function accumulateSaleAggregates(
  target: ReportSaleAggregates,
  range: ReportRange,
  rows: SaleAggregateRows,
): void {
  const { productAgg, staffAgg } = target;
  const allSalesById = new Map<string, SyncedRow>();
  const salesById = new Map<string, SyncedRow>();
  for (const sale of rows.sales) {
    if (sale.status === 'void') continue;
    const id = String(sale.id);
    allSalesById.set(id, sale);
    if (inRange(sale, range)) salesById.set(id, sale);
  }
  const linesBySale = new Map<string, SyncedRow[]>();
  for (const line of rows.saleLines) {
    const key = String(line.sale_id);
    if (!salesById.has(key)) continue;
    const list = linesBySale.get(key) ?? [];
    list.push(line);
    linesBySale.set(key, list);
  }
  for (const sale of salesById.values()) {
    const total = n(sale.total);
    const saleLinesForSale = linesBySale.get(String(sale.id)) ?? [];
    const staff = staffRowFor(staffAgg, String(sale.staff_id));
    staff.bills += 1;
    staff.sold += total;
    let bundleResidual = 0;
    for (const line of saleLinesForSale) {
      if (line.bundle_id) bundleResidual += n(line.discount);
    }
    staff.discounts +=
      n(sale.item_discount_total) -
      bundleResidual +
      n(sale.bill_discount) +
      n(sale.bundle_discount_total);
    const taxInclusive = sale.tax_inclusive === 1;
    for (const line of saleLinesForSale) {
      const lineRevenueValue = lineRevenue(line, taxInclusive);
      const lineCost = mulDivRound(
        n(line.qty_milli),
        n(line.unit_cost_snapshot),
        1000,
      );
      addProductLine(
        productAgg,
        line,
        n(line.qty_milli),
        lineRevenueValue,
        lineCost,
      );
    }
  }
  const refunds = rows.refunds.filter((refund) => inRange(refund, range));
  if (refunds.length === 0) return;
  for (const refund of refunds) {
    const staff = staffRowFor(staffAgg, String(refund.staff_id));
    staff.refunds += 1;
    staff.refunded += n(refund.amount) + n(refund.udhaar_part);
  }
  const refundById = new Map(refunds.map((refund) => [refund.id, refund]));
  const refundIds = new Set(refunds.map((refund) => String(refund.id)));
  const allRefundLinesBySaleLine = new Map<string, SyncedRow[]>();
  for (const line of rows.relatedRefundLines) {
    const key = String(line.sale_line_id);
    const list = allRefundLinesBySaleLine.get(key) ?? [];
    list.push(line);
    allRefundLinesBySaleLine.set(key, list);
  }
  for (const [lineId, refundLinesForLine] of allRefundLinesBySaleLine) {
    const line = rows.originalLines.get(lineId);
    if (!line) continue;
    const sale =
      allSalesById.get(String(line.sale_id)) ??
      rows.originalSales.get(String(line.sale_id));
    if (!sale) continue;
    const taxInclusive = sale.tax_inclusive === 1;
    const lineRevenueValue = lineRevenue(line, taxInclusive);
    const soldQty = n(line.qty_milli);
    let previous = 0;
    for (const refundLine of [...refundLinesForLine].sort(compareLedger)) {
      const refundId = String(refundLine.refund_id);
      const qty = n(refundLine.qty_milli);
      if (refundIds.has(refundId)) {
        const refund = refundById.get(refundId);
        if (refund) {
          const allocation = recordedRefundAllocation(soldQty, previous, qty);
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
            addProductLine(
              productAgg,
              line,
              -allocation.allocatedMilli,
              -returnedRevenue,
              -returnedCost,
            );
          }
        }
      }
      previous += qty;
    }
  }
}

function dateSegments(dates: readonly string[]): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  let previous = '';
  for (const date of dates) {
    if (
      previous !== '' &&
      (addDays(previous, 1) !== date || current.length >= 14)
    ) {
      if (current.length > 0) segments.push(current);
      current = [];
    }
    current.push(date);
    previous = date;
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/** Fold one streamed run (no sale_lines array) into Products/Staff aggregates. */
async function accumulateStreamedSaleRun(
  db: BikriDb,
  target: ReportSaleAggregates,
  range: ReportRange,
  from: string,
  to: string,
  wanted: ReadonlySet<string>,
  saleRows: readonly SyncedRow[],
  refundsInput: readonly SyncedRow[],
  relatedRefundLines: readonly SyncedRow[],
  originalLines: ReadonlyMap<string, SyncedRow>,
  originalSales: ReadonlyMap<string, SyncedRow>,
): Promise<void> {
  const { productAgg, staffAgg } = target;
  const allSalesById = new Map<string, SyncedRow>();
  const salesById = new Map<string, SyncedRow>();
  for (const sale of saleRows) {
    if (sale.status === 'void') continue;
    const id = String(sale.id);
    allSalesById.set(id, sale);
    if (inRange(sale, range) && wanted.has(String(sale.business_date)))
      salesById.set(id, sale);
  }
  for (const sale of salesById.values()) {
    const staff = staffRowFor(staffAgg, String(sale.staff_id));
    staff.bills += 1;
    staff.sold += n(sale.total);
    staff.discounts +=
      n(sale.item_discount_total) +
      n(sale.bill_discount) +
      n(sale.bundle_discount_total);
  }
  const handleLine = (line: SyncedRow): void => {
    const sale = salesById.get(String(line.sale_id));
    if (!sale) return;
    if (line.bundle_id)
      staffRowFor(staffAgg, String(sale.staff_id)).discounts -= n(
        line.discount,
      );
    const taxInclusive = sale.tax_inclusive === 1;
    addProductLine(
      productAgg,
      line,
      n(line.qty_milli),
      lineRevenue(line, taxInclusive),
      mulDivRound(n(line.qty_milli), n(line.unit_cost_snapshot), 1000),
    );
  };
  if (range.deviceId !== undefined) {
    const ids = [...salesById.keys()];
    for (let at = 0; at < ids.length; at += 100) {
      const chunk = ids.slice(at, at + 100);
      const lines = await db.sale_lines.where('sale_id').anyOf(chunk).toArray();
      for (const line of lines)
        if (wanted.has(String(line.business_date))) handleLine(line);
    }
  } else {
    await db.sale_lines
      .where('business_date')
      .between(from, to, true, true)
      .each((line) => handleLine(line));
  }
  const refunds = refundsInput.filter((refund) => inRange(refund, range));
  if (refunds.length === 0) return;
  for (const refund of refunds) {
    const staff = staffRowFor(staffAgg, String(refund.staff_id));
    staff.refunds += 1;
    staff.refunded += n(refund.amount) + n(refund.udhaar_part);
  }
  const refundById = new Map(refunds.map((refund) => [refund.id, refund]));
  const refundIds = new Set(refunds.map((refund) => String(refund.id)));
  const allRefundLinesBySaleLine = new Map<string, SyncedRow[]>();
  for (const line of relatedRefundLines) {
    const key = String(line.sale_line_id);
    const list = allRefundLinesBySaleLine.get(key) ?? [];
    list.push(line);
    allRefundLinesBySaleLine.set(key, list);
  }
  for (const [lineId, refundLinesForLine] of allRefundLinesBySaleLine) {
    const line = originalLines.get(lineId);
    if (!line) continue;
    const sale =
      allSalesById.get(String(line.sale_id)) ??
      originalSales.get(String(line.sale_id));
    if (!sale) continue;
    const taxInclusive = sale.tax_inclusive === 1;
    const lineRevenueValue = lineRevenue(line, taxInclusive);
    const soldQty = n(line.qty_milli);
    let previous = 0;
    for (const refundLine of [...refundLinesForLine].sort(compareLedger)) {
      const refundId = String(refundLine.refund_id);
      const qty = n(refundLine.qty_milli);
      if (refundIds.has(refundId)) {
        const refund = refundById.get(refundId);
        if (refund) {
          const allocation = recordedRefundAllocation(soldQty, previous, qty);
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
            addProductLine(
              productAgg,
              line,
              -allocation.allocatedMilli,
              -returnedRevenue,
              -returnedCost,
            );
          }
        }
      }
      previous += qty;
    }
  }
}

/**
 * Product/Staff aggregates for selected dates only (the days whose daily totals were
 * already cached). Each month is split into consecutive runs so no untouched day is read.
 */
async function loadSaleAggregatesForDates(
  db: BikriDb,
  range: ReportRange,
  dates: readonly string[],
  target: ReportSaleAggregates,
): Promise<void> {
  if (dates.length === 0) return;
  for (const chunk of monthChunks(range.from, range.to)) {
    const chunkDates = dates.filter(
      (date) => date >= chunk.from && date <= chunk.to,
    );
    if (chunkDates.length === 0) continue;
    for (const run of dateSegments(chunkDates)) {
      const from = run[0] as string;
      const to = run[run.length - 1] as string;
      const wanted = new Set(run);
      const saleQuery =
        range.deviceId !== undefined
          ? db.sales
              .where('[device_id+business_date]')
              .between([range.deviceId, from], [range.deviceId, to], true, true)
          : db.sales.where('business_date').between(from, to, true, true);
      const [saleRows, refundRows] = await Promise.all([
        saleQuery.toArray(),
        db.refunds
          .where('business_date')
          .between(from, to, true, true)
          .toArray(),
      ]);
      const sales = saleRows.filter(
        (sale) =>
          wanted.has(String(sale.business_date)) &&
          sale.status !== 'void' &&
          inRange(sale, range),
      );
      const saleIds = new Set(sales.map((sale) => String(sale.id)));
      const refunds = refundRows.filter((refund) =>
        wanted.has(String(refund.business_date)),
      );
      let relatedRefundLines: SyncedRow[] = [];
      let originalLines = new Map<string, SyncedRow>();
      let originalSales = new Map<string, SyncedRow>();
      if (refunds.length > 0) {
        const refundIds = new Set(refunds.map((refund) => String(refund.id)));
        const refundLines = (
          await db.refund_lines
            .where('business_date')
            .between(from, to, true, true)
            .toArray()
        ).filter((line) => refundIds.has(String(line.refund_id)));
        const touchedLineIds = unique(
          refundLines.map((line) => String(line.sale_line_id)),
        );
        relatedRefundLines = await rowsAnyOfChunked(
          db.refund_lines,
          'sale_line_id',
          touchedLineIds,
        );
        originalLines = await byIds(db.sale_lines, touchedLineIds);
        const originalSaleIds = unique(
          [...originalLines.values()].map((line) => String(line.sale_id)),
        ).filter((id) => !saleIds.has(id));
        originalSales = await byIds(db.sales, originalSaleIds);
      }
      await accumulateStreamedSaleRun(
        db,
        target,
        range,
        from,
        to,
        wanted,
        sales,
        refunds,
        relatedRefundLines,
        originalLines,
        originalSales,
      );
    }
  }
}

async function expenseReportRange(
  db: BikriDb,
  range: ReportRange,
): Promise<ExpenseReport> {
  const expenseTotals = new Map<string, number>();
  const expenseEntries: ExpenseEntryRaw[] = [];
  for (const chunk of monthChunks(range.from, range.to)) {
    const expenses = (
      await db.expenses
        .where('business_date')
        .between(chunk.from, chunk.to, true, true)
        .toArray()
    ).filter((expense) => inRange(expense, range));
    for (const expense of expenses) {
      const amount = n(expense.amount) * (expense.reverses_id ? -1 : 1);
      const category = String(expense.category_id);
      expenseTotals.set(category, (expenseTotals.get(category) ?? 0) + amount);
      expenseEntries.push({
        id: String(expense.id),
        date: String(expense.business_date),
        categoryId: category,
        payee: String(expense.payee ?? ''),
        note: String(expense.note ?? ''),
        amount,
        method: String(expense.method ?? 'cash'),
        reverses: Boolean(expense.reverses_id),
        createdAt: n(expense.created_at),
      });
    }
  }
  return expenseReportFor(db, expenseTotals, expenseEntries);
}
