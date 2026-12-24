import type { Table } from 'dexie';

/** Above this many keys, one full scan beats one index range per key (D-119). */
export const SCAN_ABOVE = 200;

type AnyOfTable<T> = {
  toArray(): Promise<T[]>;
  where(index: string): {
    anyOf(keys: readonly string[]): { toArray(): Promise<T[]> };
  };
};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new DOMException('operation cancelled', 'AbortError');
}

/**
 * Rows whose `keyOf` is in `ids`.
 *
 * Dexie compiles `anyOf` to one index range per key, so a few hundred keys are
 * slower than a single table scan and thousands are dramatically slower. This is
 * the same "chunk, or scan once" rule used by the catalogue and report bundles;
 * keep the three implementations in step if the threshold changes.
 */
export async function rowsAnyOf<T>(
  table: AnyOfTable<T>,
  index: string,
  ids: readonly string[],
  keyOf: (row: T) => string,
  scanAbove = SCAN_ABOVE,
  signal?: AbortSignal,
): Promise<T[]> {
  throwIfAborted(signal);
  const list = [...new Set(ids.filter((id) => id !== ''))];
  if (list.length === 0) return [];
  if (list.length > scanAbove) {
    const wanted = new Set(list);
    const all = await table.toArray();
    throwIfAborted(signal);
    return all.filter((row) => wanted.has(keyOf(row)));
  }
  const out: T[] = [];
  for (let at = 0; at < list.length; at += 100) {
    throwIfAborted(signal);
    const chunk = list.slice(at, at + 100);
    if (chunk.length > 0) {
      const rows = await table.where(index).anyOf(chunk).toArray();
      throwIfAborted(signal);
      out.push(...rows);
    }
  }
  return out;
}

/** The same helper for a Dexie `Table`, which has a precise key type. */
export function rowsAnyOfTable<T>(
  table: Table<T, string>,
  index: string,
  ids: readonly string[],
  keyOf: (row: T) => string,
  scanAbove = SCAN_ABOVE,
  signal?: AbortSignal,
): Promise<T[]> {
  return rowsAnyOf(table, index, ids, keyOf, scanAbove, signal);
}

/** Chunked `anyOf` with no whole-table fallback (D-231; use for bounded reports). */
export async function rowsAnyOfChunked<T>(
  table: Table<T, string>,
  index: string,
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<T[]> {
  throwIfAborted(signal);
  const list = [...new Set(ids.filter((id) => id !== ''))];
  if (list.length === 0) return [];
  const out: T[] = [];
  for (let at = 0; at < list.length; at += 100) {
    throwIfAborted(signal);
    const chunk = list.slice(at, at + 100);
    if (chunk.length > 0) {
      const rows = await table.where(index).anyOf(chunk).toArray();
      throwIfAborted(signal);
      out.push(...rows);
    }
  }
  return out;
}

/** Chunked `bulkGet` into an id-keyed map (D-231: never scans the table). */
export async function byIds<T extends { id: string }>(
  table: Table<T, string>,
  ids: readonly string[],
): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  const list = [...new Set(ids.filter((id) => id !== ''))];
  for (let at = 0; at < list.length; at += 1000) {
    for (const row of await table.bulkGet(list.slice(at, at + 1000))) {
      if (row) out.set(row.id, row);
    }
  }
  return out;
}
