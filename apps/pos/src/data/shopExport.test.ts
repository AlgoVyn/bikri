import { afterEach, describe, expect, it } from 'vitest';
import { unzip } from '../admin/zip.ts';
import { seedSampleDay } from '../dev/sampleDay.ts';
import {
  buildShopExport,
  exportCsvColumns,
  observedCsvColumns,
  SHOP_EXPORT_TABLES,
  tableCsv,
} from './shopExport.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, readyDb } from './testShop.ts';

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = '2026-10-27';

async function sample() {
  const db = await readyDb('shop-export');
  await addShop(db, { name: 'Bikri Mobile', timezone: TZ });
  await seedSampleDay(db, TODAY, NOW);
  return db;
}

describe('full shop export (screens/17 AC 6, 09 §3.3)', () => {
  it('zips every synced table with matching manifest counts, JSON paisa and CSV rupees', async () => {
    const db = await sample();
    const progress: string[] = [];
    const exported = await buildShopExport(db, {
      now: NOW + 1000,
      onProgress: (entry) => progress.push(entry.table),
    });
    expect(exported.filename).toMatch(
      /^bikri-export-bikri-mobile-\d{12}\.zip$/u,
    );
    expect(exported.manifest).toMatchObject({
      format: 'bikri-export',
      version: 2,
      exported_at: NOW + 1000,
      tenant: { display_name: 'Bikri Mobile' },
    });
    expect(Object.keys(exported.manifest.tables)).toEqual(SHOP_EXPORT_TABLES);
    expect(
      SHOP_EXPORT_TABLES.some((table) =>
        ['outbox', 'kv', 'carts', 'print_jobs', 'stock_levels'].includes(table),
      ),
    ).toBe(false);
    for (const table of SHOP_EXPORT_TABLES) {
      expect(exported.manifest.tables[table]).toBe(
        await db.table(table).count(),
      );
    }
    expect(progress).toEqual(SHOP_EXPORT_TABLES);

    const entries = await unzip(
      new Uint8Array(await exported.blob.arrayBuffer()),
    );
    const names = entries.map((entry) => entry.name);
    expect(names).toContain('manifest.json');
    expect(names).toContain('json/sales.json');
    expect(names).toContain('csv/sales.csv');
    expect(names).toHaveLength(1 + SHOP_EXPORT_TABLES.length * 2);
    const text = new TextDecoder();
    const manifest = JSON.parse(
      text.decode(
        entries.find((entry) => entry.name === 'manifest.json')?.data,
      ),
    );
    expect(manifest.tables.sales).toBe(2);

    const jsonSales = JSON.parse(
      text.decode(
        entries.find((entry) => entry.name === 'json/sales.json')?.data,
      ),
    ) as Record<string, unknown>[];
    expect(jsonSales).toHaveLength(2);
    expect(jsonSales[0]?.tenant_id).toBeUndefined();
    expect(jsonSales.map((sale) => sale.total)).toEqual(
      expect.arrayContaining([50000, 100000]),
    );

    // Till-only columns must not leak into the archive: the operator restore rejects
    // unknown columns, and `refund_lines.business_date` exists only in Dexie.
    const jsonRefundLines = JSON.parse(
      text.decode(
        entries.find((entry) => entry.name === 'json/refund_lines.json')?.data,
      ),
    ) as Record<string, unknown>[];
    expect(jsonRefundLines.length).toBeGreaterThan(0);
    expect(jsonRefundLines.every((line) => !('business_date' in line))).toBe(
      true,
    );

    const salesCsv = text
      .decode(entries.find((entry) => entry.name === 'csv/sales.csv')?.data)
      .replace(/^\uFEFF/u, '');
    const [header, ...rows] = salesCsv.trim().split('\r\n');
    expect(header).toContain('total');
    expect(header).toContain('created_at');
    expect(rows.some((row) => row.includes('1000.00'))).toBe(true);
    expect(rows.some((row) => row.includes(',50000,'))).toBe(false);
    expect(rows[0]).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+05:00/u);

    // A row created after the export start is left out with its children, so a
    // restore never receives an orphan line.
    await db.sales.put({
      id: 'late-sale',
      invoice_no: 'L-1',
      business_date: TODAY,
      created_at: NOW + 2_000,
    } as never);
    await db.sale_lines.put({
      id: 'late-line',
      sale_id: 'late-sale',
      created_at: NOW + 2_000,
    } as never);
    await db.quotations.put({
      id: 'late-quote',
      quote_no: 'Q-LATE',
      status: 'converted',
      converted_sale_id: 'late-sale',
      converted_at: NOW + 1_500,
      created_at: NOW,
    } as never);
    const later = await buildShopExport(db, { now: NOW + 1_000 });
    const laterEntries = await unzip(
      new Uint8Array(await later.blob.arrayBuffer()),
    );
    const laterText = new TextDecoder();
    const laterSales = JSON.parse(
      laterText.decode(
        laterEntries.find((entry) => entry.name === 'json/sales.json')?.data,
      ),
    ) as { id: string }[];
    const laterLines = JSON.parse(
      laterText.decode(
        laterEntries.find((entry) => entry.name === 'json/sale_lines.json')
          ?.data,
      ),
    ) as { id: string }[];
    expect(laterSales.map((sale) => sale.id)).not.toContain('late-sale');
    expect(laterLines.map((line) => line.id)).not.toContain('late-line');
    const laterQuotes = JSON.parse(
      laterText.decode(
        laterEntries.find((entry) => entry.name === 'json/quotations.json')
          ?.data,
      ),
    ) as {
      id: string;
      status: string;
      converted_sale_id: string | null;
      converted_at: number | null;
    }[];
    expect(
      laterQuotes.find((quote) => quote.id === 'late-quote'),
    ).toMatchObject({
      status: 'open',
      converted_sale_id: null,
      converted_at: null,
    });
  });

  it('uses the shop time zone for CSV timestamps and keeps hidden columns out', async () => {
    const db = await readyDb('shop-export-tz');
    await addShop(db, { name: 'Bikri Mobile', timezone: 'Asia/Kathmandu' });
    await seedSampleDay(db, TODAY, NOW);
    const exported = await buildShopExport(db, { now: NOW + 1000 });
    const entries = await unzip(
      new Uint8Array(await exported.blob.arrayBuffer()),
    );
    const text = new TextDecoder();
    const salesCsv = text
      .decode(entries.find((entry) => entry.name === 'csv/sales.csv')?.data)
      .replace(/^\uFEFF/u, '');
    expect(salesCsv).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+05:45/u);
    const products = JSON.parse(
      text.decode(
        entries.find((entry) => entry.name === 'json/products.json')?.data,
      ),
    ) as Record<string, unknown>[];
    for (const product of products) {
      expect(product).not.toHaveProperty('on_hand_milli');
      expect(product).not.toHaveProperty('cost_changed_at');
    }
  });

  it('streams a table past the page boundary and keeps the point-in-time cut', async () => {
    const db = await readyDb('shop-export-pages');
    await addShop(db, { name: 'Big Shop' });
    const rows = Array.from({ length: 5_050 }, (_, i) => ({
      id: `sale-${String(i).padStart(6, '0')}`,
      invoice_no: `INV-${String(i).padStart(6, '0')}`,
      business_date: TODAY,
      total: i,
      created_at: NOW,
    }));
    // One more row created after the export starts must not appear in either entry.
    rows.push({
      id: 'sale-999999',
      invoice_no: 'INV-999999',
      business_date: TODAY,
      total: 1,
      created_at: NOW + 5_000,
    });
    await db.sales.bulkAdd(rows as never);
    const exported = await buildShopExport(db, { now: NOW + 1_000 });
    expect(exported.manifest.tables.sales).toBe(5_050);
    const entries = await unzip(
      new Uint8Array(await exported.blob.arrayBuffer()),
    );
    const text = new TextDecoder();
    const sales = JSON.parse(
      text.decode(
        entries.find((entry) => entry.name === 'json/sales.json')?.data,
      ),
    ) as { id: string }[];
    expect(sales).toHaveLength(5_050);
    expect(sales.map((sale) => sale.id)).not.toContain('sale-999999');
    const csv = text
      .decode(entries.find((entry) => entry.name === 'csv/sales.csv')?.data)
      .replace(/^\uFEFF/u, '');
    expect(csv.trim().split('\r\n')).toHaveLength(5_051);
  });

  it('uses canonical CSV columns plus local-only ones and hides server columns', () => {
    const refundColumns = exportCsvColumns('refund_lines', [
      { id: 'rl', refund_id: 'r', business_date: '2026-10-27' },
    ]);
    expect(refundColumns).toContain('business_date');
    expect(refundColumns).toContain('sale_line_id');
    const productColumns = exportCsvColumns('products', [
      { id: 'p', on_hand_milli: 1, cost_changed_at: 2 },
    ]);
    expect(productColumns).not.toContain('on_hand_milli');
    expect(productColumns).not.toContain('cost_changed_at');
    expect(productColumns).not.toContain('tenant_id');

    // The operator export has no local-only columns, so its header is the observed
    // columns minus the same hidden/tenant fields.
    expect(
      observedCsvColumns('products', [
        { id: 'p', tenant_id: 't', name_en: 'Phone', bundle_since: 1 },
      ]),
    ).toEqual(['id', 'name_en']);
  });

  it('hardens CSV cells and converts percent, paisa and timestamp fields', () => {
    const csv = tableCsv([
      {
        id: 'row-1',
        note: '=HYPERLINK("https://evil")',
        discount_type: 'pct',
        discount_value: 1000,
        amount: -12345,
        cost_snapshot: 500,
        bundle_discount_total: 600,
        card_total: 700,
        bank_total: 800,
        udhaar_given: 900,
        created_at: NOW,
        deleted_at: null,
        details: { a: 1 },
      },
    ]).replace(/^\uFEFF/u, '');
    const [header, row] = csv.trim().split('\r\n');
    expect(header).toContain('cost_snapshot');
    expect(row).toContain("'=HYPERLINK");
    expect(row).toContain(',10.00,');
    expect(row).toContain(',-123.45,');
    expect(row).toContain(',5.00,');
    expect(row).toContain(',6.00,');
    expect(row).toContain(',7.00,');
    expect(row).toContain(',8.00,');
    expect(row).toContain(',9.00,');
    expect(row).toContain('""a"":1');
    expect(row).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+05:00/u);
  });
});
