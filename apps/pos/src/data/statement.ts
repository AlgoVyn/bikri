import type { BikriDb, PartyBalance, PartyType, SyncedRow } from '@bikri/db';
import type { Table } from 'dexie';
import { csvCell, qtyCsv, rupeesCsv } from '../lib/csv.ts';
import { formatShopMoney } from '../lib/money.ts';
import type { TableSource } from './caches.ts';

const n = (value: unknown): number => Number(value ?? 0);

/** One component row of a whole-bundle item (unpriced on customer statements). */
export type StatementItemComponent = {
  name: string;
  qtyMilli: number;
};

/** One sale/purchase line included in a detailed statement export. */
export type StatementItem = {
  name: string;
  qtyMilli: number;
  /** List/selling unit price in paisa. */
  unitPrice: number;
  /** Line net in paisa, before the bill-level discount/tax allocation. */
  amount: number;
  /** Present for a whole-bundle header: component names/quantities, no prices. */
  bundleComponents?: readonly StatementItemComponent[];
};

/** Localized item-line templates (all three languages come from i18n keys). */
export type StatementItemLabels = {
  line: string;
  bundle: string;
  component: string;
};

/** Shared English templates for tests and explicit fallbacks; UI passes translated ones. */
export const DEFAULT_STATEMENT_ITEM_LABELS: StatementItemLabels = {
  line: '{{name}} × {{qty}} · {{unitPrice}} each — {{amount}}',
  bundle: '{{name}} × {{qty}} — {{amount}}',
  component: '{{name}} × {{qty}}',
};

function fillTemplate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(/\{\{(\w+)\}\}/gu, (match, name: string) =>
    Object.hasOwn(values, name) ? (values[name] as string) : match,
  );
}

/**
 * Rendered statement item lines; a bundle header is followed by unpriced components
 * unless the shop hides bundle items on customer documents.
 */
export function statementItemLines(
  item: StatementItem,
  labels: StatementItemLabels,
  showBundleItems = true,
): string[] {
  if (item.bundleComponents && item.bundleComponents.length > 0) {
    const header = fillTemplate(labels.bundle, {
      name: item.name,
      qty: qtyCsv(item.qtyMilli),
      amount: formatShopMoney(item.amount),
    });
    if (!showBundleItems) return [header];
    return [
      header,
      ...item.bundleComponents.map(
        (component) =>
          `  ${fillTemplate(labels.component, {
            name: component.name,
            qty: qtyCsv(component.qtyMilli),
          })}`,
      ),
    ];
  }
  return [
    fillTemplate(labels.line, {
      name: item.name,
      qty: qtyCsv(item.qtyMilli),
      unitPrice: formatShopMoney(item.unitPrice),
      amount: formatShopMoney(item.amount),
    }),
  ];
}

/** One bill-detail line used by CSV, PDF/PNG and thermal printing. */
export function statementItemLabel(
  item: StatementItem,
  labels: StatementItemLabels,
  showBundleItems = true,
): string {
  return statementItemLines(item, labels, showBundleItems).join('\n');
}

export type StatementCsvRow = {
  date: string;
  description: string;
  /** Payment reference (payment rows only); notes intentionally stay out of exports. */
  reference?: string;
  debit: number;
  credit: number;
  balance: number;
  items?: readonly StatementItem[];
};

export type PartyStatementRange = { from: string; to: string };

/** The cached balance row for one party, if the caches have been built. */
export function partyBalanceFor(
  src: TableSource,
  partyType: PartyType,
  partyId: string,
): Promise<PartyBalance | undefined> {
  return (src.table('party_balances') as Table<PartyBalance>).get([
    partyType,
    partyId,
  ]);
}

export function partyBalance(
  db: Pick<BikriDb, 'party_balances'>,
  partyType: PartyType,
  partyId: string,
): Promise<number> {
  return db.party_balances
    .get([partyType, partyId])
    .then((row) => row?.balance ?? 0);
}

