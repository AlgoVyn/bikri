/** Local data revision used by the shop exporter to detect concurrent writes. */
import { newId } from '@bikri/core';
import type { BikriDb } from '@bikri/db';
import type { Table, Transaction } from 'dexie';

export const DATA_REVISION_KEY = 'local_data_revision';
export const STOCK_REVISION_KEY = 'local_stock_revision';
export const PARTY_REVISION_KEY = 'local_party_revision';

const STOCK_CACHE_TABLES = new Set([
  'stock_movements',
  'sale_lines',
  'sale_voids',
  'stock_levels',
]);
const PARTY_CACHE_TABLES = new Set([
  'ledger_entries',
  'purchases',
  'party_balances',
  'suppliers',
]);

type KvRow = { key: string; value: unknown };

/**
 * Advance the local revision (and the affected cache-domain revisions) in the same
 * Dexie transaction as the data write. When `tables` is omitted both cache domains
 * advance, so sync/recovery paths that do not track tables still converge (H9).
 */
export async function bumpDataRevision(
  tx: Transaction,
  tables?: Iterable<string>,
): Promise<void> {
  if (!tx.storeNames.includes('kv')) return;
  const kv = tx.table('kv') as Table<KvRow, string>;
  await kv.put({ key: DATA_REVISION_KEY, value: newId() });
  if (tables === undefined) {
    await kv.bulkPut([
      { key: STOCK_REVISION_KEY, value: newId() },
      { key: PARTY_REVISION_KEY, value: newId() },
    ]);
    return;
  }
  let touchesStock = false;
  let touchesParty = false;
  for (const table of tables) {
    if (STOCK_CACHE_TABLES.has(table)) touchesStock = true;
    if (PARTY_CACHE_TABLES.has(table)) touchesParty = true;
  }
  const puts: KvRow[] = [];
  if (touchesStock) puts.push({ key: STOCK_REVISION_KEY, value: newId() });
  if (touchesParty) puts.push({ key: PARTY_REVISION_KEY, value: newId() });
  if (puts.length > 0) await kv.bulkPut(puts);
}

/** Current revision token, or '' when no local write has recorded one yet. */
export async function readDataRevision(
  db: Pick<BikriDb, 'kv'>,
): Promise<string> {
  const row = (await db.kv.get(DATA_REVISION_KEY)) as
    | { value?: unknown }
    | undefined;
  return typeof row?.value === 'string' ? row.value : '';
}

/** Read the revision inside an existing transaction (for an atomic publish check). */
export async function readDataRevisionIn(tx: Transaction): Promise<string> {
  if (!tx.storeNames.includes('kv')) return '';
  const row = (await (tx.table('kv') as Table<KvRow, string>).get(
    DATA_REVISION_KEY,
  )) as { value?: unknown } | undefined;
  return typeof row?.value === 'string' ? row.value : '';
}

/** Cache-domain revision for stock_levels (rebuildStockCache). */
export async function readStockRevision(
  db: Pick<BikriDb, 'kv'>,
): Promise<string> {
  const row = (await db.kv.get(STOCK_REVISION_KEY)) as
    | { value?: unknown }
    | undefined;
  return typeof row?.value === 'string' ? row.value : '';
}

export async function readStockRevisionIn(tx: Transaction): Promise<string> {
  if (!tx.storeNames.includes('kv')) return '';
  const row = (await (tx.table('kv') as Table<KvRow, string>).get(
    STOCK_REVISION_KEY,
  )) as { value?: unknown } | undefined;
  return typeof row?.value === 'string' ? row.value : '';
}

/** Cache-domain revision for party_balances (rebuildPartyCache). */
export async function readPartyRevision(
  db: Pick<BikriDb, 'kv'>,
): Promise<string> {
  const row = (await db.kv.get(PARTY_REVISION_KEY)) as
    | { value?: unknown }
    | undefined;
  return typeof row?.value === 'string' ? row.value : '';
}

export async function readPartyRevisionIn(tx: Transaction): Promise<string> {
  if (!tx.storeNames.includes('kv')) return '';
  const row = (await (tx.table('kv') as Table<KvRow, string>).get(
    PARTY_REVISION_KEY,
  )) as { value?: unknown } | undefined;
  return typeof row?.value === 'string' ? row.value : '';
}
