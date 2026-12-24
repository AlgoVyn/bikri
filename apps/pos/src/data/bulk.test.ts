import type { MasterRow } from '@bikri/db';
import type { Table } from 'dexie';
import { afterEach, describe, expect, it } from 'vitest';
import { byIds, rowsAnyOf, rowsAnyOfChunked } from './bulk.ts';
import { dropTestDbs } from './testDb.ts';
import { readyDb } from './testShop.ts';

afterEach(dropTestDbs);

describe('rowsAnyOf', () => {
  it('returns empty for no ids', async () => {
    const db = await readyDb('bulk-empty');
    expect(
      await rowsAnyOf<MasterRow>(db.products, 'id', [], (row) => row.id),
    ).toEqual([]);
  });

  it('chunks small id sets and scans larger ones', async () => {
    const db = await readyDb('bulk-rows');
    await db.products.bulkAdd(
      Array.from({ length: 250 }, (_, i) => ({
        id: `p-${i}`,
        name_en: `P ${i}`,
        sku: `SKU-${i}`,
        deleted_at: null,
      })) as never,
    );
    const small = await rowsAnyOf<MasterRow>(
      db.products,
      'id',
      ['p-1', 'p-2'],
      (r) => r.id,
    );
    expect(small.map((row) => row.id).sort()).toEqual(['p-1', 'p-2']);
    const large = await rowsAnyOf<MasterRow>(
      db.products,
      'id',
      Array.from({ length: 201 }, (_, i) => `p-${i}`),
      (r) => r.id,
    );
    expect(large).toHaveLength(201);
  });

  it('chunked lookups never fall back to a table scan', async () => {
    const db = await readyDb('bulk-chunked');
    await db.products.bulkAdd(
      Array.from({ length: 250 }, (_, i) => ({
        id: `p-${i}`,
        name_en: `P ${i}`,
        sku: `SKU-${i}`,
        deleted_at: null,
      })) as never,
    );
    const ids = Array.from({ length: 201 }, (_, i) => `p-${i}`);
    const rows = await rowsAnyOfChunked<MasterRow>(db.products, 'id', ids);
    expect(rows).toHaveLength(201);
    const map = await byIds<MasterRow>(db.products, ids);
    expect(map.size).toBe(201);
    expect(map.get('p-200')?.sku).toBe('SKU-200');
  });

  it('stops rowsAnyOf batches when cancelled during the first query', async () => {
    const controller = new AbortController();
    let queries = 0;
    let release!: (rows: MasterRow[]) => void;
    const first = new Promise<MasterRow[]>((resolve) => {
      release = resolve;
    });
    const table = {
      where: () => ({
        anyOf: () => {
          queries += 1;
          return {
            toArray: () => (queries === 1 ? first : Promise.resolve([])),
          };
        },
      }),
    } as unknown as Table<MasterRow, string>;
    const pending = rowsAnyOf<MasterRow>(
      table,
      'id',
      Array.from({ length: 250 }, (_, i) => `p-${i}`),
      (row) => row.id,
      1_000,
      controller.signal,
    );
    expect(queries).toBe(1);
    controller.abort();
    release([]);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(queries).toBe(1);
  });

  it('stops rowsAnyOfChunked batches when cancelled during the first query', async () => {
    const controller = new AbortController();
    let queries = 0;
    let release!: (rows: MasterRow[]) => void;
    const first = new Promise<MasterRow[]>((resolve) => {
      release = resolve;
    });
    const table = {
      where: () => ({
        anyOf: () => {
          queries += 1;
          return {
            toArray: () => (queries === 1 ? first : Promise.resolve([])),
          };
        },
      }),
    } as unknown as Table<MasterRow, string>;
    const pending = rowsAnyOfChunked<MasterRow>(
      table,
      'id',
      Array.from({ length: 250 }, (_, i) => `p-${i}`),
      controller.signal,
    );
    expect(queries).toBe(1);
    controller.abort();
    release([]);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(queries).toBe(1);
  });
});