/** Every cached balance of one party type, keyed by party id. */
export async function partyBalancesOf(
  src: TableSource,
  partyType: PartyType,
): Promise<Map<string, PartyBalance>> {
  const rows = await (src.table('party_balances') as Table<PartyBalance>)
    .where('[party_type+party_id]')
    .between([partyType, ''], [partyType, '\uffff'])
    .toArray();
  return new Map(rows.map((row) => [row.party_id, row]));
}

/** The ledger index both statements page through. */
export function statementLedger(src: TableSource) {
  return (src.table('ledger_entries') as Table<SyncedRow>).where(
    '[party_type+party_id+business_date+created_at]',
  );
}

export function partyLedgerBounds(
  partyType: PartyType,
  partyId: string,
  range?: PartyStatementRange,
): [[PartyType, string, string, number], [PartyType, string, string, number]] {
  return [
    [partyType, partyId, range?.from ?? '0000-01-01', 0],
    [partyType, partyId, range?.to ?? '9999-12-31', Number.MAX_SAFE_INTEGER],
  ];
}

/** Page size and whether the statement is paged at all. */
export function statementPaging(
  range: PartyStatementRange | undefined,
  limit: number,
): { paged: boolean; take: number } {
  return {
    paged: range === undefined && Number.isFinite(limit),
    take: Math.max(1, Math.floor(limit)) + 1,
  };
}

/**
 * Cuts an over-fetched newest-first page to the requested size and keeps the
 * descending date order (newest first) every statement history uses.
 */
export function statementPage(
  page: readonly SyncedRow[],
  limit: number,
  paged: boolean,
): { entries: SyncedRow[]; hasMore: boolean } {
  const hasMore = paged && page.length > limit;
  const entries = (hasMore ? page.slice(0, limit) : [...page]).sort(
    (a, b) =>
      String(b.business_date).localeCompare(String(a.business_date)) ||
      n(b.created_at) - n(a.created_at) ||
      String(b.id).localeCompare(String(a.id)),
  );
  return { entries, hasMore };
}

/**
 * Running balances for a descending statement page. A historical range passes
 * its opening balance and walks forward from the oldest row; an all-time page
 * starts from today's balance at the newest row and walks backwards, so
 * neither reads every earlier entry.
 */
export function statementBalances(
  entries: readonly SyncedRow[],
  balance: number,
  openingBalance?: number,
): { balances: number[]; openingBalance: number } {
  const balances = new Array<number>(entries.length);
  let running = openingBalance ?? balance;
  if (openingBalance !== undefined) {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      running += n(entries[index]?.amount);
      balances[index] = running;
    }
    return { balances, openingBalance };
  }
  for (let index = 0; index < entries.length; index += 1) {
    balances[index] = running;
    running -= n(entries[index]?.amount);
  }
  return { balances, openingBalance: running };
}

/** Customer/supplier statement CSV with the shared item-line expansion. */
export function statementCsvRows(
  rows: readonly StatementCsvRow[],
  debitHeader: string,
  creditHeader: string,
  itemLabels: StatementItemLabels,
  showBundleItems = true,
): string {
  const header = [
    'date',
    'description',
    'reference',
    debitHeader,
    creditHeader,
    'balance',
  ];
  const lines = rows.flatMap((row) => {
    const main = [
      row.date,
      row.description,
      row.reference ?? '',
      rupeesCsv(row.debit),
      rupeesCsv(row.credit),
      rupeesCsv(row.balance),
    ];
    const items = (row.items ?? []).flatMap((item) =>
      statementItemLines(item, itemLabels, showBundleItems).map((text) => [
        '',
        `  ${text}`,
        '',
        '',
        '',
        '',
      ]),
    );
    return [main, ...items];
  });
  return [header.join(',')]
    .concat(lines.map((line) => line.map(csvCell).join(',')))
    .join('\r\n');
}
