import { expect, type Page, test } from '@playwright/test';
import {
  expectNoHorizontalScroll,
  nextPaint,
  openReadyShop,
} from './helpers.ts';

// The reference app keeps the list beside the selected row on desktop (screens 08/10/12/13).

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box): boolean =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;

async function seedManyProducts(page: Page): Promise<void> {
  await openReadyShop(page, '/bikri/products');
  await page.evaluate(
    (products) => window.__bikriTest?.seedProducts(products),
    Array.from({ length: 40 }, (_, i) => ({
      name: `Product ${String(i + 1).padStart(2, '0')}`,
      price: 100000 + i * 1000,
      stock: 10,
    })),
  );
  await expect(page.getByTestId('products-master')).toBeVisible();
}
test.describe('desktop master–detail', () => {
  test.beforeEach(({ browserName: _b }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop layout');
  });

  test('sales: a bill opens beside the list', async ({ page }) => {
    await openReadyShop(page, '/bikri/sales');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedTodaySales();
    });
    await expect(page.getByText('Select a Bill')).toHaveCount(0);
    await page.getByRole('link', { name: /A-A-1/ }).click();
    await expect(page.getByTestId('sales-detail')).toBeVisible();
    await expect(page.getByTestId('sales-master')).toBeVisible();
    await expect(page.getByText('Select a Bill')).toHaveCount(0);
    await expect(page.getByTestId('sales-detail').locator('thead')).toHaveCSS(
      'position',
      'sticky',
    );
    await expect(page.getByTestId('sales-detail').locator('thead')).toHaveCSS(
      'background-color',
      'rgb(241, 245, 249)',
    );
    await expect(
      page.getByTestId('sales-master').getByText('Walk-In Customer'),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);
  });

  test('products: a product opens beside the list', async ({ page }) => {
    await openReadyShop(page, '/bikri/products');
    expect(
      await page.evaluate(
        () => getComputedStyle(document.documentElement).scrollbarWidth,
      ),
    ).toBe('thin');
    expect(
      await page.evaluate(() => {
        const rail = document.querySelector('[data-testid="rail-scroll"]');
        return rail ? getComputedStyle(rail).scrollbarWidth : null;
      }),
    ).toBe('none');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedProducts([
        { name: 'Samsung Galaxy A15 128GB', price: 5899900, stock: 12 },
      ]);
    });
    await expect(page.getByText('Select a Product')).toHaveCount(0);
    await page.getByRole('link', { name: /Samsung Galaxy A15/ }).click();
    await expect(page.getByTestId('products-detail')).toBeVisible();
    await expect(page.getByTestId('products-master')).toBeVisible();
    await expect(page.getByText('Select a Product')).toHaveCount(0);
    await expectNoHorizontalScroll(page);
  });

  test('products: a shop banner does not make the fixed panes overflow', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/products');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedProducts([
        { name: 'Read-Only product', price: 100000, stock: 5 },
      ]);
      await window.__bikriTest?.setKv('tenant_status', {
        status: 'read_only',
        since: 1,
      });
    });
    await expect(page.getByTestId('banner-read-only')).toBeVisible();
    await page.getByRole('link', { name: /Read-Only product/ }).click();
    await expect(page.getByTestId('products-detail')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollHeight <= window.innerHeight + 1,
        ),
      )
      .toBe(true);
    const detail = await page.getByTestId('products-detail').boundingBox();
    expect((detail?.y ?? 0) + (detail?.height ?? 0)).toBeLessThanOrEqual(
      (await page.evaluate(() => window.innerHeight)) + 1,
    );
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expectNoHorizontalScroll(page);
  });

  test('bill product opens full product and the list scrolls to it', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/sales');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedProducts(
        Array.from({ length: 40 }, (_, i) => ({
          name: `A Product ${String(i + 1).padStart(2, '0')}`,
          price: 100000,
          stock: 10,
        })),
      );
      await window.__bikriTest?.seedTodaySales();
    });
    await page.getByRole('link', { name: /A-A-1/ }).click();
    const bill = page.getByTestId('sales-detail');
    await expect(bill).toBeVisible();
    await bill.getByRole('link', { name: /Charger/ }).click();
    await page.getByRole('button', { name: 'Open Full Product' }).click();
    await expect(page).toHaveURL(/\/bikri\/products\/[A-Z0-9]+$/);
    await expect(page.getByTestId('products-detail')).toBeVisible();
    const pane = page
      .getByTestId('products-master')
      .locator('[data-list-scroll]');
    await expect
      .poll(() => pane.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await expect(
      page
        .getByTestId('products-master')
        .getByRole('link', { name: /Charger/ }),
    ).toBeVisible();
  });

  test('products: the detail has a Back to Products link on desktop', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/products');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedProducts([
        { name: 'Back button product', price: 100000, stock: 5 },
      ]);
    });
    await page.getByRole('link', { name: /Back button product/ }).click();
    const detail = page.getByTestId('products-detail');
    await expect(detail).toBeVisible();
    await detail.getByRole('link', { name: 'Back to Products' }).click();
    await expect(page).toHaveURL(/\/bikri\/products$/u);
    await expect(page.getByTestId('products-master')).toBeVisible();
    await expect(page.getByTestId('products-detail')).toHaveCount(0);
  });

  test('lists are centred in the workspace while no row is selected', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 800 });
    await openReadyShop(page, '/bikri/products');
    const sections = [
      { testId: 'products-master', path: '/products' },
      { testId: 'sales-master', path: '/sales' },
      { testId: 'udhaar-master', path: '/udhaar' },
      { testId: 'suppliers-master', path: '/suppliers' },
    ] as const;
    for (const section of sections) {
      await page.evaluate(
        (to) => window.__bikriTest?.navigate(to),
        section.path,
      );
      const master = page.getByTestId(section.testId);
      await expect(master).toBeVisible();
      const outer = await master.boundingBox();
      const list = await master
        .locator(':scope > div > div')
        .first()
        .boundingBox();
      expect(outer && list).toBeTruthy();
      if (!outer || !list) continue;
      const startGap = list.x - outer.x;
      const endGap = outer.x + outer.width - (list.x + list.width);
      expect(Math.abs(startGap - endGap)).toBeLessThan(2);
    }
  });

  test('products: selecting a row deep in the list keeps the pane position', async ({
    page,
  }) => {
    await seedManyProducts(page);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThan(0);
    await nextPaint(page);

    await page.locator('main a[href*="/products/"]').last().click();
    await expect(page.getByTestId('products-detail')).toBeVisible();
    const pane = page
      .getByTestId('products-master')
      .locator('[data-list-scroll]');
    await expect
      .poll(() => pane.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    expect(
      await pane.evaluate(
        (element) => getComputedStyle(element).scrollbarWidth,
      ),
    ).toBe('thin');
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expect(
      page
        .getByTestId('products-master')
        .getByRole('link', { name: /Product 40/ }),
    ).toBeVisible();
    const detail = await page.getByTestId('products-detail').boundingBox();
    expect(detail?.y ?? 999).toBeLessThan(200);
  });

  test('udhaar: a customer khata opens beside the list', async ({ page }) => {
    await openReadyShop(page, '/bikri/udhaar');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedCustomer({
        name: 'Bilal Ahmed',
        phone: '03001234567',
        balance: 125000,
      });
    });
    await expect(page.getByText('Select a Customer')).toHaveCount(0);
    await page.getByRole('link', { name: /Bilal Ahmed/ }).click();
    await expect(page.getByTestId('udhaar-detail')).toBeVisible();
    await expect(page.getByTestId('udhaar-master')).toBeVisible();
    const detailScrollers = await page
      .getByTestId('udhaar-detail')
      .locator('*')
      .evaluateAll(
        (elements) =>
          elements.filter((element) => {
            const overflow = getComputedStyle(element).overflowY;
            return overflow === 'auto' || overflow === 'scroll';
          }).length,
      );
    expect(detailScrollers).toBe(1);
    const detailWidth = await page
      .getByTestId('udhaar-detail')
      .evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
    expect(detailWidth.scrollWidth).toBeLessThanOrEqual(
      detailWidth.clientWidth + 1,
    );
    await expectNoHorizontalScroll(page);
  });

  test('udhaar: long customer list and khata keep only the two pane scrollbars', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/udhaar');
    const targetId = await page.evaluate(async () => {
      const id = await window.__bikriTest?.seedCustomer({
        name: 'Long History Customer',
        phone: '03001234567',
        balance: 500000,
      });
      for (let i = 0; i < 29; i += 1) {
        await window.__bikriTest?.seedCustomer({
          name: `Customer ${String(i).padStart(2, '0')}`,
          phone: '03001234567',
          balance: 100000,
        });
      }
      return id ?? '';
    });
    expect(targetId).not.toBe('');
    await page.evaluate(async (customerId) => {
      const open = indexedDB.open(
        `bikri-${localStorage.getItem('bikri.active_tenant') ?? 'dev'}`,
      );
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const now = Date.now();
      const tx = db.transaction('ledger_entries', 'readwrite');
      const store = tx.objectStore('ledger_entries');
      for (let i = 0; i < 80; i += 1) {
        const at = now - (100 - i) * 86_400_000;
        store.add({
          id: `E2ELEDGER${String(i).padStart(17, '0')}`,
          party_type: 'customer',
          party_id: customerId,
          amount: i % 2 === 0 ? 50000 : -20000,
          source_type: 'adjustment',
          source_id: null,
          note: i % 2 === 0 ? `Credit sale · INV-D-${i}` : 'Payment · Cash',
          branch_id: 'br-1',
          device_id: 'dev-1',
          staff_id: 'st-1',
          business_date: new Date(at).toISOString().slice(0, 10),
          created_at: at,
        });
      }
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, targetId);
    await page.reload();
    await expect(page.getByTestId('udhaar-list-header')).toBeVisible();
    await page.getByRole('link', { name: /Long History Customer/ }).click();
    const detail = page.getByTestId('udhaar-detail');
    await expect(detail).toBeVisible();
    await expect
      .poll(() => detail.locator('tbody tr').count())
      .toBeGreaterThan(80);
    const layout = await page.evaluate(() => {
      const scrollers = [...document.querySelectorAll('*')].filter((el) => {
        const style = getComputedStyle(el);
        const oy = style.overflowY;
        return (
          (oy === 'auto' || oy === 'scroll') &&
          style.scrollbarWidth !== 'none' &&
          el.scrollHeight > el.clientHeight + 1
        );
      });
      window.scrollTo(0, 500);
      return {
        docHeight: document.documentElement.scrollHeight,
        viewportHeight: window.innerHeight,
        scrollY: window.scrollY,
        scrollers: scrollers.length,
        masterScroller: Boolean(
          document.querySelector(
            '[data-testid="udhaar-master"] [data-list-scroll]',
          ),
        ),
      };
    });
    expect(layout.masterScroller).toBe(true);
    expect(layout.scrollers).toBe(2);
    expect(layout.docHeight).toBeLessThanOrEqual(layout.viewportHeight + 1);
    expect(layout.scrollY).toBe(0);
  });

  test('suppliers: a ledger opens beside the list', async ({ page }) => {
    await openReadyShop(page, '/bikri/suppliers');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedSupplier({
        name: 'Karachi Traders',
        phone: '03211234567',
      });
    });
    await expect(page.getByText('Select a Supplier')).toHaveCount(0);
    await page.getByRole('link', { name: /Karachi Traders/ }).click();
    const detail = page.getByTestId('suppliers-detail');
    await expect(detail).toBeVisible();
    await expect(page.getByTestId('suppliers-master')).toBeVisible();
    const title = await detail
      .getByRole('heading', { name: 'Karachi Traders' })
      .boundingBox();
    const action = await detail
      .getByRole('link', { name: 'Record Delivery' })
      .boundingBox();
    expect(title && action).toBeTruthy();
    if (title && action) expect(overlaps(title, action)).toBe(false);
    await expectNoHorizontalScroll(page);
  });
});

