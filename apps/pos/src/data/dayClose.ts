import {
  addDays,
  businessDate,
  computeDayClose,
  type DayCloseInput,
} from '@bikri/core';
import type { BikriDb, SyncedRow } from '@bikri/db';
import type { DayCloseReceipt } from '@bikri/printer';
import type { Table } from 'dexie';
import { csvCell, rupeesCsv2 } from '../lib/csv.ts';
import type { TableSource } from './caches.ts';
import {
  hasConfiguredPrinter,
  type PrinterKv,
  printerKind,
} from './printerConfig.ts';
import { queuePrintJob } from './printJobs.ts';
import type { LedgerContext } from './products.ts';
import { shopTimeZoneValue } from './shopTimeZone.ts';
import { auditLog, writeAction, writeScope } from './write.ts';

const n = (v: unknown): number => Number(v ?? 0);
const TEN_MIN = 10 * 60 * 1000;

export type DayCloseComponents = Omit<DayCloseInput, 'counted_cash'> & {
  cardTotal: number;
  bankTotal: number;
  udhaarGiven: number;
  bills: number;
  refunds: number;
};

export type DayCloseDay = {
  date: string;
  bills: number;
  /** Gross sales billed on this device on this business date. */
  sales: number;
  cashSales: number;
};

export type DayCloseData = {
  components: DayCloseComponents;
  deviceId: string;
  periodStart: number;
  periodEnd: number;
  periodStartDate: string;
  periodEndDate: string;
  /** Inclusive number of business dates covered by the open period. */
  dayCount: number;
  /** Informational per-day totals for the open period, oldest first. */
  days: DayCloseDay[];
  /** Recording dates at/before the last close that have post-close activity. */
  postCloseDates: string[];
  /** Date span of the activity actually included in this period (by recording date). */
  activityFromDate: string | null;
  activityToDate: string | null;
  openingCash: number;
  firstClose: boolean;
  /** The latest close regardless of age, for the stale-form guard. */
  lastClose: SyncedRow | null;
  recentClose: SyncedRow | null;
  expectedCash: number;
};

async function sumPayments(
  src: TableSource,
  deviceId: string,
  start: number,
  now: number,
): Promise<SyncedRow[]> {
  return (src.table('payments') as Table<SyncedRow>)
    .where('[device_id+created_at]')
    .between([deviceId, start], [deviceId, now], false, true)
    .toArray();
}

export type DayCloseInfo = {
  cardTotal: number;
  bankTotal: number;
  udhaarGiven: number;
  bills: number;
  refunds: number;
};

type PeriodSales = {
  sales: SyncedRow[];
  refunds: SyncedRow[];
  /** Udhaar reversed on this till, regardless of when or where the sale was made. */
  voidUdhaar: number;
};

async function loadPeriodSales(
  src: TableSource,
  deviceId: string,
  start: number,
  end: number,
): Promise<PeriodSales> {
  const [sales, refunds, voids] = await Promise.all([
    (src.table('sales') as Table<SyncedRow>)
      .where('[device_id+created_at]')
      .between([deviceId, start], [deviceId, end], false, true)
      .toArray(),
    (src.table('refunds') as Table<SyncedRow>)
      .where('[device_id+created_at]')
      .between([deviceId, start], [deviceId, end], false, true)
      .toArray(),
    (src.table('sale_voids') as Table<SyncedRow>)
      .where('created_at')
      .between(start, end, false, true)
      .filter((voidRow) => voidRow.device_id === deviceId)
      .toArray(),
  ]);
  const voidedSaleIds = [
    ...new Set(
      voids
        .map((voidRow) => String(voidRow.sale_id ?? ''))
        .filter((id) => id !== ''),
    ),
  ];
  const voidedSales =
    voidedSaleIds.length > 0
      ? ((await (src.table('sales') as Table<SyncedRow>).bulkGet(
          voidedSaleIds,
        )) as (SyncedRow | undefined)[])
      : [];
  let voidUdhaar = 0;
  for (const sale of voidedSales) {
    if (!sale) continue;
    voidUdhaar += n(sale.udhaar_amount);
  }
  return { sales, refunds, voidUdhaar };
}

