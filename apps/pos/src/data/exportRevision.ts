/** Local data revision used by the shop exporter to detect concurrent writes. */
import { newId } from '@bikri/core';
import type { BikriDb } from '@bikri/db';
import type { Table, Transaction } from 'dexie';

export const DATA_REVISION_KEY = 'local_data_revision';

type KvRow = { key: string; value: unknown };

/** Advance the local revision in the same Dexie transaction as the data write. */
export async function bumpDataRevision(tx: Transaction): Promise<void> {
  if (!tx.storeNames.includes('kv')) return;
  await (tx.table('kv') as Table<KvRow, string>).put({
    key: DATA_REVISION_KEY,
    value: newId(),
  });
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
