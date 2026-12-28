import { afterEach, describe, expect, it } from 'vitest';
import { unzip } from '../admin/zip.ts';
import { seedSampleDay } from '../dev/sampleDay.ts';
import { mergeRows, mergeScope } from '../sync/merge.ts';
import {
  buildShopExport,
  exportCsvColumns,
  observedCsvColumns,
  SHOP_EXPORT_TABLES,
  tableCsv,
} from './shopExport.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, readyDb, shopWithStock } from './testShop.ts';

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
  it('isolates bundle and void references across shops with colliding sale and movement ids', async () => {
    const a = await readyDb('archive-a');
    const b = await readyDb('archive-b');
    const product = {
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    };
    for (const db of [a, b]) {
      await addShop(db);
      await db.products.put({ ...product, id: 'p' });
      await db.sales.add({ id: 's', created_at: NOW });
      await db.sale_lines.add({
        id: 'line',
        sale_id: 's',
        product_id: 'p',
        bundle_id: 'bundle',
        created_at: NOW,
      });
      await db.stock_movements.bulkAdd([
        {
          id: 'sale-move',
          product_id: 'p',
          reason_code: 'sale',
          ref_id: 's',
          qty_delta_milli: -1000,
          created_at: NOW,
        },
        {
          id: 'return',
          product_id: 'p',
          reason_code: 'void_return',
          ref_id: 'v',
          qty_delta_milli: 1000,
          created_at: NOW,
        },
      ]);
    }
    await b.products.put({ ...product, id: 'bundle' });
    await b.sale_voids.add({ id: 'v', sale_id: 's', created_at: NOW });
    const { parseExportFile, validateRestoreReferences } = await import(
      '../admin/restore.ts'
    );
    const archive = await parseExportFile(
      (await buildShopExport(b, { now: NOW })).blob,
    );
    await expect(validateRestoreReferences(archive)).resolves.toBeUndefined();
    // B's valid archive cannot supply either missing parent in A.
    await expect(buildShopExport(a, { now: NOW })).rejects.toThrow(
      'inconsistent',
    );
    await a.products.put({ ...product, id: 'bundle' });
    await expect(buildShopExport(a, { now: NOW })).rejects.toThrow(
      'inconsistent',
    );
    await a.sale_voids.add({ id: 'v', sale_id: 's', created_at: NOW });
    await expect(buildShopExport(a, { now: NOW })).resolves.toMatchObject({
      manifest: { tenant: { id: a.tenantId } },
    });
  });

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

    // Rows already stored with a future timestamp (another till's fast clock) are
    // included whole by retrying with the cutoff advanced to the newest row seen.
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
    await db.quotation_lines.put({
      id: 'late-quote-line',
      quote_id: 'late-quote',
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
    expect(later.manifest.exported_at).toBe(NOW + 1_000);
    expect(laterSales.map((sale) => sale.id)).toContain('late-sale');
    expect(laterLines.map((line) => line.id)).toContain('late-line');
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
      status: 'converted',
      converted_sale_id: 'late-sale',
      converted_at: NOW + 1_500,
    });
  });

  it('does not trust the revision fast path while a snapshot pull is active', async () => {
    const db = await sample();
    await db.kv_runtime.put({
      key: 'snapshot_state',
      value: { seq: 1, tables: [], index: 0, after: '', done: 0 },
    });
    let progressCalls = 0;
    const exported = await buildShopExport(db, {
      now: NOW + 1_000,
      onProgress: () => {
        progressCalls += 1;
        if (progressCalls === 1) void db.kv_runtime.delete('snapshot_state');
      },
    });
    expect(exported.manifest.tables.sales).toBeGreaterThan(0);
    expect(progressCalls).toBeGreaterThan(SHOP_EXPORT_TABLES.length);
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

  it('restarts when a late ledger transaction lands between table reads (F4)', async () => {
    const db = await sample();
    const productId = (await db.products.toArray())[0]?.id ?? 'p1';
    let injected = false;
    let merge: Promise<unknown> | null = null;
    const exported = await buildShopExport(db, {
      now: NOW + 1000,
      onProgress: (progress) => {
        if (injected || progress.table !== 'sales') return;
        injected = true;
        // Include the next table build reads in the rw scope so the merge is ordered
        // before that read deterministically.
        merge = db.transaction(
          'rw',
          mergeScope(['sales', 'sale_lines', 'payments', 'quotations'], false),
          (tx) =>
            mergeRows(
              tx,
              [
                {
                  tbl: 'sales',
                  row: {
                    id: 'late-sale',
                    status: 'paid',
                    total: 1000,
                    business_date: TODAY,
                    created_at: NOW + 100,
                  } as never,
                },
                {
                  tbl: 'sale_lines',
                  row: {
                    id: 'late-line',
                    sale_id: 'late-sale',
                    product_id: productId,
                    business_date: TODAY,
                    created_at: NOW + 100,
                  } as never,
                },
                {
                  tbl: 'payments',
                  row: {
                    id: 'late-payment',
                    sale_id: 'late-sale',
                    amount: 1000,
                    business_date: TODAY,
                    created_at: NOW + 100,
                  } as never,
                },
              ],
              { caches: false },
            ),
        );
      },
    });
    await merge;
    const entries = await unzip(
      new Uint8Array(await exported.blob.arrayBuffer()),
    );
    const text = new TextDecoder();
    const table = (name: string) =>
      JSON.parse(
        text.decode(
          entries.find((entry) => entry.name === `json/${name}.json`)?.data,
        ),
      ) as { id: string }[];
    expect(table('sales').map((row) => row.id)).toContain('late-sale');
    expect(table('sale_lines').map((row) => row.id)).toContain('late-line');
    expect(table('payments').map((row) => row.id)).toContain('late-payment');
    expect(exported.manifest.tables.sales).toBe(3);
    expect(exported.manifest.tables.sale_lines).toBe(
      table('sale_lines').length,
    );
    expect(exported.manifest.tables.payments).toBe(table('payments').length);
  });

  it('streams a table past the page boundary and retries a clock-skewed row', async () => {
    const db = await readyDb('shop-export-pages');
    await addShop(db, { name: 'Big Shop' });
    const rows = Array.from({ length: 5_050 }, (_, i) => ({
      id: `sale-${String(i).padStart(6, '0')}`,
      invoice_no: `INV-${String(i).padStart(6, '0')}`,
      business_date: TODAY,
      total: i,
      created_at: NOW,
    }));
    // A complete document already stored with a future timestamp (clock-skewed till)
    // must be included whole rather than dropped by the initial cutoff.
    rows.push({
      id: 'sale-999999',
      invoice_no: 'INV-999999',
      business_date: TODAY,
      total: 1,
      created_at: NOW + 5_000,
    });
    await db.sales.bulkAdd(rows as never);
    await db.sale_lines.bulkAdd(
      rows.map((row, index) => ({
        id: `line-${String(index).padStart(6, '0')}`,
        sale_id: row.id,
        created_at: row.created_at,
      })) as never,
    );
    const exported = await buildShopExport(db, { now: NOW + 1_000 });
    expect(exported.manifest.exported_at).toBe(NOW + 1_000);
    expect(exported.manifest.tables.sales).toBe(5_051);
    const entries = await unzip(
      new Uint8Array(await exported.blob.arrayBuffer()),
    );
    const text = new TextDecoder();
    const sales = JSON.parse(
      text.decode(
        entries.find((entry) => entry.name === 'json/sales.json')?.data,
      ),
    ) as { id: string }[];
    expect(sales).toHaveLength(5_051);
    expect(sales.map((sale) => sale.id)).toContain('sale-999999');
    const csv = text
      .decode(entries.find((entry) => entry.name === 'csv/sales.csv')?.data)
      .replace(/^\uFEFF/u, '');
    expect(csv.trim().split('\r\n')).toHaveLength(5_052);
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

  it('retries a skewed-clock parent or child instead of slicing a document, and rejects truly incomplete data', async () => {
    const { parseExportFile, validateRestoreReferences } = await import(
      '../admin/restore.ts'
    );
    const db = await sample();
    const rowsOf = async (
      exported: Awaited<ReturnType<typeof buildShopExport>>,
    ) => {
      const entries = await unzip(
        new Uint8Array(await exported.blob.arrayBuffer()),
      );
      const text = new TextDecoder();
      const table = (name: string) =>
        JSON.parse(
          text.decode(
            entries.find((entry) => entry.name === `json/${name}.json`)?.data,
          ),
        ) as { id: string }[];
      return table;
    };
    // Fast-clock parent (created_at > cutoff) with a slow-clock child that is included.
    await db.sales.put({
      id: 'skew-parent',
      branch_id: 'br-1',
      staff_id: 'st-1',
      business_date: TODAY,
      total: 1000,
      created_at: NOW + 2_000,
    } as never);
    await db.sale_lines.put({
      id: 'skew-child',
      sale_id: 'skew-parent',
      business_date: TODAY,
      created_at: NOW + 100,
    } as never);
    const parentSkew = await buildShopExport(db, { now: NOW + 1_000 });
    expect(parentSkew.manifest.exported_at).toBe(NOW + 1_000);
    expect((await rowsOf(parentSkew))('sales').map((row) => row.id)).toContain(
      'skew-parent',
    );
    expect(
      (await rowsOf(parentSkew))('sale_lines').map((row) => row.id),
    ).toContain('skew-child');

    // Included parent with a fast-clock child excluded by the first cutoff.
    await db.sales.put({
      id: 'skew-parent-2',
      branch_id: 'br-1',
      staff_id: 'st-1',
      business_date: TODAY,
      total: 1000,
      created_at: NOW + 200,
    } as never);
    await db.sale_lines.put({
      id: 'skew-child-2',
      sale_id: 'skew-parent-2',
      business_date: TODAY,
      created_at: NOW + 3_000,
    } as never);
    const childSkew = await buildShopExport(db, { now: NOW + 1_000 });
    expect(childSkew.manifest.exported_at).toBe(NOW + 1_000);
    expect(
      (await rowsOf(childSkew))('sale_lines').map((row) => row.id),
    ).toContain('skew-child-2');
    const parsed = await parseExportFile(childSkew.blob);
    await expect(validateRestoreReferences(parsed)).resolves.toBeUndefined();

    // A genuinely orphaned reference with no future row cannot be fixed by retrying.
    const broken = await readyDb('shop-export-orphan');
    await addShop(broken, { name: 'Broken Shop' });
    await broken.products.put({
      id: 'orphan-product',
      name_en: 'Orphan',
      category_id: 'missing-category',
      created_at: NOW,
      updated_at: NOW,
    } as never);
    await expect(buildShopExport(broken, { now: NOW + 1_000 })).rejects.toThrow(
      'shop export is inconsistent',
    );
  });

  it('retries when a mutated sale status is missing its newer void row (POS-H3)', async () => {
    const db = await readyDb('shop-export-derived-status');
    await addShop(db, { name: 'Derived Status', timezone: TZ });
    await db.sales.add({
      id: 'old-voided',
      status: 'void',
      total: 1000,
      paid_total: 1000,
      udhaar_amount: 0,
      device_id: 'dev-1',
      staff_id: 'st-1',
      branch_id: 'br-1',
      business_date: TODAY,
      created_at: NOW - 10_000,
    } as never);
    await db.sale_lines.add({
      id: 'old-line',
      sale_id: 'old-voided',
      qty_milli: 1000,
      created_at: NOW - 10_000,
    } as never);
    await db.sale_voids.add({
      id: 'late-void',
      sale_id: 'old-voided',
      reason: 'Wrong item',
      replacement_sale_id: null,
      device_id: 'dev-1',
      staff_id: 'st-1',
      business_date: TODAY,
      created_at: NOW + 5_000,
    } as never);
    const exported = await buildShopExport(db, { now: NOW });
    expect(exported.manifest.exported_at).toBe(NOW);
    const entries = await unzip(
      new Uint8Array(await exported.blob.arrayBuffer()),
    );
    const text = new TextDecoder();
    const voids = JSON.parse(
      text.decode(
        entries.find((entry) => entry.name === 'json/sale_voids.json')?.data,
      ),
    ) as { id: string }[];
    expect(voids.map((row) => row.id)).toContain('late-void');
  });

  it('restarts on a late ledger transaction in every table gap and for completeSale with an earlier fixed clock', async () => {
    const gaps = ['sales', 'sale_lines', 'payments', 'stock_movements'];
    for (const [index, gap] of gaps.entries()) {
      const db = await sample();
      const productId = (await db.products.toArray())[0]?.id ?? 'p1';
      const device = (await db.kv.get('device')) as
        | { value?: { id?: string } }
        | undefined;
      const devId = device?.value?.id ?? 'dev-1';
      const lateSale = `late-gap-${gap}`;
      let work: Promise<unknown> | null = null;
      const exported = await buildShopExport(db, {
        now: NOW + 1_000,
        onProgress: (progress) => {
          if (work !== null || progress.table !== gap) return;
          const nextIndex =
            (SHOP_EXPORT_TABLES as readonly string[]).indexOf(gap) + 1;
          const nextTable = SHOP_EXPORT_TABLES[nextIndex] ?? 'expenses';
          const rows = [
            {
              tbl: 'sales',
              row: {
                id: lateSale,
                status: 'paid',
                total: 1000,
                business_date: TODAY,
                created_at: NOW + 100,
              },
            },
            {
              tbl: 'sale_lines',
              row: {
                id: `${lateSale}-line`,
                sale_id: lateSale,
                product_id: productId,
                business_date: TODAY,
                created_at: NOW + 100,
              },
            },
            {
              tbl: 'payments',
              row: {
                id: `${lateSale}-payment`,
                sale_id: lateSale,
                amount: 1000,
                business_date: TODAY,
                created_at: NOW + 100,
              },
            },
            {
              tbl: 'stock_movements',
              row: {
                id: `${lateSale}-movement`,
                product_id: productId,
                qty_delta_milli: -1000,
                reason_code: 'sale',
                ref_type: 'sale',
                ref_id: lateSale,
                branch_id: 'br-1',
                device_id: devId,
                staff_id: 'st-1',
                business_date: TODAY,
                created_at: NOW + 100,
              },
            },
          ];
          work = db.transaction(
            'rw',
            mergeScope(
              ['sales', 'sale_lines', 'payments', 'stock_movements', nextTable],
              false,
            ),
            (tx) => mergeRows(tx, rows as never, { caches: false }),
          );
        },
      });
      await work;
      const entries = await unzip(
        new Uint8Array(await exported.blob.arrayBuffer()),
      );
      const text = new TextDecoder();
      const table = (name: string) =>
        JSON.parse(
          text.decode(
            entries.find((entry) => entry.name === `json/${name}.json`)?.data,
          ),
        ) as { id: string }[];
      expect(
        table('sales').map((row) => row.id),
        gap,
      ).toContain(lateSale);
      expect(
        table('sale_lines').map((row) => row.id),
        gap,
      ).toContain(`${lateSale}-line`);
      expect(
        table('payments').map((row) => row.id),
        gap,
      ).toContain(`${lateSale}-payment`);
      expect(
        table('stock_movements').map((row) => row.id),
        gap,
      ).toContain(`${lateSale}-movement`);
      expect(index).toBeGreaterThanOrEqual(0);
    }

    const fx = await shopWithStock('shop-export-complete');
    const {
      addShop,
      NOW: STOCK_NOW,
      sale,
      t2Cart,
    } = await import('./testShop.ts');
    const { ledgerContext } = await import('./catalog.ts');
    const { completeSale } = await import('./sale.ts');
    await addShop(fx.db, { name: 'Complete Sale Shop' });
    const ctx = await ledgerContext(fx.db, 'st-1');
    const input = sale(t2Cart(fx.phone, fx.buds), [
      { method: 'cash', amount: 5_000_000 },
    ]);
    let completeWork: Promise<unknown> | null = null;
    const completeExport = await buildShopExport(fx.db, {
      now: STOCK_NOW + 1_000,
      onProgress: (progress) => {
        if (completeWork !== null || progress.table !== 'sales') return;
        completeWork = fx.db.transaction(
          'rw',
          fx.db.tables.map((table) => table.name),
          async () => {
            await completeSale(fx.db, input, ctx, STOCK_NOW - 1_000);
          },
        );
      },
    });
    await completeWork;
    const completeEntries = await unzip(
      new Uint8Array(await completeExport.blob.arrayBuffer()),
    );
    const completeText = new TextDecoder();
    const completeTable = (name: string) =>
      JSON.parse(
        completeText.decode(
          completeEntries.find((entry) => entry.name === `json/${name}.json`)
            ?.data,
        ),
      ) as { id: string; sale_id?: string }[];
    expect(completeTable('sales').map((row) => row.id)).toContain(input.saleId);
    expect(
      completeTable('sale_lines').some((row) => row.sale_id === input.saleId),
    ).toBe(true);
    expect(
      completeTable('payments').some((row) => row.sale_id === input.saleId),
    ).toBe(true);
    expect(
      completeTable('stock_movements').some(
        (row) => (row as { ref_id?: string }).ref_id === input.saleId,
      ),
    ).toBe(true);
  });
});
