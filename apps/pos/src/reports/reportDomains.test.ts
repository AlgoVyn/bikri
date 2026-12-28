import type { BikriDb } from '@bikri/db';
import { describe, expect, it } from 'vitest';
import {
  REPORT_DOMAIN_READS,
  type ReportDomain,
  reportBundleDomains,
} from './reportDomains.ts';

async function probedTables(domain: ReportDomain): Promise<string[]> {
  const tables = new Set<string>();
  const db = new Proxy(
    {},
    {
      get(_target, property) {
        const table = String(property);
        tables.add(table);
        return {
          toCollection: () => ({ first: async () => undefined }),
          get: async () => undefined,
        };
      },
    },
  ) as unknown as BikriDb;
  for (const read of REPORT_DOMAIN_READS[domain]) await read(db);
  return [...tables].sort();
}

describe('report domain probes', () => {
  it('observes every table used by Stock and Products reports', async () => {
    expect(await probedTables('stock')).toEqual([
      'categories',
      'products',
      'stock_levels',
      'stock_movements',
      'supplier_return_lines',
      'supplier_returns',
      'suppliers',
    ]);
  });

  it('observes every table used by the Udhaar report', async () => {
    expect(await probedTables('udhaar')).toEqual([
      'customers',
      'ledger_entries',
      'party_balances',
      'promises',
    ]);
  });

  it('scopes worker cache invalidation to the domains each tab reads', () => {
    expect(reportBundleDomains(null)).toEqual(['sales', 'expense', 'meta']);
    expect(reportBundleDomains(['products'])).toEqual([
      'sales',
      'stock',
      'expense',
      'meta',
    ]);
    expect(reportBundleDomains(['udhaar'])).toEqual([
      'sales',
      'udhaar',
      'expense',
      'meta',
    ]);
    expect(reportBundleDomains(['staff'])).toEqual([
      'sales',
      'expense',
      'meta',
    ]);
  });
});
