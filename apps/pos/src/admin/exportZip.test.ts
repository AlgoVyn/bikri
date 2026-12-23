import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTenantExport } from './exportZip.ts';
import { unzip } from './zip.ts';

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('operator export', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses the server cutoff and writes a v2 zip with JSON and CSV', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes('tbl=products')) {
          return json({
            tbl: 'products',
            rows: [
              {
                id: 'p1',
                name_en: 'Phone',
                price: 100,
                bundle_since: 1_700_000_000_000,
                has_stock_movements: 1,
                on_hand_milli: 5000,
              },
            ],
            next_after: 'p1',
            has_more: false,
          });
        }
        return json({
          tenant: { id: 't1', slug: 'shop', display_name: 'Shop' },
          snapshot_seq: 4,
          exported_at: 1_700_000_000_000,
          tables: [{ tbl: 'products', rows: 0 }],
        });
      }),
    );
    const built = await buildTenantExport('t1', () => undefined);
    const files = await unzip(new Uint8Array(await built.blob.arrayBuffer()));
    const names = files.map((file) => file.name);
    expect(names).toContain('manifest.json');
    expect(names).toContain('json/products.json');
    expect(names).toContain('csv/products.csv');
    const manifest = JSON.parse(
      new TextDecoder().decode(
        files.find((file) => file.name === 'manifest.json')?.data,
      ),
    ) as {
      version: number;
      exported_at: number;
      tables: Record<string, number>;
    };
    expect(manifest.version).toBe(2);
    expect(manifest.exported_at).toBe(1_700_000_000_000);
    expect(manifest.tables).toEqual({ products: 1 });
    const csv = new TextDecoder().decode(
      files.find((file) => file.name === 'csv/products.csv')?.data,
    );
    expect(csv.replace(/^\uFEFF/u, '').split('\r\n')[0]).toBe(
      'id,name_en,price',
    );
    expect(csv).toContain('Phone');
    expect(csv).toContain('1.00');
    expect(csv).not.toContain('bundle_since');
    expect(csv).not.toContain('has_stock_movements');
    expect(csv).not.toContain('on_hand_milli');
    const productJson = new TextDecoder().decode(
      files.find((file) => file.name === 'json/products.json')?.data,
    );
    expect(productJson).toContain('bundle_since');
    expect(productJson).toContain('has_stock_movements');
    expect(calls.some((url) => url.includes('before=1700000000000'))).toBe(
      true,
    );
    // The server sends rows: 0 for every table; the page must still be fetched.
    expect(calls.some((url) => url.includes('tbl=products'))).toBe(true);
  });

  it('uses the shop time zone and writes a BOM for an empty CSV', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('tbl=shop')) {
          return json({
            tbl: 'shop',
            rows: [{ id: 'shop', timezone: 'Asia/Kathmandu' }],
            next_after: 'shop',
            has_more: false,
          });
        }
        if (url.includes('tbl=sales')) {
          return json({
            tbl: 'sales',
            rows: [{ id: 's1', created_at: 1_700_000_000_000 }],
            next_after: 's1',
            has_more: false,
          });
        }
        if (url.includes('tbl=refunds')) {
          return json({
            tbl: 'refunds',
            rows: [],
            next_after: '',
            has_more: false,
          });
        }
        return json({
          tenant: { id: 't1', slug: 'shop', display_name: 'Shop' },
          snapshot_seq: 4,
          exported_at: 1_700_000_000_000,
          tables: [
            { tbl: 'shop', rows: 0 },
            { tbl: 'sales', rows: 0 },
            { tbl: 'refunds', rows: 0 },
          ],
        });
      }),
    );
    const built = await buildTenantExport('t1', () => undefined);
    const files = await unzip(new Uint8Array(await built.blob.arrayBuffer()));
    const text = new TextDecoder();
    const salesCsv = text.decode(
      files.find((file) => file.name === 'csv/sales.csv')?.data,
    );
    expect(salesCsv.trim()).toContain('+05:45');
    const refundsCsv = files.find((file) => file.name === 'csv/refunds.csv');
    expect(refundsCsv?.data[0]).toBe(0xef);
    expect(refundsCsv?.data[1]).toBe(0xbb);
    expect(refundsCsv?.data[2]).toBe(0xbf);
  });
});

describe('operator export consistency (R17)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('restarts the export from a fresh snapshot when a page reports EXPORT_CHANGED', async () => {
    let starts = 0;
    let failedOnce = false;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (!url.includes('tbl=')) {
          starts += 1;
          const seq = starts === 1 ? 4 : 9;
          return new Response(
            JSON.stringify({
              tenant: { id: 't1', slug: 'shop', display_name: 'Shop' },
              snapshot_seq: seq,
              exported_at: seq * 1000,
              tables: [{ tbl: 'products', rows: 1 }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (!failedOnce) {
          failedOnce = true;
          return new Response(
            JSON.stringify({
              error: {
                code: 'EXPORT_CHANGED',
                message: 'The shop changed during export; restart the export',
              },
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            tbl: 'products',
            rows: [{ id: 'p1', name_en: 'Phone', price: 100 }],
            next_after: 'p1',
            has_more: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const built = await buildTenantExport('t1', () => undefined);
    expect(starts).toBe(2);
    expect(calls.some((url) => url.includes('snapshot_seq=4'))).toBe(true);
    expect(calls.some((url) => url.includes('snapshot_seq=9'))).toBe(true);
    expect(built.filename).toContain('1970-01-01');
    expect(built.tables).toEqual([{ tbl: 'products', rows: 1 }]);
  });
});
