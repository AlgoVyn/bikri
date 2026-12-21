import type { BikriDb, PartyBalance, PartyType, SyncedRow } from '@bikri/db';
import type { Table } from 'dexie';
import { csvCell, qtyCsv, rupeesCsv } from '../lib/csv.ts';
import { formatShopMoney } from '../lib/money.ts';
import type { TableSource } from './caches.ts';

const n = (value: unknown): number => Number(value ?? 0);

/** One sale/purchase line included in a detailed statement export. */
export type StatementItem = {
  name: string;
  qtyMilli: number;
  /** List/selling unit price in paisa. */
  unitPrice: number;
  /** Line net in paisa, before the bill-level discount/tax allocation. */
  amount: number;
};

/** One bill-detail line used by CSV, PDF/PNG and thermal printing. */
export function statementItemLabel(item: StatementItem): string {
  return `${item.name} × ${qtyCsv(item.qtyMilli)} · ${formatShopMoney(item.unitPrice)} each — ${formatShopMoney(item.amount)}`;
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
    const items = (row.items ?? []).map((item) => [
      '',
      `  ${statementItemLabel(item)}`,
      '',
      '',
      '',
      '',
    ]);
    return [main, ...items];
  });
  return [header.join(',')]
    .concat(lines.map((line) => line.map(csvCell).join(',')))
    .join('\r\n');
}
