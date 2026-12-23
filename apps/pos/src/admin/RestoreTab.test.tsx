import { SYNC_EXPORT_ORDER } from '@bikri/core';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/Toast.tsx';
import { loadArea } from '../i18n/areaLoader.ts';
import { initI18n } from '../i18n/i18n.ts';
import { RestoreTab } from './RestoreTab.tsx';
import { zipStore } from './zip.ts';

const apiMocks = vi.hoisted(() => ({
  setMaintenance: vi.fn(),
  purgeTenant: vi.fn(),
  importRows: vi.fn(),
  restoreEpoch: vi.fn(),
}));

vi.mock('./api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.ts')>();
  return { ...actual, ...apiMocks };
});

const text = new TextEncoder();

function archive(tables: Record<string, Record<string, unknown>[]>): File {
  const manifest = {
    format: 'bikri-export',
    version: 2,
    tenant: { id: 't1', slug: 't1', display_name: 'Shop' },
    exported_at: 1000,
    tables: Object.fromEntries(
      SYNC_EXPORT_ORDER.map((tbl) => [tbl, tables[tbl]?.length ?? 0]),
    ),
  };
  const entries = [
    { name: 'manifest.json', data: text.encode(JSON.stringify(manifest)) },
    ...Object.entries(tables)
      .filter(([, rows]) => rows.length > 0)
      .map(([tbl, rows]) => ({
        name: `json/${tbl}.json`,
        data: text.encode(JSON.stringify(rows)),
      })),
  ];
  const bytes = zipStore(entries);
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return new File([copy], 'restore.zip', { type: 'application/zip' });
}

function pickFile(file: File) {
  const input = document.getElementById('restore-file') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
}

beforeAll(async () => {
  await initI18n('en');
  await loadArea('admin', 'en');
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.clearAllMocks();
});

describe('RestoreTab preflight', () => {
  it('rejects invalid archives before any destructive or import request', async () => {
    const invalid = [
      // Missing category referenced by a product.
      archive({
        shop: [{ id: 'shop' }],
        products: [{ id: 'p1', name_en: 'Orphan', category_id: 'missing' }],
      }),
      // Uncorrected over-restock: the refund returns more than the sale removed.
      archive({
        shop: [{ id: 'shop' }],
        products: [{ id: 'p1' }],
        sales: [{ id: 's1' }],
        refunds: [{ id: 'r1', sale_id: 's1' }],
        stock_movements: [
          {
            id: 'sm-sale',
            product_id: 'p1',
            qty_delta_milli: -1000,
            reason_code: 'sale',
            ref_type: 'sale',
            ref_id: 's1',
          },
          {
            id: 'sm-return',
            product_id: 'p1',
            qty_delta_milli: 2000,
            reason_code: 'refund_return',
            ref_type: 'refund',
            ref_id: 'r1',
          },
        ],
      }),
      // Broken and cyclic self-references on sales.
      archive({
        shop: [{ id: 'shop' }],
        sales: [{ id: 's1', replaces_sale_id: 'missing-parent' }],
      }),
      archive({
        shop: [{ id: 'shop' }],
        sales: [
          { id: 's1', replaces_sale_id: 's2' },
          { id: 's2', replaces_sale_id: 's1' },
        ],
      }),
    ];
    for (const file of invalid) {
      render(
        <ToastProvider>
          <RestoreTab tenantId="t1" onChanged={vi.fn()} onState={vi.fn()} />
        </ToastProvider>,
      );
      pickFile(file);
      expect((await screen.findAllByRole('alert')).length).toBeGreaterThan(0);
      const run = screen.getByRole('button', { name: 'Run' });
      expect((run as HTMLButtonElement).disabled).toBe(true);
      await waitFor(() => {
        expect(apiMocks.setMaintenance).not.toHaveBeenCalled();
        expect(apiMocks.purgeTenant).not.toHaveBeenCalled();
        expect(apiMocks.importRows).not.toHaveBeenCalled();
        expect(apiMocks.restoreEpoch).not.toHaveBeenCalled();
      });
      cleanup();
    }
  });
});
