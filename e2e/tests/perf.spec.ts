import { expect, test } from '@playwright/test';
import { openReadyShop } from './helpers.ts';

// 08 §7 runtime budgets. The unthrottled keystroke stays under 50 ms in sell.spec.ts;
// these guards run the counter interactions at 4× CPU so a regression on a slow till is
// caught too. The budget scales with the throttle (50/80/100/150 ms × 4).
//
// The interaction and the wait both run in the page. Waiting with
// `requestAnimationFrame` would measure the 4× throttle itself (rAF drops to a few
// frames per second), not the app; a MutationObserver resolves on the actual DOM update.

/** The CDP session only exists on Chromium, which is what the POS ships on. */
async function throttle(page: import('@playwright/test').Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
}

test('Sell search stays under the keystroke budget at 4× CPU', async ({
  page,
}) => {
  await openReadyShop(page, '/bikri/sell');
  await page.evaluate(() => window.__bikriTest?.seedManyProducts(1000));
  await expect(page.getByTestId('sell-tile').first()).toBeVisible();

  await throttle(page);

  const times = await page.evaluate(async () => {
    const input = document.getElementById('sell-search') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    const out: number[] = [];
    for (const text of [
      'c',
      'ca',
      'cab',
      'cabl',
      'cable',
      'cable 0',
      'cable 00',
      'cable 001',
    ]) {
      const t0 = performance.now();
      setter?.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((resolve) =>
        requestAnimationFrame(() => setTimeout(resolve, 0)),
      );
      out.push(performance.now() - t0);
    }
    return out.sort((a, b) => a - b);
  });

  const median = times[Math.floor(times.length / 2)] ?? 0;
  expect(median).toBeLessThan(200);
});

test('Scan to cart line stays under the 4× budget', async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop',
    'the cart line is directly visible only on desktop',
  );
  await openReadyShop(page, '/bikri/sell');
  await page.evaluate(
    (list) => window.__bikriTest?.seedProducts(list),
    [
      { name: 'Cable', price: 50000, barcode: '8800000000998', stock: 20 },
      { name: 'Adapter', price: 50000, barcode: '8800000000999', stock: 20 },
    ],
  );
  await expect(page.getByTestId('sell-tile').first()).toBeVisible();
  await page.locator('#sell-search').focus();
  await throttle(page);

  // Warm the cart/live-query path; the budget is steady-state, not first-touch IDB.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const input = document.getElementById(
          'sell-search',
        ) as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set;
        setter?.call(input, '8800000000998');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
          }),
        );
        const observer = new MutationObserver(() => {
          if (document.querySelector('[data-testid="cart-line"]') !== null) {
            observer.disconnect();
            resolve();
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
      }),
  );

  const elapsed = await page.evaluate(
    (code) =>
      new Promise<number>((resolve, reject) => {
        const input = document.getElementById(
          'sell-search',
        ) as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set;
        setter?.call(input, code);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const before = document.querySelectorAll(
          '[data-testid="cart-line"]',
        ).length;
        const started = performance.now();
        const done = () => {
          const lines = document.querySelectorAll(
            '[data-testid="cart-line"]',
          ).length;
          if (lines > before) {
            observer.disconnect();
            resolve(performance.now() - started);
            return true;
          }
          return false;
        };
        const observer = new MutationObserver(done);
        observer.observe(document.body, { childList: true, subtree: true });
        input.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
          }),
        );
        if (done()) return;
        setTimeout(() => {
          observer.disconnect();
          reject(new Error('scan did not add a cart line'));
        }, 3_000);
      }),
    '8800000000999',
  );
  // 80 ms × 4, plus the DOM commit that makes the line observable; the observer
  // resolves after React paints the new cart line, not at the input handler.
  expect(elapsed).toBeLessThan(480);
});

