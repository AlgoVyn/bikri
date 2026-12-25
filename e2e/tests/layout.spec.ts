import { expect, test } from '@playwright/test';
import {
  expectNoHorizontalScroll,
  idbAll,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// Design layout invariants (docs/design-review-checklist.md). The screenshot matrix is
// attached on demand with VISUAL=1; CI always checks the geometry.

const WIDTHS = [390, 768, 1024, 1280, 1920] as const;
const ROUTES = [
  '/',
  '/sell',
  '/products',
  '/sales',
  '/expenses',
  '/day-close',
  '/settings',
  '/reports',
] as const;

async function seedVisualShop(page: import('@playwright/test').Page) {
  await openReadyShop(page, '/bikri/');
  await page.evaluate(async () => {
    await window.__bikriTest?.seedManyProducts(40);
    await window.__bikriTest?.seedTodaySales();
  });
  await page.reload();
  await page.waitForSelector('nav:not([data-testid="breadcrumbs"])');
}

test.describe('design layout invariants', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    if (testInfo.project.name !== 'desktop') {
      test.skip();
      return;
    }
    await page.waitForLoadState('domcontentloaded');
  });

  test('no horizontal scroll at 390, 768, 1024, 1280 and 1920', async ({
    page,
  }) => {
    await seedVisualShop(page);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      for (const route of ROUTES) {
        await page.evaluate((to) => window.__bikriTest?.navigate(to), route);
        await page.waitForFunction(
          () => !document.querySelector('[aria-busy="true"]'),
        );
        await page.waitForTimeout(route === '/reports' ? 250 : 120);
        await expectNoHorizontalScroll(page);
        if (process.env.VISUAL === '1') {
          await test
            .info()
            .attach(`${route.replaceAll('/', '_') || 'home'}-${width}.png`, {
              body: await page.screenshot(),
              contentType: 'image/png',
            });
        }
      }
    }
  });

  test('a deep-linked product keeps the selected row below the pinned catalogue controls', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.seedManyProducts(80));
    const products = await idbAll<{ id: string; name_en: string }>(
      page,
      'products',
    );
    const product = products.find((row) => row.name_en === 'Speaker 0079');
    expect(product).toBeDefined();
    await page.evaluate(
      (id) => window.__bikriTest?.navigate(`/products/${id}`),
      product?.id,
    );
    const master = page.getByTestId('products-master');
    const controls = master.locator('[data-list-sticky]');
    const selected = master.getByRole('link', { name: /Speaker 0079/ });
    await expect(controls.getByRole('searchbox')).toBeInViewport();
    await expect(selected).toBeInViewport();
    const toolbar = await controls.boundingBox();
    const row = await selected.boundingBox();
    expect(row?.y ?? 0).toBeGreaterThanOrEqual(
      (toolbar?.y ?? 0) + (toolbar?.height ?? 0) - 1,
    );
  });

  test('opening a row at the top of a scrolled catalogue keeps it below the sticky toolbar', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/products');
    await page.evaluate(() => window.__bikriTest?.seedManyProducts(140));
    const list = page.getByRole('list', { name: 'Products' });
    await expect(list.getByRole('link').first()).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 620));
    const nearTop = () =>
      list.getByRole('link').evaluateAll(
        (rows) =>
          rows
            .find((row) => {
              const top = row.getBoundingClientRect().top;
              return top >= 3 && top < 65;
            })
            ?.getAttribute('href') ?? '',
      );
    await expect.poll(nearTop).not.toBe('');
    const href = await nearTop();
    await list
      .locator(`a[href=${JSON.stringify(href)}]`)
      .click({ position: { x: 130, y: 8 } });
    const master = page.getByTestId('products-master');
    const selected = master.locator('[aria-current="page"]');
    const toolbar = master.locator('[data-list-sticky]');
    await expect(selected).toHaveAttribute('href', href);
    await expect
      .poll(async () => {
        const headerBox = await toolbar.boundingBox();
        const rowBox = await selected.boundingBox();
        return headerBox && rowBox
          ? rowBox.y - headerBox.y - headerBox.height
          : -999;
      })
      .toBeGreaterThanOrEqual(0);
  });

  test('opening a row under a scrolled list header keeps it below the sticky header', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/udhaar');
    await page.evaluate(async () => {
      for (let i = 0; i < 30; i += 1) {
        await window.__bikriTest?.seedCustomer({
          name: `Sticky header ${String(i).padStart(2, '0')}`,
          phone: `+9230011${String(i).padStart(5, '0')}`,
          balance: 100000,
        });
      }
    });
    const header = page.getByTestId('udhaar-list-header');
    await expect(header).toBeVisible();
    const rows = page.locator('[data-testid="udhaar-list-header"] ~ li a');
    await expect.poll(() => rows.count()).toBeGreaterThan(20);
    await page.evaluate(() => window.scrollTo(0, 900));
    await page.waitForTimeout(120);
    const target = await page.evaluate(() => {
      const h = document.querySelector('[data-testid="udhaar-list-header"]');
      if (!h) return null;
      const hb = h.getBoundingClientRect();
      const row = [
        ...document.querySelectorAll(
          '[data-testid="udhaar-list-header"] ~ li a',
        ),
      ].find((candidate) => {
        const box = candidate.getBoundingClientRect();
        return box.top < hb.bottom && box.bottom > hb.bottom + 24;
      });
      if (!row) return null;
      const box = row.getBoundingClientRect();
      return {
        href: row.getAttribute('href'),
        y: hb.bottom - box.top + 12,
      };
    });
    expect(target?.href).toBeTruthy();
    await page
      .locator(`a[href=${JSON.stringify(target?.href)}]`)
      .click({ position: { x: 120, y: target?.y ?? 12 } });
    const master = page.getByTestId('udhaar-master');
    const selected = master.locator('[aria-current="page"]');
    await expect(selected).toHaveAttribute('href', target?.href ?? '');
    const sticky = master.locator('[data-list-sticky]');
    await expect
      .poll(async () => {
        const headerBox = await sticky.boundingBox();
        const rowBox = await selected.boundingBox();
        const viewport = page.viewportSize()?.height ?? 800;
        if (!headerBox || !rowBox) return -999;
        const below = rowBox.y - (headerBox.y + headerBox.height);
        return rowBox.y + rowBox.height <= viewport ? below : -999;
      })
      .toBeGreaterThanOrEqual(0);
  });

  test('Urdu core screens stay inside the viewport', async ({ page }) => {
    await seedVisualShop(page);
    await page.evaluate(() => localStorage.setItem('bikri.language', 'ur'));
    await page.reload();
    await page.waitForSelector('nav:not([data-testid="breadcrumbs"])');
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      for (const route of ['/', '/sell', '/products', '/sales'] as const) {
        await page.evaluate((to) => window.__bikriTest?.navigate(to), route);
        await page.waitForTimeout(250);
        await expectNoHorizontalScroll(page);
      }
    }
  });

  test('200% zoom equivalent keeps core screens inside 640x400', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 640, height: 400 });
    await seedVisualShop(page);
    for (const route of [
      '/',
      '/sell',
      '/products',
      '/settings/shop',
    ] as const) {
      await page.evaluate((to) => window.__bikriTest?.navigate(to), route);
      await page.waitForTimeout(250);
      await expectNoHorizontalScroll(page);
    }
  });

  test('phone nav, sales tabs and pay action keep their sizes', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedVisualShop(page);

    const customers = page
      .locator('nav a[href$="/udhaar"] .rail-label')
      .first();
    expect(
      await customers.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);

    await page.evaluate(() => window.__bikriTest?.navigate('/sales'));
    await page.waitForTimeout(250);
    const billsTab = page.getByRole('tab', { name: /Bills/ });
    expect((await billsTab.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(
      44,
    );

    await page.evaluate(() => window.__bikriTest?.navigate('/sell'));
    await page.waitForTimeout(300);
    await page.getByTestId('sell-tile').first().click();
    await page.getByRole('button', { name: /View Cart/ }).click();
    await page.getByRole('button', { name: 'Sell', exact: true }).click();
    const done = page.getByTestId('pay-done');
    const box = await done.boundingBox();
    expect(box?.height ?? 0).toBeLessThan(70);
    await expect(done).toContainText(/Done/);
  });

  test('the phone offline pill is visible and fits the top bar', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedVisualShop(page);
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await expect(page.getByTestId('sync-pill')).toBeVisible();
    await expect(page.getByTestId('sync-pill')).toHaveText('Offline');
    await expectNoHorizontalScroll(page);
    await context.setOffline(false);
  });

  test('the desktop rail uses the avatar dot instead of a sync text pill', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await seedVisualShop(page);
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await expect(page.getByTestId('sync-pill')).toHaveCount(0);
    await expect(page.getByTestId('staff-menu')).toHaveAttribute(
      'data-sync-state',
      'offline',
    );
    await context.setOffline(false);
  });

  test('reports keeps its presets together and uses three metric columns at 1024', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await seedVisualShop(page);
    await page.evaluate(() => window.__bikriTest?.navigate('/reports'));
    await page.waitForTimeout(500);
    const today = await page
      .getByRole('button', { name: 'Today' })
      .boundingBox();
    const custom = await page
      .getByRole('button', { name: 'Custom' })
      .boundingBox();
    expect(Math.abs((today?.y ?? 0) - (custom?.y ?? 1))).toBeLessThan(2);
    const columns = await page.getByText('Average Bill').evaluate((element) => {
      const grid = element.parentElement?.parentElement;
      return grid
        ? getComputedStyle(grid).gridTemplateColumns.split(' ').length
        : 0;
    });
    expect(columns).toBe(3);
  });

  test('every till control is at least 44 px on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedVisualShop(page);
    await page.evaluate(() => window.__bikriTest?.navigate('/sell'));
    await page.waitForTimeout(300);
    await page.getByTestId('sell-tile').first().click();
    await page.getByTestId('cart-bar').click();
    await page.waitForTimeout(300);
    const small = await page.evaluate(() => {
      const main = document.querySelector('main');
      if (!main) return [];
      const nodes = Array.from(
        main.querySelectorAll<HTMLElement>(
          'button, a[href], input:not([type="hidden"]), select, textarea',
        ),
      );
      return nodes
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== 'hidden' &&
            style.display !== 'none' &&
            !el.closest('.sr-only') &&
            !el.classList.contains('sr-only') &&
            (rect.width < 44 || rect.height < 44)
          );
        })
        .map((el) => ({
          tag: el.tagName,
          label:
            el.getAttribute('aria-label') ??
            (el.textContent ?? '').trim().slice(0, 30),
          width: Math.round(el.getBoundingClientRect().width),
          height: Math.round(el.getBoundingClientRect().height),
        }));
    });
    expect(small).toEqual([]);
  });

  test('cart actions never clip and narrow carts get a full-width primary', async ({
    page,
  }) => {
    await seedVisualShop(page);
    for (const width of [360, 390, 1024, 1280] as const) {
      await page.setViewportSize({ width, height: width < 500 ? 800 : 768 });
      await page.evaluate(() => window.__bikriTest?.navigate('/sell'));
      await page.waitForTimeout(300);
      await page.getByTestId('sell-tile').first().click();
      // Below lg the cart is a sheet behind the "View cart" bar; open it once it renders.
      const bar = page.getByTestId('cart-bar');
      if (width < 1024) {
        await expect(bar).toBeVisible();
        if ((await bar.getAttribute('aria-expanded')) !== 'true') {
          await bar.click();
        }
      }
      await expect(page.getByTestId('cart-actions')).toBeVisible();
      const geometry = await page.getByTestId('cart-actions').evaluate((el) => {
        const box = el.getBoundingClientRect();
        const buttons = Array.from(el.querySelectorAll('button'));
        const rows = Array.from(el.querySelectorAll<HTMLElement>('div'));
        return {
          width: box.width,
          clipped: buttons
            .map((button) => {
              const rect = button.getBoundingClientRect();
              return {
                text: (button.textContent ?? '').trim(),
                out:
                  rect.left < box.left - 1 ||
                  rect.right > box.right + 1 ||
                  button.scrollWidth > button.clientWidth + 1,
              };
            })
            .filter((entry) => entry.out)
            .map((entry) => entry.text),
          scrolling: rows.some((row) => row.scrollWidth > row.clientWidth + 1),
          primary: buttons.at(-1)?.getBoundingClientRect().width ?? 0,
        };
      });
      expect(geometry.clipped, `clipped at ${width}`).toEqual([]);
      expect(geometry.scrolling, `scrolling row at ${width}`).toBe(false);
      await expect(page.getByTestId('save-quote')).toBeInViewport({
        ratio: 1,
      });
      if (width <= 1024) {
        // Narrow carts: the primary owns a full-width row (27 Nov M2 / 8 Dec M6).
        expect(geometry.primary).toBeGreaterThanOrEqual(geometry.width - 1);
      } else {
        expect(geometry.primary).toBeLessThan(geometry.width / 2);
      }
      await page.evaluate(() => window.__bikriTest?.navigate('/'));
    }
  });

  test('list pages keep one 16 px phone gutter', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedVisualShop(page);
    for (const route of ['/', '/sales', '/products', '/udhaar'] as const) {
      await page.evaluate((to) => window.__bikriTest?.navigate(to), route);
      await page.waitForTimeout(250);
      const left = await page.evaluate(() => {
        const lefts = Array.from(
          document.querySelectorAll<HTMLElement>('main *'),
        )
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              rect.width < window.innerWidth - 1 &&
              getComputedStyle(el).position !== 'fixed'
            );
          })
          .map((el) => Math.round(el.getBoundingClientRect().left));
        return Math.min(...lefts);
      });
      expect(left, route).toBeLessThanOrEqual(16);
    }
  });

  test('desktop rail keeps labels on one line and hides its scrollbar', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 700 });
    await seedVisualShop(page);
    const nav = page.getByTestId('brand-rail').locator('..');
    const rail = page.getByTestId('rail-scroll');
    const metrics = await nav.evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      labels: Array.from(
        element.querySelectorAll<HTMLElement>('a > span:last-child'),
      ).map((label) => getComputedStyle(label).whiteSpace),
    }));
    const scroll = await rail.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        scrollbarWidth: style.scrollbarWidth,
        overflowY: style.overflowY,
      };
    });
    expect(metrics.width).toBeGreaterThanOrEqual(88);
    expect(scroll.scrollbarWidth).toBe('none');
    expect(scroll.overflowY).toBe('auto');
    expect(metrics.labels.length).toBeGreaterThanOrEqual(8);
    expect(metrics.labels.every((whiteSpace) => whiteSpace === 'nowrap')).toBe(
      true,
    );

    // Urdu labels are shorter in Latin width terms but use the larger Naskh metrics.
    await setLanguage(page, 'ur');
    const overflowed = await nav.evaluate((element) =>
      Array.from(element.querySelectorAll<HTMLElement>('a > span:last-child'))
        .filter((label) => label.scrollWidth > label.clientWidth + 1)
        .map((label) => label.textContent),
    );
    expect(overflowed).toEqual([]);
    await setLanguage(page, 'en');
  });

  test('desktop rail compacts from the brand and remembers it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openReadyShop(page, '/bikri/');
    const nav = page.getByTestId('brand-rail').locator('..');
    await expect(nav).toHaveCSS('width', '88px');
    await expect(page.getByTestId('brand-rail')).toHaveAttribute(
      'aria-label',
      'Bikri — Compact',
    );
    await expect(page.getByTestId('brand-rail')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await page.getByTestId('brand-rail').click();
    await expect(nav).toHaveCSS('width', '64px');
    await expect(page.locator('main')).toHaveCSS('padding-left', '64px');
    await expect(page.locator('nav .rail-label').first()).toBeHidden();
    await expect(page.getByTestId('brand-rail')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByTestId('brand-rail')).toHaveAttribute(
      'title',
      'Expand',
    );
    await page.reload();
    await expect(nav).toHaveCSS('width', '64px');
    await page.getByTestId('brand-rail').click();
    await expect(nav).toHaveCSS('width', '88px');
    await expect(page.locator('nav .rail-label').first()).toBeVisible();
  });

  test('desktop rail spaces nav items and ends with the account avatar', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openReadyShop(page, '/bikri/');
    const links = page.getByTestId('rail-scroll').locator('a');
    const boxes = await links.evaluateAll((elements) =>
      elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, height: rect.height };
      }),
    );
    expect(boxes).toHaveLength(8);
    expect(Math.min(...boxes.map((box) => box.height))).toBeGreaterThanOrEqual(
      56,
    );
    await expect(page.getByTestId('rail-search')).toHaveCount(0);
    const lastNavBottom = Math.max(...boxes.map((box) => box.bottom));
    const staff = await page.getByTestId('staff-menu').boundingBox();
    expect(staff?.y ?? 0).toBeGreaterThan(lastNavBottom);
  });

  test('the page More menu stays inside the phone viewport in both directions', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openReadyShop(page, '/bikri/products');
    for (const language of ['en', 'ur'] as const) {
      await setLanguage(page, language);
      await page.getByTestId('page-actions-more').click();
      const menu = page.locator('.bikri-menu');
      await expect(menu).toBeVisible();
      const box = await menu.boundingBox();
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(390);
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
    }
    await setLanguage(page, 'en');
  });

  test('list density holds at 1280', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await seedVisualShop(page);
    await page.evaluate(() => window.__bikriTest?.navigate('/products'));
    await page.waitForTimeout(300);
    const rows = page.locator('[aria-posinset]');
    await expect(rows.first()).toBeVisible();
    const height = await rows
      .first()
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(height).toBeLessThanOrEqual(60);
    expect(height).toBeGreaterThanOrEqual(44);
    expect(await rows.count()).toBeGreaterThanOrEqual(8);
    const visible = await rows.evaluateAll(
      (elements) =>
        elements.filter((el) => {
          const rect = el.getBoundingClientRect();
          return rect.top >= 0 && rect.bottom <= window.innerHeight;
        }).length,
    );
    expect(visible).toBeGreaterThanOrEqual(8);
  });
});

test.describe('typography and RTL identifiers', () => {
  test.beforeEach(({ page }, testInfo) => {
    if (testInfo.project.name !== 'desktop') {
      test.skip();
      return;
    }
    void page;
  });

  test('Urdu keeps compact leading and LTR identifier fields', async ({
    page,
  }) => {
    await seedVisualShop(page);
    await setLanguage(page, 'ur');
    await page.evaluate(() => window.__bikriTest?.navigate('/settings/shop'));
    await page.waitForTimeout(600);

    // `text-receipt` is 9 px with a 1.5 line-height; the old universal Urdu rule
    // forced 1.7 and made the printed-size preview too tall.
    const metrics = await page
      .locator('.text-receipt')
      .first()
      .evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          fontSize: Number.parseFloat(style.fontSize),
          lineHeight: Number.parseFloat(style.lineHeight),
        };
      });
    expect(metrics.lineHeight / metrics.fontSize).toBeCloseTo(1.5, 2);

    const phone = page.locator('input[type="tel"]').first();
    await expect(phone).toHaveAttribute('dir', 'ltr');
    await setLanguage(page, 'en');
  });
});