function infoFromPeriod(
  sales: readonly SyncedRow[],
  refunds: readonly SyncedRow[],
  payments: readonly SyncedRow[],
  voidUdhaar = 0,
): DayCloseInfo {
  const saleSum = (method: string) => {
    const inflow = payments
      .filter(
        (p) =>
          p.direction === 'in' && p.purpose === 'sale' && p.method === method,
      )
      .reduce((sum, p) => sum + n(p.amount), 0);
    // Reports net a void's payout and a refund's paid part on the day they happen
    // (07 §9); the informational day-close figures must agree with them.
    const voids = payments
      .filter(
        (p) =>
          p.direction === 'out' && p.purpose === 'void' && p.method === method,
      )
      .reduce((sum, p) => sum + n(p.amount), 0);
    const refunded = refunds
      .filter((r) => String(r.method ?? '') === method)
      .reduce((sum, r) => sum + n(r.amount), 0);
    return inflow - voids - refunded;
  };
  const liveSales = sales.filter((s) => s.status !== 'void');
  return {
    cardTotal: saleSum('card'),
    bankTotal: saleSum('bank_wallet'),
    udhaarGiven:
      sales.reduce((sum, s) => sum + n(s.udhaar_amount), 0) -
      refunds.reduce((sum, r) => sum + n(r.udhaar_part), 0) -
      voidUdhaar,
    bills: liveSales.length,
    refunds: refunds.length,
  };
}

/** Informational totals for a closed period (card, bank, udhaar, bills, refunds). */
export async function dayCloseInfo(
  src: TableSource,
  deviceId: string,
  start: number,
  end: number,
  /** Payments already read for the same device/period; avoids a second range query. */
  paid?: readonly SyncedRow[],
): Promise<DayCloseInfo> {
  const payments = paid ?? (await sumPayments(src, deviceId, start, end));
  const { sales, refunds, voidUdhaar } = await loadPeriodSales(
    src,
    deviceId,
    start,
    end,
  );
  return infoFromPeriod(sales, refunds, payments, voidUdhaar);
}

const DAY_MS = 86_400_000;

function inclusiveDayCount(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return 1;
  }
  return Math.floor((end - start) / DAY_MS) + 1;
}