test('Pay modal opens under the 4× budget', async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop',
    'the counter hotkeys are measured on the desktop profile',
  );
  await openReadyShop(page, '/bikri/sell');
  await page.evaluate(
    (list) => window.__bikriTest?.seedProducts(list),
    [{ name: 'Cable', price: 50000, stock: 20 }],
  );
  await page.getByTestId('sell-tile').first().click();
  await throttle(page);
  // Warm the dialog; the budget is the steady-state open, not first module parse.
  await page.keyboard.press('F8');
  await expect(
    page.getByRole('dialog', { name: 'Take Payment' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Take Payment' })).toHaveCount(
    0,
  );

  const elapsed = await page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const started = performance.now();
        const done = () => {
          if (document.querySelector('[role="dialog"]') !== null) {
            observer.disconnect();
            resolve(performance.now() - started);
            return true;
          }
          return false;
        };
        const observer = new MutationObserver(done);
        observer.observe(document.body, { childList: true, subtree: true });
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'F8',
            code: 'F8',
            bubbles: true,
          }),
        );
        if (done()) return;
        setTimeout(() => {
          observer.disconnect();
          reject(new Error('Pay dialog did not open'));
        }, 3_000);
      }),
  );
  // 100 ms × 4.
  expect(elapsed).toBeLessThan(400);
});

test('Done saves the bill under the 4× budget', async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop',
    'the counter hotkeys are measured on the desktop profile',
  );
  // Capture the sale transaction's IndexedDB completion separately from the
  // confirmation DOM update: the performance budget is the database commit (08 §7).
  await page.addInitScript(() => {
    const original = IDBDatabase.prototype.transaction;
    const commits: { start: number; end: number }[] = [];
    (
      window as unknown as { __bikriSaleCommits: typeof commits }
    ).__bikriSaleCommits = commits;
    IDBDatabase.prototype.transaction = function (
      this: IDBDatabase,
      stores: string | string[],
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) {
      const tx = original.call(this, stores, mode, options);
      const names = typeof stores === 'string' ? [stores] : [...stores];
      if (
        mode === 'readwrite' &&
        names.includes('sales') &&
        names.includes('outbox')
      ) {
        const entry = { start: performance.now(), end: 0 };
        commits.push(entry);
        tx.addEventListener('complete', () => {
          entry.end = performance.now();
        });
      }
      return tx;
    } as typeof IDBDatabase.prototype.transaction;
  });
  await openReadyShop(page, '/bikri/sell');
  await page.evaluate(
    (list) => window.__bikriTest?.seedProducts(list),
    [{ name: 'Cable', price: 50000, stock: 20 }],
  );
  await page.getByTestId('sell-tile').first().click();
  await page.keyboard.press('F8');
  await expect(
    page.getByRole('dialog', { name: 'Take Payment' }),
  ).toBeVisible();
  await throttle(page);
  // Warm the sale transaction; the budget is steady-state, not the first Dexie write.
  await page.getByTestId('pay-done').click();
  await expect(page.getByTestId('sale-saved')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('sale-saved')).toHaveCount(0);
  await page.getByTestId('sell-tile').first().click();
  await page.keyboard.press('F8');
  await expect(
    page.getByRole('dialog', { name: 'Take Payment' }),
  ).toBeVisible();

  const timing = await page.evaluate(
    () =>
      new Promise<{ commitMs: number; confirmationMs: number }>(
        (resolve, reject) => {
          const log = (
            window as unknown as {
              __bikriSaleCommits: { start: number; end: number }[];
            }
          ).__bikriSaleCommits;
          log.length = 0;
          const button = document.querySelector(
            '[data-testid="pay-done"]',
          ) as HTMLButtonElement | null;
          if (button === null) {
            reject(new Error('Done button missing'));
            return;
          }
          const started = performance.now();
          let confirmationMs: number | null = null;
          const timer = setInterval(check, 10);
          const timeout = setTimeout(() => {
            clearInterval(timer);
            observer.disconnect();
            reject(new Error('sale was not saved'));
          }, 5_000);
          const observer = new MutationObserver(check);
          observer.observe(document.body, { childList: true, subtree: true });
          function check(): boolean {
            if (
              confirmationMs === null &&
              document.querySelector('[data-testid="sale-saved"]') !== null
            ) {
              confirmationMs = performance.now() - started;
            }
            if (confirmationMs === null) return false;
            const commit = log.find((entry) => entry.end > 0);
            if (commit === undefined) return false;
            clearInterval(timer);
            clearTimeout(timeout);
            observer.disconnect();
            resolve({
              commitMs: commit.end - started,
              confirmationMs,
            });
            return true;
          }
          button.click();
          if (check()) return;
        },
      ),
  );
  // 150 ms × 4: the spec budget is the Dexie transaction commit.
  expect(timing.commitMs).toBeLessThan(600);
  // Confirmation is reported/asserted separately as a generous UI smoke bound; a slow
  // post-commit render must not be mistaken for a slow database commit.
  expect(timing.confirmationMs).toBeLessThan(1_500);
});

