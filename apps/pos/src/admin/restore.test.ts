import { SYNC_EXPORT_ORDER, SYNC_IMPORT_ORDER } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import {
  clearRestoreState,
  ExportZipError,
  hasStarted,
  importableRow,
  initialRestoreState,
  missingRestoreTables,
  parseExportFile,
  RESTORE_CHUNK,
  type RestoreState,
  readRestoreState,
  reduceRestore,
  restoreAction,
  type TableSlice,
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
    await expect(parseExportFile(blobOf(archive))).rejects.toBeInstanceOf(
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
    expect(missing).not.toContain('shop');
    expect(missing).not.toContain('sales');
    const complete = {
      tables: SYNC_IMPORT_ORDER.map((tbl) => ({ tbl, rows: [] })),
    };
    expect(missingRestoreTables(complete)).toEqual([]);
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