test('phone products: selecting a row opens the detail at the top', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'phone', 'phone layout');
  await seedManyProducts(page);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeGreaterThan(0);
  await nextPaint(page);
  await page.locator('main a[href*="/products/"]').last().click();
  await expect(page.getByTestId('products-detail')).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('phone sales: one pane at a time', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'phone', 'phone layout');
  await openReadyShop(page, '/bikri/sales');
  await page.evaluate(async () => {
    await window.__bikriTest?.seedTodaySales();
  });
  await expect(page.getByText('Select a Bill')).toBeHidden();
  await page.getByRole('link', { name: /A-A-1/ }).click();
  await expect(page.getByTestId('sales-detail')).toBeVisible();
  await expect(page.getByTestId('sales-master')).toBeHidden();
  await expect(page.getByTestId('topbar-back')).toBeVisible();
});

test('1024: the list and detail become one pane each', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'one 1024 pass is enough');
  await page.setViewportSize({ width: 1024, height: 768 });
  await openReadyShop(page, '/bikri/sales');
  await page.evaluate(async () => {
    await window.__bikriTest?.seedTodaySales();
  });
  await expect(page.getByText('Select a Bill')).toBeHidden();
  await page.getByRole('link', { name: /A-A-1/ }).click();
  await expect(page.getByTestId('sales-detail')).toBeVisible();
  await expect(page.getByTestId('sales-master')).toBeHidden();
  await expect(page.getByRole('link', { name: 'Back to Sales' })).toBeVisible();
});
