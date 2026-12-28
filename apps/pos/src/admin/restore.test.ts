import { SYNC_EXPORT_ORDER, SYNC_IMPORT_ORDER } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import {
  clearRestoreState,
  ExportZipError,
  hasStarted,
  importableRow,
  initialRestoreState,
  missingRestoreTables,
  orderRestoreRows,
  parseExportFile,
  RESTORE_CHUNK,
  type RestoreState,
  readRestoreState,
  reduceRestore,
  restoreAction,
  type TableSlice,
  validateRestoreReferences,
  writeRestoreState,
} from './restore.ts';
import { zipStore } from './zip.ts';

const text = new TextEncoder();

function blobOf(bytes: Uint8Array): Blob {
  return new Blob([bytes as Uint8Array<ArrayBuffer>]);
}

const tables: TableSlice[] = [
  { tbl: 'shop', count: 1 },
  { tbl: 'devices', count: 3 },
  { tbl: 'staff', count: 600 },
  { tbl: 'sales', count: 0 },
];

function memory(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe('restore step machine', () => {
  it('walks maintenance, purge, import (skipping devices and empty), epoch, off', () => {
    let state = initialRestoreState();
    expect(hasStarted(state)).toBe(false);
    expect(restoreAction(state, tables)).toEqual({ type: 'maintenance_on' });
    state = reduceRestore(state, { type: 'maintenance_on' }, tables);
    expect(restoreAction(state, tables)).toEqual({ type: 'purge' });
    state = reduceRestore(state, { type: 'purged', remaining: 5 }, tables);
    expect(state.phase).toBe('purge');
    state = reduceRestore(state, { type: 'purged', remaining: 0 }, tables);
    expect(state.phase).toBe('import');

    const shop = restoreAction(state, tables);
    expect(shop).toMatchObject({ type: 'import', tbl: 'shop', from: 0, to: 1 });
    state = reduceRestore(state, { type: 'imported', count: 1 }, tables);

    const staff = restoreAction(state, tables);
    expect(staff).toMatchObject({
      type: 'import',
      tbl: 'staff',
      tableIndex: 2,
      from: 0,
      to: RESTORE_CHUNK,
    });
    state = reduceRestore(
      state,
      { type: 'imported', count: RESTORE_CHUNK },
      tables,
    );
    expect(restoreAction(state, tables)).toMatchObject({
      tbl: 'staff',
      from: RESTORE_CHUNK,
      to: RESTORE_CHUNK * 2,
    });
    state = reduceRestore(
      state,
      { type: 'imported', count: RESTORE_CHUNK },
      tables,
    );
    expect(restoreAction(state, tables)).toMatchObject({
      tbl: 'staff',
      from: RESTORE_CHUNK * 2,
      to: 600,
    });
    state = reduceRestore(state, { type: 'imported', count: 100 }, tables);
    expect(restoreAction(state, tables)).toEqual({ type: 'epoch' });
    state = reduceRestore(state, { type: 'epoch' }, tables);
    expect(state.phase).toBe('maintenance_off');
    state = reduceRestore(state, { type: 'maintenance_off' }, tables);
    expect(state.phase).toBe('done');
    expect(restoreAction(state, tables)).toEqual({ type: 'done' });
  });

  it('abort keeps the position and resume continues the same import', () => {
    let state: RestoreState = {
      ...initialRestoreState(),
      phase: 'import',
      tableIndex: 2,
      rowOffset: RESTORE_CHUNK,
    };
    state = reduceRestore(state, { type: 'abort' }, tables);
    expect(state.aborted).toBe(true);
    expect(state.tableIndex).toBe(2);
    expect(state.rowOffset).toBe(RESTORE_CHUNK);
    expect(restoreAction(state, tables)).toEqual({ type: 'halt' });
    state = reduceRestore(state, { type: 'resume' }, tables);
    expect(restoreAction(state, tables)).toMatchObject({
      type: 'import',
      tbl: 'staff',
      from: RESTORE_CHUNK,
      to: RESTORE_CHUNK * 2,
    });
    const done = reduceRestore(
      { ...initialRestoreState(), phase: 'done' },
      { type: 'abort' },
      tables,
    );
    expect(done.phase).toBe('done');
    expect(done.aborted).toBe(false);
  });

  it('ignores events from the wrong phase and stores only version 1', () => {
    const start = initialRestoreState();
    expect(
      reduceRestore(start, { type: 'purged', remaining: 0 }, tables),
    ).toEqual(start);
    expect(
      reduceRestore(start, { type: 'imported', count: 0 }, tables),
    ).toEqual(start);
    const store = memory();
    const saved: RestoreState = {
      phase: 'purge',
      aborted: true,
      tableIndex: 0,
      rowOffset: 0,
      exportedAt: 42,
    };
    writeRestoreState('t1', saved, store);
    expect(readRestoreState('t1', store)).toEqual(saved);
    expect(readRestoreState('missing', store)).toBeNull();
    store.setItem('bikri.admin.restore.bad', '{');
    expect(readRestoreState('bad', store)).toBeNull();
    store.setItem(
      'bikri.admin.restore.old',
      JSON.stringify({ v: 2, phase: 'purge' }),
    );
    expect(readRestoreState('old', store)).toBeNull();
    clearRestoreState('t1', store);
    expect(readRestoreState('t1', store)).toBeNull();
  });
});

describe('export zip manifest', () => {
  it('reads a version 1 operator export and a version 2 owner export', async () => {
    const v1 = zipStore([
      {
        name: 'manifest.json',
        data: text.encode(
          JSON.stringify({
            format: 'bikri-export',
            version: 1,
            tenant: { id: 't1', slug: 'shop', display_name: 'Shop' },
            snapshot_seq: 9,
            exported_at: 1000,
            tables: [
              { tbl: 'shop', rows: 1 },
              { tbl: 'devices', rows: 0 },
            ],
          }),
        ),
      },
      {
        name: 'shop.json',
        data: text.encode(JSON.stringify([{ id: 'shop' }])),
      },
    ]);
    // The file-backed reader validates each table, keeps no rows, and re-reads one
    // table at a time for the upload.
    const parsed = await parseExportFile(blobOf(v1));
    expect(parsed.tenant.id).toBe('t1');
    expect(parsed.snapshot_seq).toBe(9);
    expect(parsed.exported_at).toBe(1000);
    expect(parsed.tables.map((table) => [table.tbl, table.count])).toEqual([
      ['shop', 1],
      ['devices', 0],
    ]);
    expect(parsed.tables[0]?.rows).toEqual([]);
    expect(await parsed.tables[0]?.loadRows?.()).toEqual([{ id: 'shop' }]);
    parsed.tables[0]?.release?.();
    expect(await parsed.tables[0]?.loadRows?.()).toEqual([{ id: 'shop' }]);

    // A non-empty table without its JSON file is a truncated export.
    const truncated = zipStore([
      {
        name: 'manifest.json',
        data: text.encode(
          JSON.stringify({
            format: 'bikri-export',
            version: 1,
            tenant: { id: 't1', slug: 'shop', display_name: 'Shop' },
            exported_at: 1000,
            tables: [{ tbl: 'sales', rows: 2 }],
          }),
        ),
      },
    ]);
    await expect(parseExportFile(blobOf(truncated))).rejects.toBeInstanceOf(
      ExportZipError,
    );

    // A row count that does not match the manifest is also rejected.
    const short = zipStore([
      {
        name: 'manifest.json',
        data: text.encode(
          JSON.stringify({
            format: 'bikri-export',
            version: 2,
            tenant: { id: 't1', display_name: 'Shop' },
            exported_at: 1000,
            tables: { sales: 2 },
          }),
        ),
      },
      {
        name: 'json/sales.json',
        data: text.encode(JSON.stringify([{ id: 's1' }])),
      },
    ]);
    await expect(parseExportFile(blobOf(short))).rejects.toBeInstanceOf(
      ExportZipError,
    );
    // The Restore wizard trusts manifest counts during its offline-worker preflight
    // and catches the mismatch when validating rows.
    const trusted = await parseExportFile(blobOf(short), {
      trustManifestCounts: true,
    });
    expect(trusted.tables[0]?.count).toBe(2);
    await expect(validateRestoreReferences(trusted)).rejects.toBeInstanceOf(
      ExportZipError,
    );

    const v2 = zipStore([
      {
        name: 'manifest.json',
        data: text.encode(
          JSON.stringify({
            format: 'bikri-export',
            version: 2,
            tenant: { id: 't1', display_name: 'Shop' },
            exported_at: '2026-10-27T00:00:00.000Z',
            tables: { shop: 1 },
          }),
        ),
      },
      {
        name: 'json/shop.json',
        data: text.encode(
          JSON.stringify([
            { id: 'shop', show_logo_on_receipt: true, tenant_id: 't1' },
          ]),
        ),
      },
    ]);
    const owner = await parseExportFile(blobOf(v2));
    expect(owner.exported_at).toBe(Date.parse('2026-10-27T00:00:00.000Z'));
    expect(owner.tables.map((table) => table.tbl)).toEqual(['shop']);
    const ownerRows = await owner.tables[0]?.loadRows?.();
    expect(ownerRows).toEqual([
      { id: 'shop', show_logo_on_receipt: true, tenant_id: 't1' },
    ]);
    expect(importableRow(ownerRows?.[0] ?? {})).toEqual({
      id: 'shop',
      show_logo_on_receipt: 1,
    });
    expect(importableRow({ id: 'p1', not_a_column: 1 }, 'products')).toBeNull();
    expect(
      importableRow({ id: 'p1', on_hand_milli: 5000 }, 'products'),
    ).toBeNull();
    expect(
      importableRow(
        { id: 'p1', bundle_since: 1, has_stock_movements: 1 },
        'products',
      ),
    ).not.toBeNull();
    expect(importableRow({ id: 1 })).toBeNull();
    expect(importableRow({ id: 'a', nest: { x: 1 } })).toBeNull();
    expect(
      importableRow(
        {
          id: 'line-1',
          refund_id: 'refund-1',
          business_date: '2026-10-27',
        },
        'refund_lines',
      ),
    ).toEqual({ id: 'line-1', refund_id: 'refund-1' });
    // The pre-purge guard mirrors the import route's row invariants.
    expect(importableRow({ id: '' })).toBeNull();
    expect(importableRow({ id: 'x'.repeat(65) })).toBeNull();
    expect(importableRow({ id: 'a', n: 1.5 })).toBeNull();
    expect(importableRow({ id: 'a', s: 'x'.repeat(4_001) })).toBeNull();
    expect(
      importableRow(
        { id: 's', pin_hash: 'x', pin_salt: 'y', pin_iterations: 1 },
        'staff',
      ),
    ).toBeNull();
    expect(
      importableRow({ id: 'shop', timezone: 'Not/AZone' }, 'shop'),
    ).toBeNull();

    const bad = zipStore([
      { name: 'manifest.json', data: text.encode('{"format":"nope"}') },
    ]);
    await expect(parseExportFile(blobOf(bad))).rejects.toBeInstanceOf(
      ExportZipError,
    );
  });

  it('rejects an empty archive that claims a snapshot', async () => {
    const empty = (snapshotSeq: number | null) =>
      zipStore([
        {
          name: 'manifest.json',
          data: text.encode(
            JSON.stringify({
              format: 'bikri-export',
              version: 2,
              tenant: { id: 't1', slug: 'shop', display_name: 'Shop' },
              snapshot_seq: snapshotSeq,
              exported_at: 1000,
              tables: Object.fromEntries(
                SYNC_EXPORT_ORDER.map((tbl) => [tbl, 0]),
              ),
            }),
          ),
        },
      ]);
    await expect(parseExportFile(blobOf(empty(9)))).rejects.toBeInstanceOf(
      ExportZipError,
    );
    // `snapshot_seq: 0` is not a reason to accept a shopless archive: restoring it
    // would still purge the live shop and import nothing.
    await expect(parseExportFile(blobOf(empty(0)))).rejects.toBeInstanceOf(
      ExportZipError,
    );
    await expect(parseExportFile(blobOf(empty(null)))).rejects.toBeInstanceOf(
      ExportZipError,
    );
  });

  it('rejects table-specific import invariants before the purge', async () => {
    const archive = zipStore([
      {
        name: 'manifest.json',
        data: text.encode(
          JSON.stringify({
            format: 'bikri-export',
            version: 2,
            tenant: { id: 't1', slug: 't1', display_name: 'T' },
            exported_at: 1000,
            tables: { shop: 1, staff: 1 },
          }),
        ),
      },
      {
        name: 'json/shop.json',
        data: text.encode(
          JSON.stringify([{ id: 'shop', timezone: 'Not/AZone' }]),
        ),
      },
      {
        name: 'json/staff.json',
        data: text.encode(
          JSON.stringify([
            { id: 's1', pin_hash: 'x', pin_salt: 'y', pin_iterations: 1 },
          ]),
        ),
      },
    ]);
    const parsed = await parseExportFile(blobOf(archive));
    await expect(validateRestoreReferences(parsed)).rejects.toBeInstanceOf(
      ExportZipError,
    );
  });

  it('skips server-owned audit_log rows during restore', () => {
    const tables: TableSlice[] = [
      { tbl: 'shop', count: 1 },
      { tbl: 'audit_log', count: 3 },
      { tbl: 'staff', count: 1 },
    ];
    let state = initialRestoreState();
    state = reduceRestore(state, { type: 'maintenance_on' }, tables);
    state = reduceRestore(state, { type: 'purged', remaining: 0 }, tables);
    expect(restoreAction(state, tables)).toMatchObject({ tbl: 'shop' });
    state = reduceRestore(state, { type: 'imported', count: 1 }, tables);
    expect(restoreAction(state, tables)).toMatchObject({ tbl: 'staff' });
  });

  it('reads a backup re-zipped inside a top-level folder', async () => {
    const archive = zipStore([
      {
        name: 'bikri-export/manifest.json',
        data: text.encode(
          JSON.stringify({
            format: 'bikri-export',
            version: 2,
            tenant: { id: 't1', slug: 'shop', display_name: 'Shop' },
            snapshot_seq: 9,
            exported_at: 1000,
            tables: { shop: 1 },
          }),
        ),
      },
      {
        name: 'bikri-export/json/shop.json',
        data: text.encode(JSON.stringify([{ id: 'shop' }])),
      },
    ]);
    const parsed = await parseExportFile(blobOf(archive));
    expect(parsed.tables.map((table) => [table.tbl, table.count])).toEqual([
      ['shop', 1],
    ]);
  });

  it('rejects a manifest that names the same table twice', async () => {
    const duplicate = zipStore([
      {
        name: 'manifest.json',
        data: text.encode(
          JSON.stringify({
            format: 'bikri-export',
            version: 2,
            exported_at: '2026-10-27T00:00:00.000Z',
            tenant: { id: 't1', slug: 't1', display_name: 'T' },
            tables: [
              { tbl: 'shop', rows: 1 },
              { tbl: 'shop', rows: 1 },
            ],
          }),
        ),
      },
      {
        name: 'json/shop.json',
        data: text.encode(JSON.stringify([{ id: 'shop' }])),
      },
    ]);
    await expect(parseExportFile(blobOf(duplicate))).rejects.toBeInstanceOf(
      ExportZipError,
    );
  });

  it('does not throw when restore progress storage is unavailable', () => {
    expect(() =>
      writeRestoreState('t1', initialRestoreState(), {
        getItem: () => null,
        setItem: () => {
          throw new Error('quota');
        },
        removeItem: () => undefined,
      }),
    ).not.toThrow();
  });

  it('flags an export that omits tables a restore would purge', () => {
    const partial = {
      tables: [
        { tbl: 'shop', rows: [] },
        { tbl: 'sales', rows: [] },
      ],
    };
    const missing = missingRestoreTables(partial);
    expect(missing).toContain('products');
    expect(missing).toContain('staff');
    expect(missing).toContain('sync_conflicts');
    expect(missing).not.toContain('shop');
    expect(missing).not.toContain('sales');
    const complete = {
      tables: [...SYNC_IMPORT_ORDER, 'sync_conflicts'].map((tbl) => ({
        tbl,
        rows: [],
      })),
    };
    expect(missingRestoreTables(complete)).toEqual([]);
  });

  it('validates sync_conflicts before purge even with trusted manifest counts', async () => {
    const row = {
      id: 'c1',
      op_id: 'o1',
      tbl: 'products',
      row_id: 'p1',
      kind: 'field_merge',
      base_rev: 1,
      server_rev: 2,
      fields_json: '[]',
      resolution: 'merged',
      at: 1,
    };
    const archive = (rowsText: string, count: number) =>
      blobOf(
        zipStore([
          {
            name: 'manifest.json',
            data: text.encode(
              JSON.stringify({
                format: 'bikri-export',
                version: 2,
                tenant: { id: 't1', display_name: 'Shop' },
                exported_at: 1000,
                tables: { shop: 1, sync_conflicts: count },
              }),
            ),
          },
          {
            name: 'json/shop.json',
            data: text.encode(JSON.stringify([{ id: 'shop' }])),
          },
          {
            name: 'json/sync_conflicts.json',
            data: text.encode(rowsText),
          },
        ]),
      );
    const parseTrusted = (rowsText: string, count: number) =>
      parseExportFile(archive(rowsText, count), {
        trustManifestCounts: true,
      });

    const valid = await parseTrusted(JSON.stringify([row]), 1);
    await expect(validateRestoreReferences(valid)).resolves.toBeUndefined();

    const malformed = await parseTrusted('[{', 1);
    await expect(validateRestoreReferences(malformed)).rejects.toBeInstanceOf(
      ExportZipError,
    );

    const short = await parseTrusted(JSON.stringify([row]), 2);
    await expect(validateRestoreReferences(short)).rejects.toBeInstanceOf(
      ExportZipError,
    );

    const extra = await parseTrusted(JSON.stringify([row, row]), 1);
    await expect(validateRestoreReferences(extra)).rejects.toBeInstanceOf(
      ExportZipError,
    );

    const duplicate = await parseTrusted(JSON.stringify([row, row]), 2);
    await expect(validateRestoreReferences(duplicate)).rejects.toBeInstanceOf(
      ExportZipError,
    );

    const unknownColumn = await parseTrusted(
      JSON.stringify([{ ...row, unexpected: true }]),
      1,
    );
    await expect(
      validateRestoreReferences(unknownColumn),
    ).rejects.toBeInstanceOf(ExportZipError);
  });
});

describe('restore pre-purge bounds', () => {
  const text = new TextEncoder();
  const manifest = (exported_at: unknown) =>
    JSON.stringify({
      format: 'bikri-export',
      version: 2,
      tenant: { id: 't1', display_name: 'Shop' },
      exported_at,
      tables: { shop: 1 },
    });
  const archive = (exported_at: unknown) =>
    blobOf(
      zipStore([
        { name: 'manifest.json', data: text.encode(manifest(exported_at)) },
        {
          name: 'json/shop.json',
          data: text.encode(JSON.stringify([{ id: 'shop' }])),
        },
      ]),
    );

  it('rejects negative and non-integer exported_at before maintenance', async () => {
    await expect(parseExportFile(archive(-1))).rejects.toBeInstanceOf(
      ExportZipError,
    );
    await expect(parseExportFile(archive(1000.5))).rejects.toBeInstanceOf(
      ExportZipError,
    );
    await expect(parseExportFile(archive(0))).resolves.toMatchObject({
      exported_at: 0,
    });
  });
});

describe('pre-purge reference validation (R17)', () => {
  const textEncoder = new TextEncoder();
  function archive(category: Record<string, unknown>[]): Blob {
    const bytes = zipStore([
      {
        name: 'manifest.json',
        data: textEncoder.encode(
          JSON.stringify({
            format: 'bikri-export',
            version: 2,
            tenant: { id: 't1', display_name: 'Shop' },
            exported_at: 1000,
            tables: {
              shop: 1,
              categories: category.length,
              products: 1,
            },
          }),
        ),
      },
      {
        name: 'json/shop.json',
        data: textEncoder.encode(JSON.stringify([{ id: 'shop' }])),
      },
      {
        name: 'json/categories.json',
        data: textEncoder.encode(JSON.stringify(category)),
      },
      {
        name: 'json/products.json',
        data: textEncoder.encode(
          JSON.stringify([
            {
              id: 'p1',
              name_en: 'Orphan',
              sku: 'ORPHAN-1',
              price: 1000,
              category_id: 'missing-category',
              created_at: 1,
              updated_at: 1,
            },
          ]),
        ),
      },
    ]);
    return blobOf(bytes);
  }

  it('rejects a product whose non-null category is missing from the archive', async () => {
    const parsed = await parseExportFile(archive([]));
    await expect(validateRestoreReferences(parsed)).rejects.toBeInstanceOf(
      ExportZipError,
    );
    const valid = await parseExportFile(
      archive([{ id: 'missing-category', name_en: 'Category' }]),
    );
    await expect(validateRestoreReferences(valid)).resolves.toBeUndefined();
    const rows = validateRestoreReferences;
    expect(rows).toBeDefined();
  });

  it('releases loaded table rows after validating references', async () => {
    const parsed = await parseExportFile(
      archive([{ id: 'missing-category', name_en: 'Category' }]),
    );
    const released: string[] = [];
    for (const table of parsed.tables) {
      const release = table.release;
      table.release = () => {
        released.push(table.tbl);
        release?.();
      };
    }
    await expect(validateRestoreReferences(parsed)).resolves.toBeUndefined();
    expect(released.sort()).toEqual(['categories', 'products', 'shop']);
  });

  it('checks bundle parents and component products before purge', async () => {
    const check = (product_id: string | null, bundle_id: string) =>
      validateRestoreReferences({
        tables: [
          { tbl: 'products', rows: [{ id: 'product' }, { id: 'bundle' }] },
          { tbl: 'sales', rows: [{ id: 'sale' }] },
          {
            tbl: 'sale_lines',
            rows: [{ id: 'line', sale_id: 'sale', product_id, bundle_id }],
          },
        ],
      });
    await expect(check('product', 'bundle')).resolves.toBeUndefined();
    await expect(check(null, 'bundle')).rejects.toBeInstanceOf(ExportZipError);
    await expect(check('product', 'missing')).rejects.toBeInstanceOf(
      ExportZipError,
    );
  });

  it('plans sale movements before returns and corrections before positive returns', async () => {
    const movement = (
      id: string,
      reason_code: string,
      ref_type: string,
      ref_id: string,
      qty: number,
    ) => ({
      id,
      product_id: 'p1',
      qty_delta_milli: qty,
      reason_code,
      ref_type,
      ref_id,
      unit_cost: null,
      note: '',
      branch_id: 'b1',
      device_id: 'd1',
      staff_id: 'st1',
      business_date: '2026-10-27',
      created_at: 1,
    });
    const stockArchive = (movements: Record<string, unknown>[]) =>
      blobOf(
        zipStore([
          {
            name: 'manifest.json',
            data: textEncoder.encode(
              JSON.stringify({
                format: 'bikri-export',
                version: 2,
                tenant: { id: 't1', display_name: 'Shop' },
                exported_at: 1000,
                tables: {
                  shop: 1,
                  branches: 1,
                  staff: 1,
                  products: 1,
                  sales: 1,
                  refunds: 1,
                  sale_voids: 1,
                  stock_movements: movements.length,
                },
              }),
            ),
          },
          {
            name: 'json/shop.json',
            data: textEncoder.encode(JSON.stringify([{ id: 'shop' }])),
          },
          {
            name: 'json/branches.json',
            data: textEncoder.encode(JSON.stringify([{ id: 'b1' }])),
          },
          {
            name: 'json/staff.json',
            data: textEncoder.encode(
              JSON.stringify([{ id: 'st1', role: 'owner', active: 1 }]),
            ),
          },
          {
            name: 'json/products.json',
            data: textEncoder.encode(JSON.stringify([{ id: 'p1' }])),
          },
          {
            name: 'json/sales.json',
            data: textEncoder.encode(JSON.stringify([{ id: 's1' }])),
          },
          {
            name: 'json/refunds.json',
            data: textEncoder.encode(
              JSON.stringify([{ id: 'r1', sale_id: 's1' }]),
            ),
          },
          {
            name: 'json/sale_voids.json',
            data: textEncoder.encode(
              JSON.stringify([{ id: 'v1', sale_id: 's1' }]),
            ),
          },
          {
            name: 'json/stock_movements.json',
            data: textEncoder.encode(JSON.stringify(movements)),
          },
        ]),
      );
    const rows = [
      movement('z-void', 'void_return', 'void', 'v1', 1000),
      movement('y-refund', 'refund_return', 'refund', 'r1', 1000),
      movement('w-fix', 'entry_fix', 'refund', 'r1', -1000),
      movement('z-sale', 'sale', 'sale', 's1', -1000),
    ];
    const parsed = await parseExportFile(stockArchive(rows));
    const loaded = await parsed.tables
      .find((table) => table.tbl === 'stock_movements')
      ?.loadRows?.();
    expect(loaded?.map((row) => row.id)).toEqual([
      'z-sale',
      'w-fix',
      'y-refund',
      'z-void',
    ]);
    await expect(validateRestoreReferences(parsed)).resolves.toBeUndefined();

    for (const bad of [
      movement('bad', 'refund_return', 'refund', 'missing', 1000),
      movement('bad', 'void_return', 'void', '', 1000),
      movement('bad', 'void_return', 'void', 'v1', -1000),
      {
        ...movement('bad', 'entry_fix', 'refund', 'r1', -1000),
        ref_type: null,
        corrects_id: 'y-refund',
      },
      {
        ...movement('bad', 'entry_fix', 'refund', 'r1', -1000),
        corrects_id: 'x'.repeat(65),
      },
    ]) {
      const broken = await parseExportFile(stockArchive([rows[3] ?? {}, bad]));
      await expect(validateRestoreReferences(broken)).rejects.toBeInstanceOf(
        ExportZipError,
      );
    }

    const invalid = await parseExportFile(
      stockArchive(rows.filter((row) => row.id !== 'w-fix')),
    );
    await expect(validateRestoreReferences(invalid)).rejects.toBeInstanceOf(
      ExportZipError,
    );

    const many = [
      ...Array.from({ length: RESTORE_CHUNK - 2 }, (_, index) =>
        movement(
          `other-${String(index).padStart(4, '0')}`,
          'opening',
          'opening',
          '',
          1,
        ),
      ),
      movement('z-void', 'void_return', 'void', 'v1', 1000),
      movement('z-sale', 'sale', 'sale', 's1', -1000),
      movement('w-fix', 'entry_fix', 'refund', 'r1', -1000),
    ];
    const ordered = orderRestoreRows('stock_movements', many);
    const firstChunk = ordered.slice(0, RESTORE_CHUNK);
    expect(firstChunk.some((row) => row.reason_code === 'void_return')).toBe(
      false,
    );
    expect(firstChunk[0]?.reason_code).toBe('sale');
    expect(firstChunk[1]?.reason_code).toBe('entry_fix');
    expect(ordered[RESTORE_CHUNK]?.reason_code).toBe('void_return');
  });

  it('orders self-referential sales and expenses parents before children and rejects cycles', async () => {
    const sales = [
      { id: '01A-replacement', replaces_sale_id: '01C-parent' },
      { id: '01C-parent', replaces_sale_id: '01B-original' },
      { id: '01B-original', replaces_sale_id: null },
      { id: '01D-independent', replaces_sale_id: null },
    ];
    const ordered = orderRestoreRows('sales', sales);
    const index = (id: string) => ordered.findIndex((row) => row.id === id);
    expect(index('01B-original')).toBeLessThan(index('01C-parent'));
    expect(index('01C-parent')).toBeLessThan(index('01A-replacement'));
    expect(ordered.map((row) => row.id)).toHaveLength(sales.length);

    const expenses = [
      { id: '01A-reversal', reverses_id: '01C-original' },
      { id: '01C-original', reverses_id: null },
    ];
    const orderedExpenses = orderRestoreRows('expenses', expenses);
    expect(orderedExpenses.map((row) => row.id)).toEqual([
      '01C-original',
      '01A-reversal',
    ]);

    const archiveOf = (tables: Record<string, Record<string, unknown>[]>) =>
      blobOf(
        zipStore([
          {
            name: 'manifest.json',
            data: textEncoder.encode(
              JSON.stringify({
                format: 'bikri-export',
                version: 2,
                tenant: { id: 't1', display_name: 'Shop' },
                exported_at: 1000,
                tables: Object.fromEntries(
                  Object.entries(tables).map(([tbl, rows]) => [
                    tbl,
                    rows.length,
                  ]),
                ),
              }),
            ),
          },
          ...Object.entries(tables).map(([tbl, rows]) => ({
            name: `json/${tbl}.json`,
            data: textEncoder.encode(JSON.stringify(rows)),
          })),
        ]),
      );
    const valid = await parseExportFile(archiveOf({ sales }));
    await expect(validateRestoreReferences(valid)).resolves.toBeUndefined();
    const cyclic = await parseExportFile(
      archiveOf({
        sales: [
          { id: '01A', replaces_sale_id: '01B' },
          { id: '01B', replaces_sale_id: '01A' },
        ],
      }),
    );
    await expect(validateRestoreReferences(cyclic)).rejects.toBeInstanceOf(
      ExportZipError,
    );
    const cyclicExpenses = await parseExportFile(
      archiveOf({
        expenses: [
          { id: '01A', reverses_id: '01B' },
          { id: '01B', reverses_id: '01A' },
        ],
      }),
    );
    await expect(
      validateRestoreReferences(cyclicExpenses),
    ).rejects.toBeInstanceOf(ExportZipError);
    const broken = await parseExportFile(
      archiveOf({
        expenses: [{ id: '01A', reverses_id: 'missing-parent' }],
      }),
    );
    await expect(validateRestoreReferences(broken)).rejects.toBeInstanceOf(
      ExportZipError,
    );
  });

  it('validates a legacy v1 unprefixed archive and publishes rows in restore plan order', async () => {
    const tables: Record<string, Record<string, unknown>[]> = {
      shop: [{ id: 'shop' }],
      products: [{ id: 'p1' }],
      sales: [
        { id: '01B-child', replaces_sale_id: '01C-parent' },
        { id: '01C-parent', replaces_sale_id: null },
      ],
      refunds: [{ id: 'r1', sale_id: '01C-parent' }],
      expenses: [
        { id: '01A-reversal', reverses_id: '01C-original' },
        { id: '01C-original', reverses_id: null },
      ],
      stock_movements: [
        {
          id: '01A-return',
          product_id: 'p1',
          qty_delta_milli: 1000,
          reason_code: 'refund_return',
          ref_type: 'refund',
          ref_id: 'r1',
        },
        {
          id: '01Z-sale',
          product_id: 'p1',
          qty_delta_milli: -1000,
          reason_code: 'sale',
          ref_type: 'sale',
          ref_id: '01C-parent',
        },
      ],
    };
    const legacy = blobOf(
      zipStore([
        {
          name: 'manifest.json',
          data: text.encode(
            JSON.stringify({
              format: 'bikri-export',
              version: 1,
              tenant: { id: 't1', slug: 'shop', display_name: 'Shop' },
              snapshot_seq: 9,
              exported_at: 1000,
              tables: Object.entries(tables).map(([tbl, rows]) => ({
                tbl,
                rows: rows.length,
              })),
            }),
          ),
        },
        ...Object.entries(tables).map(([tbl, rows]) => ({
          name: `${tbl}.json`,
          data: text.encode(JSON.stringify(rows)),
        })),
      ]),
    );
    const parsed = await parseExportFile(legacy);
    await expect(validateRestoreReferences(parsed)).resolves.toBeUndefined();
    const rowsOf = async (tbl: string) =>
      (await parsed.tables.find((table) => table.tbl === tbl)?.loadRows?.()) ??
      [];
    expect((await rowsOf('sales')).map((row) => row.id)).toEqual([
      '01C-parent',
      '01B-child',
    ]);
    expect((await rowsOf('expenses')).map((row) => row.id)).toEqual([
      '01C-original',
      '01A-reversal',
    ]);
    expect((await rowsOf('stock_movements')).map((row) => row.id)).toEqual([
      '01Z-sale',
      '01A-return',
    ]);
  });
});