/** Drawer figures for one device (07 §8, screens/15). */
export async function dayCloseData(
  src: TableSource,
  deviceId: string,
  now = Date.now(),
  openingOverride?: number,
): Promise<DayCloseData> {
  const [lastRow, deviceRow, shop] = await Promise.all([
    (src.table('day_closes') as Table<SyncedRow>)
      .where('[device_id+period_end]')
      .between([deviceId, 0], [deviceId, Number.MAX_SAFE_INTEGER])
      .last(),
    (src.table('devices') as Table<SyncedRow>).get(deviceId),
    (src.table('shop') as Table<SyncedRow>).get('shop'),
  ]);
  const timeZone = shopTimeZoneValue(shop);
  const last = lastRow ?? null;
  const periodStart = last ? n(last.period_end) : n(deviceRow?.created_at);
  // A close recorded while the clock was ahead may be later than `now` after a
  // correction. Keep the period valid instead of hiding that close and double-counting.
  const periodEnd = Math.max(now, periodStart + 1);
  // Stream the open-period tables instead of materialising every row: a till that
  // has not closed for weeks can have thousands of payments/sales in this window.
  let cardIn = 0;
  let cardVoidOut = 0;
  let bankIn = 0;
  let bankVoidOut = 0;
  let cashSales = 0;
  let udhaarCashIn = 0;
  let supplierCashIn = 0;
  let cashRefunds = 0;
  let supplierCashOut = 0;
  let payIns = 0;
  let payOuts = 0;
  let cashExpenses = 0;
  let saleUdhaarGiven = 0;
  let bills = 0;
  let refundCount = 0;
  let refundUdhaar = 0;
  let refundCard = 0;
  let refundBank = 0;
  let earliestActivity: number | null = null;
  const dayByDate = new Map<string, DayCloseDay>();
  const dayFor = (createdAt: unknown): DayCloseDay => {
    const date = businessDate(Number(createdAt ?? 0), timeZone);
    let day = dayByDate.get(date);
    if (!day) {
      day = { date, bills: 0, sales: 0, cashSales: 0 };
      dayByDate.set(date, day);
    }
    return day;
  };
  const markActivity = (createdAt: unknown): void => {
    const at = n(createdAt);
    if (at > 0 && (earliestActivity === null || at < earliestActivity))
      earliestActivity = at;
  };
  const voidedSaleIds = new Set<string>();
  await Promise.all([
    (src.table('payments') as Table<SyncedRow>)
      .where('[device_id+created_at]')
      .between([deviceId, periodStart], [deviceId, periodEnd], false, true)
      .each((p) => {
        markActivity(p.created_at);
        const method = String(p.method ?? '');
        const amount = n(p.amount);
        if (p.direction === 'in' && p.purpose === 'sale') {
          if (method === 'cash') {
            cashSales += amount;
            dayFor(p.created_at).cashSales += amount;
          } else if (method === 'card') cardIn += amount;
          else if (method === 'bank_wallet') bankIn += amount;
        } else if (p.direction === 'out' && p.purpose === 'void') {
          if (method === 'card') cardVoidOut += amount;
          else if (method === 'bank_wallet') bankVoidOut += amount;
        }
        if (method !== 'cash') return;
        if (p.direction === 'in' && p.purpose === 'customer_payment')
          udhaarCashIn += amount;
        else if (p.direction === 'in' && p.purpose === 'supplier_refund')
          supplierCashIn += amount;
        else if (
          p.direction === 'out' &&
          (p.purpose === 'refund' || p.purpose === 'void')
        )
          cashRefunds += amount;
        else if (
          p.direction === 'out' &&
          (p.purpose === 'supplier_payment' ||
            p.purpose === 'purchase_paid_now')
        )
          supplierCashOut += amount;
      }),
    (src.table('cash_moves') as Table<SyncedRow>)
      .where('[device_id+created_at]')
      .between([deviceId, periodStart], [deviceId, periodEnd], false, true)
      .each((move) => {
        markActivity(move.created_at);
        if (move.kind === 'pay_in') payIns += n(move.amount);
        else if (move.kind === 'pay_out') payOuts += n(move.amount);
      }),
    (src.table('expenses') as Table<SyncedRow>)
      .where('[device_id+created_at]')
      .between([deviceId, periodStart], [deviceId, periodEnd], false, true)
      .each((expense) => {
        markActivity(expense.created_at);
        if (String(expense.method ?? '') !== 'cash') return;
        cashExpenses += n(expense.amount) * (expense.reverses_id ? -1 : 1);
      }),
    (src.table('sales') as Table<SyncedRow>)
      .where('[device_id+created_at]')
      .between([deviceId, periodStart], [deviceId, periodEnd], false, true)
      .each((sale) => {
        markActivity(sale.created_at);
        saleUdhaarGiven += n(sale.udhaar_amount);
        if (sale.status === 'void') return;
        bills += 1;
        const day = dayFor(sale.created_at);
        day.bills += 1;
        day.sales += n(sale.total);
      }),
    (src.table('refunds') as Table<SyncedRow>)
      .where('[device_id+created_at]')
      .between([deviceId, periodStart], [deviceId, periodEnd], false, true)
      .each((refund) => {
        markActivity(refund.created_at);
        refundCount += 1;
        refundUdhaar += n(refund.udhaar_part);
        const method = String(refund.method ?? '');
        if (method === 'card') refundCard += n(refund.amount);
        else if (method === 'bank_wallet') refundBank += n(refund.amount);
      }),
    (src.table('sale_voids') as Table<SyncedRow>)
      .where('created_at')
      .between(periodStart, periodEnd, false, true)
      .each((voidRow) => {
        if (voidRow.device_id !== deviceId) return;
        const id = String(voidRow.sale_id ?? '');
        if (id !== '') voidedSaleIds.add(id);
      }),
  ]);
  let voidUdhaar = 0;
  if (voidedSaleIds.size > 0) {
    const voidedSales = (await (src.table('sales') as Table<SyncedRow>).bulkGet(
      [...voidedSaleIds],
    )) as (SyncedRow | undefined)[];
    for (const sale of voidedSales)
      if (sale) voidUdhaar += n(sale.udhaar_amount);
  }
  const info: DayCloseInfo = {
    cardTotal: cardIn - cardVoidOut - refundCard,
    bankTotal: bankIn - bankVoidOut - refundBank,
    udhaarGiven: saleUdhaarGiven - refundUdhaar - voidUdhaar,
    bills,
    refunds: refundCount,
  };
  const components: DayCloseComponents = {
    opening_cash: last ? n(last.counted_cash) : (openingOverride ?? 0),
    cash_sales: cashSales,
    udhaar_cash_in: udhaarCashIn,
    pay_ins: payIns,
    supplier_cash_in: supplierCashIn,
    cash_refunds: cashRefunds,
    cash_expenses: cashExpenses,
    supplier_cash_out: supplierCashOut,
    pay_outs: payOuts,
    cardTotal: info.cardTotal,
    bankTotal: info.bankTotal,
    udhaarGiven: info.udhaarGiven,
    bills: info.bills,
    refunds: info.refunds,
  };
  const expected = computeDayClose({ ...components, counted_cash: 0 });
  const periodEndDate = businessDate(periodEnd, timeZone);
  let periodStartDate: string;
  let dayCount: number;
  if (last) {
    // The previous close covered its own business date; count only the unclosed
    // business dates after it. A normal next-day close is one day, not the two
    // calendar dates its timestamp span touches.
    const firstOpenDate = addDays(businessDate(periodStart, timeZone), 1);
    if (firstOpenDate <= periodEndDate) {
      periodStartDate = firstOpenDate;
      dayCount = inclusiveDayCount(firstOpenDate, periodEndDate);
    } else {
      periodStartDate = periodEndDate;
      dayCount = 1;
    }
  } else {
    // A first close on a dev/test till may have no `devices.created_at`; fall back
    // to its earliest recorded activity instead of showing a span since 1970.
    if (periodStart <= 0 && earliestActivity === null) {
      // all streams completed above; earliestActivity stays null only when empty
    }
    periodStartDate = businessDate(
      periodStart > 0 ? periodStart : (earliestActivity ?? periodEnd),
      timeZone,
    );
    dayCount = inclusiveDayCount(periodStartDate, periodEndDate);
  }
  const days = [...dayByDate.values()].sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  const lastCloseDate =
    last !== null
      ? typeof last.business_date === 'string' && last.business_date !== ''
        ? last.business_date
        : businessDate(periodStart, timeZone)
      : null;
  const postCloseDates =
    lastCloseDate === null
      ? []
      : days
          .map((day) => day.date)
          .filter((date) => date <= lastCloseDate)
          .sort();
  return {
    components,
    deviceId,
    periodStart,
    periodEnd,
    periodStartDate,
    periodEndDate,
    dayCount,
    days,
    postCloseDates,
    activityFromDate: days[0]?.date ?? null,
    activityToDate: days[days.length - 1]?.date ?? null,
    openingCash: components.opening_cash,
    firstClose: !last,
    lastClose: last,
    recentClose: last && now - n(last.created_at) < TEN_MIN ? last : null,
    expectedCash: expected.expected_cash,
  };
}