const REPORT_BILLS = 20_000;

/**
 * Seeds 20k three-line bills over the 90 business days ending today. Every timestamp is
 * anchored at local midday minus up to an hour, so it always falls on its assigned
 * business date even when the run starts just after midnight.
 */
async function seedReportFixture(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('bikri-dev');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const staff = await new Promise<{ id?: string }[]>((resolve, reject) => {
      const tx = db.transaction('staff', 'readonly');
      const request = tx.objectStore('staff').getAll();
      request.onsuccess = () => resolve(request.result as { id?: string }[]);
      request.onerror = () => reject(request.error);
    });
    const staffId = staff[0]?.id ?? 'st-1';
    const tz = 'Asia/Karachi';
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const DAY = 86_400_000;
    const today = fmt.format(new Date());
    const todayUtc = Date.parse(`${today}T00:00:00Z`);
    const from = new Date(todayUtc - 89 * DAY).toISOString().slice(0, 10);
    const N = 20_000;
    const PRODUCTS = 100;
    const now = Date.now();
    const tx = db.transaction(
      ['sales', 'sale_lines', 'payments', 'products'],
      'readwrite',
    );
    const sales = tx.objectStore('sales');
    const lines = tx.objectStore('sale_lines');
    const payments = tx.objectStore('payments');
    const products = tx.objectStore('products');
    for (let p = 0; p < PRODUCTS; p += 1) {
      products.put({
        id: `perf-product-${p}`,
        name_en: `Item ${p}`,
        name_ur: '',
        sku: `SKU-${p}`,
        unit: 'pc',
        price: 10000,
        avg_cost: 5000,
        track_stock: 0,
        min_stock_milli: 0,
        category_id: null,
        brand: '',
        created_at: now,
        updated_at: now,
        deleted_at: null,
        rev: 1,
      });
    }
    for (let i = 0; i < N; i += 1) {
      const dayStart = todayUtc - (i % 90) * DAY;
      const business = new Date(dayStart).toISOString().slice(0, 10);
      // Karachi is UTC+5 all year: 07:00 UTC is local noon; subtract under an
      // hour so the row stays between 11:00 and 12:00 on its business date.
      const at = dayStart + 7 * 3_600_000 - (i % 3600) * 1000;
      const saleId = `perf90-sale-${String(i).padStart(6, '0')}`;
      sales.put({
        id: saleId,
        invoice_no: `PR-A-${i}`,
        invoice_seq: i,
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: staffId,
        customer_id: null,
        business_date: business,
        created_at: at,
        line_count: 3,
        items_qty_milli: 3000,
        gross_total: 30000,
        item_discount_total: 0,
        subtotal: 30000,
        bill_discount_type: null,
        bill_discount_value: 0,
        bill_discount: 0,
        bundle_discount_total: 0,
        tax_rate_bp: 0,
        tax: 0,
        tax_inclusive: 0,
        rounding: 0,
        total: 30000,
        paid_total: 30000,
        udhaar_amount: 0,
        cash_tendered: 30000,
        change_given: 0,
        status: 'paid',
        replaces_sale_id: null,
        note: '',
      });
      for (let n = 0; n < 3; n += 1) {
        const product = (i + n) % PRODUCTS;
        lines.put({
          id: `perf90-line-${i}-${n}`,
          sale_id: saleId,
          line_no: n + 1,
          product_id: `perf-product-${product}`,
          business_date: business,
          name_snapshot: `Item ${product}`,
          sku_snapshot: `SKU-${product}`,
          qty_milli: 1000,
          unit_price: 10000,
          gross: 10000,
          discount_type: null,
          discount_value: 0,
          discount: 0,
          net: 10000,
          bill_discount_alloc: 0,
          tax_alloc: 0,
          rounding_alloc: 0,
          unit_cost_snapshot: 5000,
          below_cost: 0,
          serial: null,
          warranty_until: null,
          created_at: at,
        });
      }
      payments.put({
        id: `perf90-pay-${i}`,
        direction: 'in',
        method: 'cash',
        purpose: 'sale',
        amount: 30000,
        cash_tendered: 30000,
        change_given: 0,
        reference: '',
        sale_id: saleId,
        refund_id: null,
        purchase_id: null,
        supplier_return_id: null,
        party_type: null,
        party_id: null,
        note: '',
        branch_id: 'br-1',
        device_id: 'dev-1',
        staff_id: staffId,
        business_date: business,
        created_at: at,
      });
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    const inRange = await new Promise<number>((resolve, reject) => {
      const rtx = db.transaction('sales', 'readonly');
      const request = rtx
        .objectStore('sales')
        .index('business_date')
        .count(IDBKeyRange.bound(from, today));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return { from, to: today, inRange };
  });
}

/** Clear only report day-cache keys so the next worker request computes cold. */
async function clearReportDayCache(
  page: import('@playwright/test').Page,
): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('bikri-dev');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('kv', 'readwrite');
          const request = tx
            .objectStore('kv')
            .openCursor(IDBKeyRange.bound('report_day:', 'report_day:\uffff'));
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const cursor = request.result;
            if (cursor !== null) {
              cursor.delete();
              cursor.continue();
            }
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
          tx.onabort = () => {
            db.close();
            reject(tx.error);
          };
        };
      }),
  );
}

