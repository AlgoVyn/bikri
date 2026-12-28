import type { BikriDb } from '@bikri/db';
import type { ReportDetailSection } from '../data/reportBundle.ts';

export type ReportDomain =
  | 'sales'
  | 'stock'
  | 'udhaar'
  | 'dayClose'
  | 'expense'
  | 'meta';

export type ReportDomainVersions = Record<ReportDomain, number>;

export const EMPTY_REPORT_VERSIONS: ReportDomainVersions = {
  sales: 0,
  stock: 0,
  udhaar: 0,
  dayClose: 0,
  expense: 0,
  meta: 0,
};

export const REPORT_DOMAINS: readonly ReportDomain[] = [
  'sales',
  'stock',
  'udhaar',
  'dayClose',
  'expense',
  'meta',
];

/** Every report bundle includes the summary and its shop tax-rate flag. */
export const SUMMARY_REPORT_DOMAINS: readonly ReportDomain[] = [
  'sales',
  'expense',
  'meta',
];

const DETAIL_REPORT_DOMAINS: Record<
  ReportDetailSection,
  readonly ReportDomain[]
> = {
  products: ['stock'],
  stock: ['stock'],
  udhaar: ['udhaar'],
  staff: [],
  day_closes: ['dayClose'],
  expenses: [],
};

/** Domains a worker request for these detail sections (or summary only) depends on. */
export function reportBundleDomains(
  detail: readonly ReportDetailSection[] | null,
): ReportDomain[] {
  const domains = new Set<ReportDomain>(SUMMARY_REPORT_DOMAINS);
  if (detail !== null) {
    for (const section of detail) {
      for (const domain of DETAIL_REPORT_DOMAINS[section]) domains.add(domain);
    }
  }
  return REPORT_DOMAINS.filter((domain) => domains.has(domain));
}

export function reportVersionsKey(
  versions: ReportDomainVersions,
  domains: readonly ReportDomain[],
): string {
  return domains.map((domain) => versions[domain]).join(':');
}

/**
 * Table probes per report domain. Each list must cover every table the tabs in
 * that domain read; Dexie liveQuery then invalidates only affected reports.
 */
export const REPORT_DOMAIN_READS: Record<
  ReportDomain,
  readonly ((db: BikriDb) => Promise<unknown>)[]
> = {
  sales: [
    (db) => db.sales.toCollection().first(),
    (db) => db.sale_lines.toCollection().first(),
    (db) => db.payments.toCollection().first(),
    (db) => db.refunds.toCollection().first(),
    (db) => db.refund_lines.toCollection().first(),
    (db) => db.sale_voids.toCollection().first(),
  ],
  stock: [
    (db) => db.stock_movements.toCollection().first(),
    (db) => db.stock_levels.toCollection().first(),
    (db) => db.products.toCollection().first(),
    (db) => db.categories.toCollection().first(),
    (db) => db.supplier_returns.toCollection().first(),
    (db) => db.supplier_return_lines.toCollection().first(),
    (db) => db.suppliers.toCollection().first(),
  ],
  udhaar: [
    (db) => db.ledger_entries.toCollection().first(),
    (db) => db.party_balances.toCollection().first(),
    (db) => db.customers.toCollection().first(),
    (db) => db.promises.toCollection().first(),
  ],
  dayClose: [(db) => db.day_closes.toCollection().first()],
  expense: [
    (db) => db.expenses.toCollection().first(),
    (db) => db.expense_categories.toCollection().first(),
  ],
  meta: [
    (db) => db.staff.toCollection().first(),
    (db) => db.devices.toCollection().first(),
    (db) => db.shop.get('shop'),
  ],
};