export type CloseDayInput = {
  dayCloseId: string;
  countedCash: number;
  denominations?: Record<string, number> | null;
  note?: string;
  /** First close only: opening float. */
  openingCash?: number;
  /** The period start the form was showing; a newer close means another tab finished first. */
  expectedPeriodStart?: number;
};

export type CloseDayOptions = {
  now?: number;
  print?: boolean;
};

/** Close recipe: one `day_closes` row plus the difference audit (screens/15). */
export async function closeDay(
  db: BikriDb,
  input: CloseDayInput,
  ctx: LedgerContext,
  options: CloseDayOptions = {},
): Promise<SyncedRow> {
  const existing = await db.day_closes.get(input.dayCloseId);
  if (existing) return existing;
  if (!Number.isSafeInteger(input.countedCash) || input.countedCash < 0)
    throw new RangeError('counted cash must be non-negative');
  const now = options.now ?? Date.now();
  const row = await writeAction(
    db,
    async (w) => {
      const duplicate = (await w.table('day_closes').get(input.dayCloseId)) as
        | SyncedRow
        | undefined;
      if (duplicate) return duplicate;
      const data = await dayCloseData(w, ctx.device_id, now, input.openingCash);
      // Two tabs can prepare the same period. If a close finished after this form
      // captured its period, return that close instead of appending an empty period
      // with a second counted amount.
      if (
        input.expectedPeriodStart !== undefined &&
        data.lastClose &&
        n(data.lastClose.period_end) > input.expectedPeriodStart
      )
        return data.lastClose;
      const result = computeDayClose({
        ...data.components,
        counted_cash: input.countedCash,
      });
      const note = (input.note ?? '').trim().slice(0, 200);
      if (Math.abs(result.difference) >= 10_000 && note === '')
        throw new RangeError(
          'note required for a difference of Rs 100 or more',
        );
      const shop = await (
        w.table('shop') as Table<{ id: string; timezone?: string }>
      ).get('shop');
      const tz = shopTimeZoneValue(shop);
      // The clock can be corrected backwards after a close recorded in the future. The
      // period must still start where that close ended and end after it (the Worker
      // rejects `period_start > period_end` and requires `period_end = created_at`),
      // so clamp the close time instead of writing an unclosable period (SYNC-H3).
      const closeAt = Math.max(now, data.periodStart + 1);
      const dayClose: SyncedRow = {
        id: input.dayCloseId,
        device_id: ctx.device_id,
        branch_id: ctx.branch_id,
        staff_id: ctx.staff_id,
        business_date: businessDate(closeAt, tz),
        period_start: data.periodStart,
        period_end: closeAt,
        opening_cash: result.opening_cash,
        cash_sales: result.cash_sales,
        udhaar_cash_in: result.udhaar_cash_in,
        pay_ins: result.pay_ins,
        supplier_cash_in: result.supplier_cash_in,
        cash_refunds: result.cash_refunds,
        cash_expenses: result.cash_expenses,
        supplier_cash_out: result.supplier_cash_out,
        pay_outs: result.pay_outs,
        expected_cash: result.expected_cash,
        counted_cash: result.counted_cash,
        difference: result.difference,
        // Snapshot the informational totals so a reprint cannot change after a late
        // sync, void or refund (the cash components above are already stored).
        card_total: data.components.cardTotal,
        bank_total: data.components.bankTotal,
        udhaar_given: data.components.udhaarGiven,
        bills: data.components.bills,
        refunds: data.components.refunds,
        denominations_json: input.denominations
          ? JSON.stringify(input.denominations)
          : null,
        note,
        created_at: closeAt,
      };
      await w.insert('day_closes', dayClose);
      if (Math.abs(result.difference) >= 10_000)
        await auditLog(w, {
          action: 'day_close_difference',
          entity: 'day_closes',
          entity_id: input.dayCloseId,
          before_json: null,
          after_json: JSON.stringify({
            difference: result.difference,
            note,
          }),
          device_id: ctx.device_id,
          staff_id: ctx.staff_id,
          created_at: closeAt,
        });
      return dayClose;
    },
    {
      now,
      actor: ctx.staff_id,
      tables: writeScope(
        'day_closes',
        'devices',
        'payments',
        'cash_moves',
        'expenses',
        'sales',
        'refunds',
        'sale_voids',
        'shop',
        'audit_log',
      ),
    },
  );
  // The close is committed; a print-queue failure must not make the caller retry with a
  // new dayCloseId and create a second close.
  if (options.print !== false && String(row.id) === input.dayCloseId) {
    try {
      const printer = ((await db.kv.get('printer'))?.value ??
        null) as PrinterKv | null;
      // A missing printer config is not a configured printer: queueing a phantom
      // job here would print an old Z-report once a printer is finally added.
      if (
        hasConfiguredPrinter(printer) &&
        printerKind(printer) !== 'a4' &&
        printer?.print_day_close !== false
      )
        await queueDayClosePrint(db, String(row.id), {
          now: Number(row.period_end) || now,
        });
    } catch {
      // Printing is optional; the close itself is already saved.
    }
  }
  return row;
}