test('90-day report with 20k three-line bills is fast cold and warm', async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'desktop',
    'the 90-day report benchmark runs on the desktop profile',
  );
  test.setTimeout(120_000);
  await openReadyShop(page, '/bikri/');
  const range = await seedReportFixture(page);
  // A midnight-boundary bug used to drop some earliest-day bills outside the range.
  expect(range.inRange).toBe(REPORT_BILLS);

  // One direct cold detail request on a fresh worker (no prior Summary request).
  await clearReportDayCache(page);
  const direct = await page.evaluate(
    async (selected) => {
      const started = performance.now();
      const bundle = await window.__bikriTest!.requestReport(selected, {
        now: Date.now(),
        today: selected.to,
        timeZone: 'Asia/Karachi',
        detail: ['products'],
        slowMovers: false,
      });
      return {
        ms: performance.now() - started,
        bills: bundle.summary.bills,
        productRows: bundle.products.rows.length,
      };
    },
    {
      from: range.from,
      to: range.to,
    },
  );
  expect(direct.bills).toBe(REPORT_BILLS);
  expect(direct.productRows).toBeGreaterThan(0);

  // The UI sequence starts cold as well (the direct request warmed the same kv cache).
  await clearReportDayCache(page);
  await page.goto('/bikri/reports');
  await expect(page.getByTestId('reports-page')).toBeVisible();
  await expect(page.getByTestId('report-sold')).toBeVisible();
  const coldStart = Date.now();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  await page.getByLabel('From', { exact: true }).fill(range.from);
  await page.getByLabel('To', { exact: true }).fill(range.to);
  await expect(page.getByTestId('report-bills')).toContainText(
    String(REPORT_BILLS),
    { timeout: 30_000 },
  );
  const coldSummaryMs = Date.now() - coldStart;

  const productsStart = Date.now();
  await page.getByRole('tab', { name: 'Products' }).click();
  await expect(page.getByTestId('report-best-qty')).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId('report-best-qty')).toContainText('Item');
  const coldProductsMs = Date.now() - productsStart;

  const staffStart = Date.now();
  await page.getByRole('tab', { name: 'Staff' }).click();
  await expect(page.getByTestId('report-staff')).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId('report-staff')).toContainText(/20,?000/);
  const coldStaffMs = Date.now() - staffStart;

  await page.getByRole('tab', { name: 'Summary' }).click();
  await expect(page.getByTestId('report-sold')).toBeVisible();
  const warmStart = Date.now();
  await page.getByRole('tab', { name: 'Staff' }).click();
  await expect(page.getByTestId('report-staff')).toBeVisible({
    timeout: 5_000,
  });
  const warmStaffMs = Date.now() - warmStart;

  // Reverse tab order on a fresh page/worker: the daily cache is warm, but the
  // Products/Staff aggregates are cold and built once by the Staff-first request.
  const staffFirstPage = await page.context().newPage();
  await staffFirstPage.goto('/bikri/reports');
  await expect(staffFirstPage.getByTestId('reports-page')).toBeVisible();
  await expect(staffFirstPage.getByTestId('report-sold')).toBeVisible();
  await staffFirstPage
    .getByRole('button', { name: 'Custom', exact: true })
    .click();
  await staffFirstPage.getByLabel('From', { exact: true }).fill(range.from);
  await staffFirstPage.getByLabel('To', { exact: true }).fill(range.to);
  await expect(staffFirstPage.getByTestId('report-bills')).toContainText(
    String(REPORT_BILLS),
    { timeout: 30_000 },
  );
  const staffFirstStart = Date.now();
  await staffFirstPage.getByRole('tab', { name: 'Staff' }).click();
  await expect(staffFirstPage.getByTestId('report-staff')).toBeVisible({
    timeout: 30_000,
  });
  await expect(staffFirstPage.getByTestId('report-staff')).toContainText(
    /20,?000/,
  );
  const staffFirstFreshAggregatesMs = Date.now() - staffFirstStart;
  const productsAfterStaffStart = Date.now();
  await staffFirstPage.getByRole('tab', { name: 'Products' }).click();
  await expect(staffFirstPage.getByTestId('report-best-qty')).toBeVisible({
    timeout: 30_000,
  });
  await expect(staffFirstPage.getByTestId('report-best-qty')).toContainText(
    'Item',
  );
  const productsAfterStaffMs = Date.now() - productsAfterStaffStart;
  await staffFirstPage.close();

  const timings = {
    directColdDetailMs: Math.round(direct.ms),
    coldSummaryMs,
    coldProductsMs,
    coldStaffMs,
    warmStaffMs,
    staffFirstFreshAggregatesMs,
    productsAfterStaffMs,
  };
  testInfo.annotations.push({
    type: 'report-benchmark-ms',
    description: JSON.stringify(timings),
  });
  console.log('90-day report benchmark (ms)', timings);

  // Shared CI regression ceilings; the 2 s acceptance check runs on the reference PC.
  expect(direct.ms).toBeLessThan(15_000);
  expect(coldSummaryMs).toBeLessThan(15_000);
  expect(coldProductsMs).toBeLessThan(15_000);
  expect(coldStaffMs).toBeLessThan(15_000);
  expect(warmStaffMs).toBeLessThan(5_000);
  expect(staffFirstFreshAggregatesMs).toBeLessThan(15_000);
  expect(productsAfterStaffMs).toBeLessThan(15_000);
  if (process.env.BIKRI_REFERENCE_PC === '1') {
    for (const [name, ms] of Object.entries(timings))
      expect(ms, `${name} on reference PC`).toBeLessThan(2_000);
  }
});