/** Queues the Z-report; the print service builds it from the stored close. */
export async function queueDayClosePrint(
  db: BikriDb,
  dayCloseId: string,
  options: { now?: number } = {},
): Promise<string> {
  return queuePrintJob(
    db,
    { day_close_id: dayCloseId, kind: 'day_close' },
    options.now,
  );
}

/** CSV of one closed drawer; amounts in rupees with two decimals (screens/15). */
export function dayCloseCsv(
  receipt: DayCloseReceipt,
  businessDateValue: string,
  timeZone: string,
): string {
  const when = (at: number): string =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .format(at)
      .replace(', ', ' ');
  const header = [
    'date',
    'device',
    'cashier',
    'period_start',
    'period_end',
    'opening',
    'cash_sales',
    'udhaar_in',
    'pay_ins',
    'supplier_in',
    'refunds',
    'expenses',
    'supplier_out',
    'pay_outs',
    'expected',
    'counted',
    'difference',
    'card',
    'bank',
    'udhaar_given',
    'bills',
    'refunds_count',
    'note',
  ];
  const row = [
    businessDateValue,
    receipt.deviceName,
    receipt.staffName ?? '',
    when(receipt.periodStart),
    when(receipt.periodEnd),
    rupeesCsv2(receipt.openingCash),
    rupeesCsv2(receipt.cashSales),
    rupeesCsv2(receipt.udhaarCashIn),
    rupeesCsv2(receipt.payIns),
    rupeesCsv2(receipt.supplierCashIn),
    rupeesCsv2(receipt.cashRefunds),
    rupeesCsv2(receipt.cashExpenses),
    rupeesCsv2(receipt.supplierCashOut),
    rupeesCsv2(receipt.payOuts),
    rupeesCsv2(receipt.expectedCash),
    rupeesCsv2(receipt.countedCash),
    rupeesCsv2(receipt.difference),
    rupeesCsv2(receipt.cardTotal),
    rupeesCsv2(receipt.bankTotal),
    rupeesCsv2(receipt.udhaarGiven),
    String(receipt.bills),
    String(receipt.refunds),
    receipt.note,
  ];
  return `${[header.join(',')]
    .concat([row.map(csvCell).join(',')])
    .join('\r\n')}\r\n`;
}
