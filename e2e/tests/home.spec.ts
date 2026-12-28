import { expect, type Page, test } from '@playwright/test';
import {
  expectNoHorizontalScroll,
  expectNoSeriousAxe,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// T-013: app shell + Home (screens/04).

async function openWithSales(page: Page): Promise<void> {
  await openReadyShop(page, '/bikri/');
  await page.evaluate(() => window.__bikriTest?.seedTodaySales());
  await page.reload();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
}

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 0) < 1024;

test.describe('Home and shell (T-013)', () => {
  test('English: Today figures, recent bills, rail, search and N', async ({
    page,
  }) => {
    await openWithSales(page);
    await expect(
      page.getByRole('heading', { name: 'Welcome back, Adnan' }),
    ).toBeVisible();
    await expect(page.getByTestId('today-gross-sales')).toContainText('1,500');
    await expect(page.getByTestId('today-gross-sales')).toContainText(
      '2 Bills',
    );
    await expect(page.getByTestId('today-refunds')).toContainText('500');
    await expect(
      page.getByTestId('today-refunds').getByText('Refunds', { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId('today-refunds')).toContainText('1 Refund');
    await expect(page.getByTestId('today-refunds')).not.toContainText(
      '1 Refunds',
    );
    await expect(page.getByTestId('today-net-sales')).toContainText(
      'Net Sales',
    );
    await expect(page.getByTestId('today-net-sales')).toContainText('Rs 1,000');
    await expect(page.getByTestId('today-profit')).toHaveCount(0);
    await expect(page.getByTestId('today-cash')).toContainText('750');
    await expect(page.getByTestId('today-udhaar-given')).toContainText(
      'Rs 300',
    );
    await expect(page.getByTestId('today-udhaar-received')).toContainText(
      'Rs 100',
    );
    await expect(
      page.getByTestId('today-credit-bills').locator('p').nth(1),
    ).toHaveText('1');
    await expect(page.getByTestId('today-credit-bills')).not.toContainText(
      'of 2',
    );
    const recent = page.getByRole('region', { name: 'Recent Bills' });
    await expect(
      recent.getByRole('link').filter({ hasText: 'A-A-2' }).first(),
    ).toContainText('A-A-2');
    await expect(
      page.getByRole('heading', { name: 'Needs Attention' }),
    ).toHaveCount(0);
    await expect(page.getByTestId('staff-menu')).toHaveAttribute(
      'data-sync-state',
      'pending',
    );
    await expect(page.getByTestId('staff-menu')).toHaveAttribute(
      'data-printer-state',
      'none',
    );
    await expect(page.getByTestId('staff-menu')).toHaveAttribute(
      'aria-label',
      /No Printer/,
    );

    const nav = page.getByRole('navigation', { name: 'Main' });
    if (isPhone(page)) {
      const homeTab = nav.getByRole('link', { name: /Home/ });
      const moreTab = nav.getByRole('button', { name: 'More' });
      await expect(homeTab).toHaveCSS('color', 'rgb(0, 107, 179)');
      await expect(moreTab).toHaveCSS('color', 'rgb(71, 85, 105)');
      await expect(nav.getByRole('link', { name: /Suppliers/ })).toBeHidden();
      await moreTab.click();
      await expect(
        page.locator('#more-menu').getByRole('link', { name: 'Suppliers' }),
      ).toBeVisible();
      await expect(
        page.locator('#more-menu').getByRole('link', { name: 'Settings' }),
      ).toHaveCount(0);
      await page
        .locator('#more-menu')
        .getByRole('link', { name: 'Reports' })
        .click();
      await expect(page).toHaveURL(/\/bikri\/reports$/);
      await expect(moreTab).toHaveCSS('color', 'rgb(0, 107, 179)');
      await homeTab.click();
      await expect(homeTab).toHaveCSS('color', 'rgb(0, 107, 179)');
    } else {
      await expect(page.getByTestId('staff-menu')).toBeVisible();
      await expect(page.getByTestId('rail-search')).toHaveCount(0);
      await expect(page.getByTestId('brand-rail')).toContainText('Bikri');
      await expect(page.getByTestId('rail-shop-name')).toHaveCount(0);
      for (const name of [
        'Home',
        'Sell',
        'Products',
        'Sales',
        'Customers',
        'Suppliers',
        'Expenses',
        'Reports',
      ]) {
        await expect(
          nav.getByRole('link', { name: new RegExp(`^${name}`) }),
        ).toBeVisible();
      }
      await expect(nav.getByRole('link', { name: /^Settings/ })).toHaveCount(0);
      await page.keyboard.press('Control+Shift+Digit8');
      await expect(page).toHaveURL(/\/bikri\/reports$/);
      await page.keyboard.press('Control+Shift+Digit1');
    }
    await page.getByTestId('staff-menu').click();
    await expect(page.getByTestId('staff-menu-identity')).toContainText(
      'Algovyn Mobiles',
    );
    await expect(page.getByTestId('staff-menu-identity')).toContainText(
      'Counter 1',
    );
    await page.keyboard.press('Escape');
    await expect(
      page.getByRole('heading', { name: 'Welcome back, Adnan' }),
    ).toBeVisible();
    await expectNoSeriousAxe(page);

    await page.keyboard.press('/');
    const search = page.locator('#global-search');
    await expect(search).toBeFocused();
    await search.fill('A-A-1');
    await expect(page.getByRole('option', { name: /A-A-1/ })).toBeVisible();
    await search.press('Enter');
    await expect(page).toHaveURL(/\/bikri\/sales\/[A-Z0-9]+$/);

    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name: /Home/ })
      .click();
    await page.locator('body').press('n');
    await expect(page).toHaveURL(/\/bikri\/sell$/);
  });

  test('Urdu: RTL Home with the same figures', async ({ page }) => {
    await openWithSales(page);
    await setLanguage(page, 'ur');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(
      page.getByRole('heading', { name: 'خوش آمدید، Adnan' }),
    ).toBeVisible();
    await expect(page.getByTestId('today-gross-sales')).toContainText('1,500');
    await expect(page.getByTestId('today-refunds')).toContainText('500');
    await expect(page.getByText('مجموعی فروخت')).toBeVisible();
    await expect(
      page.getByTestId('today-refunds').getByText('واپسیاں', { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId('today-net-sales')).toContainText(
      'خالص فروخت',
    );
    await expect(
      page.getByTestId('today-credit-bills').locator('p').nth(1),
    ).toHaveText('1');
    await expect(page.getByTestId('today-credit-bills')).not.toContainText(
      'میں سے',
    );
    await expect(page.getByRole('heading', { name: 'حالیہ بل' })).toBeVisible();
    await expectNoSeriousAxe(page);
    await expectNoHorizontalScroll(page);
    await setLanguage(page, 'en');
  });

  test('Roman Urdu: translated Home without raw keys', async ({ page }) => {
    await openWithSales(page);
    await setLanguage(page, 'roman-ur');
    await expect(page.locator('html')).toHaveAttribute('lang', 'roman-ur');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    await expect(
      page.getByRole('heading', { name: 'Khush aamdeed, Adnan' }),
    ).toBeVisible();
    await expect(page.getByText('Kul farokht')).toBeVisible();
    await expect(
      page.getByTestId('today-refunds').getByText('Wapsiyan', { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId('today-net-sales')).toContainText(
      'Khaalis farokht',
    );
    await expect(page.getByText('home.welcome')).toHaveCount(0);
    await setLanguage(page, 'en');
  });

  test('Ctrl+K opens search and ? opens the shortcut sheet', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.keyboard.press('Control+k');
    const commands = page.getByRole('dialog', {
      name: 'Search',
    });
    await expect(commands).toBeVisible();
    await expect(commands.getByText(/office\./u)).toHaveCount(0);
    await expectNoSeriousAxe(page);
    await commands
      .getByLabel('Search products, customers, bills or commands…')
      .fill('day close');
    await commands.getByRole('option', { name: /Day Close/ }).click();
    await expect(page).toHaveURL(/\/bikri\/day-close$/);
    await page.keyboard.press('Control+k');
    await expect(page.getByText('Recent')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('?');
    const sheet = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText(/office\./u)).toHaveCount(0);
  });

  test('Urdu: search opens from the account menu and finds a bill', async ({
    page,
  }) => {
    await openWithSales(page);
    await setLanguage(page, 'ur');
    await page.getByTestId('staff-menu').click();
    await expect(page.getByTestId('staff-menu-search')).toContainText('تلاش');
    await page.getByTestId('staff-menu-search').click();
    const dialog = page.getByRole('dialog', { name: 'تلاش' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('combobox').fill('A-A-1');
    await expect(dialog.getByRole('option', { name: /A-A-1/ })).toBeVisible();
    await expectNoSeriousAxe(page);
    await page.keyboard.press('Escape');
    await setLanguage(page, 'en');
  });

  test('an empty shop can load a starter catalogue', async ({ page }) => {
    await openReadyShop(page, '/bikri/');
    await page.getByRole('button', { name: 'Load Sample Products' }).click();
    await expect(page.getByText('8 sample products added.')).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Get Started' }),
    ).toBeVisible();
  });

  test('the setup card compacts once the catalogue and first sale exist', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedProducts([
        { name: 'Phone', price: 100000, stock: 1 },
      ]);
      await window.__bikriTest?.seedTodaySales();
    });
    await page.reload();
    const card = page.getByTestId('getting-started');
    await expect(card).toBeVisible();
    expect((await card.boundingBox())?.height ?? 999).toBeLessThan(160);
  });

  test('the staff menu switches language', async ({ page }) => {
    await openReadyShop(page, '/bikri/');
    await page.getByTestId('staff-menu').click();
    await expectNoSeriousAxe(page);
    await page.getByTestId('staff-menu-language').click();
    await page.getByRole('radio', { name: 'اردو' }).locator('..').click();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await setLanguage(page, 'en');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  });

  test('Urdu: the account menu keeps the role first', async ({ page }) => {
    await openReadyShop(page, '/bikri/');
    await setLanguage(page, 'ur');
    await page.getByTestId('staff-menu').click();
    const parts = page
      .getByTestId('staff-menu-identity')
      .locator('[data-identity-part]');
    await expect(parts).toHaveCount(3);
    expect((await parts.allTextContents())[0]).toBe('مالک');
    const boxes = await parts.evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect()),
    );
    // RTL: the first part must be the right-most one, not reordered by the
    // Latin shop/device names inside the same line.
    expect(boxes[0]?.x ?? 0).toBeGreaterThan(boxes[1]?.x ?? 0);
    await expectNoHorizontalScroll(page);
    await setLanguage(page, 'en');
  });

  test('the account menu is a bottom sheet on phones', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'phone', 'phone layout');
    await openReadyShop(page, '/bikri/');
    await page.getByTestId('staff-menu').click();
    const sheet = page.getByRole('dialog', { name: 'Account' });
    await expect(sheet).toBeVisible();
    const box = await sheet.boundingBox();
    expect(box?.y ?? 0).toBeGreaterThan(0);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(848);
    await expect(
      page.getByRole('button', { name: 'Close Dialog' }),
    ).toBeVisible();
  });

  test('the account menu is a full-width sheet on tablets', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'one tablet viewport');
    await page.setViewportSize({ width: 800, height: 1000 });
    await openReadyShop(page, '/bikri/');
    await page.getByTestId('staff-menu').click();
    const sheet = page.getByRole('dialog', { name: 'Account' });
    const box = await sheet.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(700);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(1004);
  });

  test('the account menu opens search on touch', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'phone', 'touch entry');
    await openReadyShop(page, '/bikri/');
    await page.getByTestId('staff-menu').click();
    await page.getByTestId('staff-menu-search').click();
    await expect(page.getByRole('dialog', { name: 'Search' })).toBeVisible();
  });

  test('Settings opens from the staff menu, never from the rail', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await expect(
      page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name: /^Settings/ }),
    ).toHaveCount(0);
    await page.getByTestId('staff-menu').click();
    await page.getByTestId('staff-menu-settings').click();
    await expect(page).toHaveURL(/\/bikri\/settings$/);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Settings' }),
    ).toBeVisible();
  });

  test('the account menu links sync and printer to settings', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.getByTestId('staff-menu').click();
    await expectNoSeriousAxe(page);
    await expect(page.getByTestId('account-status')).toContainText(
      'No Printer',
    );
    const describedBy = await page
      .getByTestId('account-status')
      .getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const description = page.locator(`[id="${describedBy}"]`);
    await expect(description).toContainText('Sync');
    await expect(description).toContainText('Printer');
    await page.getByTestId('account-status').click();
    await expect(page.getByTestId('sync-status')).toBeVisible();
    await expect(page.getByTestId('printer-status')).toContainText(
      'No Printer',
    );
    await page.getByTestId('sync-status').click();
    await expect(page).toHaveURL(/\/bikri\/settings\/sync$/);
  });

  test('a cashier sees no drawer cash, can view suppliers, and is turned away from owner pages', async ({
    page,
  }) => {
    await openWithSales(page);
    await page.evaluate(() => window.__bikriTest?.unlockAs('cashier', 'Sana'));
    await expect(
      page.getByRole('heading', { name: 'Welcome back, Sana' }),
    ).toBeVisible();
    await expect(page.getByTestId('today-profit')).toHaveCount(0);
    await expect(page.getByTestId('today-cash')).toHaveCount(0);
    await expect(page.getByTestId('today-gross-sales')).toContainText('1,500');
    await expect(page.getByTestId('today-refunds')).toContainText('500');
    await expect(page.getByTestId('today-net-sales')).toContainText(
      'Net Sales',
    );
    const nav = page.getByRole('navigation', { name: 'Main' });
    // `party.edit` lets a cashier view the supplier list; deliveries remain purchase.create.
    if (isPhone(page)) {
      await nav.getByRole('button', { name: 'More' }).click();
      await expect(
        page.locator('#more-menu').getByRole('link', { name: 'Suppliers' }),
      ).toBeVisible();
    } else {
      await expect(nav.getByRole('link', { name: /^Suppliers/ })).toBeVisible();
    }
    await page.evaluate(() => window.__bikriTest?.navigate('/suppliers'));
    await expect(
      page.getByRole('heading', { name: 'Suppliers', exact: true, level: 1 }),
    ).toBeVisible();
    await page.evaluate(() =>
      window.__bikriTest?.navigate('/settings/cashiers'),
    );
    await expect(page.getByText("You don't have access")).toBeVisible();
    await page.evaluate(() => window.__bikriTest?.navigate('/labels'));
    await expect(page.getByTestId('permission-no-access')).toBeVisible();
  });

  test('read-only and support banners; offline stays in the top bar', async ({
    page,
    context,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(async () => {
      await window.__bikriTest?.setKv('tenant_status', {
        status: 'read_only',
        since: 1,
      });
      await window.__bikriTest?.setKv('support', {
        until: Date.now() + 3_600_000,
        reason: 'Fix stock',
      });
    });
    await expect(page.getByTestId('banner-read-only')).toContainText(
      'This shop is read-only.',
    );
    await expect(page.getByTestId('banner-support')).toContainText(
      'Reason: Fix stock.',
    );
    await page.evaluate(() => window.__bikriTest?.navigate('/udhaar'));
    await expect(
      page.getByRole('button', { name: /New Customer/ }).first(),
    ).toBeDisabled();
    await page.evaluate(() => window.__bikriTest?.navigate('/expenses'));
    await expect(
      page.getByRole('button', { name: /New Expense/ }).first(),
    ).toBeDisabled();
    await page.evaluate(() => window.__bikriTest?.navigate('/day-close'));
    await expect(
      page.getByRole('button', { name: /Close Day/ }).first(),
    ).toBeDisabled();
    await page.evaluate(() => window.__bikriTest?.navigate('/'));
    await context.setOffline(true);
    await expect(page.getByTestId('banner-read-only')).toContainText(
      'This shop is read-only.',
    );
    await expect(page.getByTestId('banner-offline')).toHaveCount(0);
    await context.setOffline(false);
    await expectNoHorizontalScroll(page);
  });

  test('account menu shows the identity and a lock icon', async ({ page }) => {
    await openReadyShop(page, '/bikri/');
    await page.getByTestId('staff-menu').click();
    await expect(
      page.getByRole('button', { name: /Lock/ }).locator('svg'),
    ).toHaveCount(1);
    await expect(page.getByTestId('staff-menu-user')).toContainText('Adnan');
    await expect(page.getByTestId('staff-menu-identity')).toContainText(
      'Owner',
    );
  });

  test('the avatar status turns ready when a printer is configured', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(async () => {
      await window.__bikriTest?.setKv('printer', { transport: 'system' });
    });
    await expect(page.getByTestId('staff-menu')).toHaveAttribute(
      'data-printer-state',
      'ready',
    );
    await expect(page.getByTestId('staff-menu')).toHaveAttribute(
      'aria-label',
      /Printer Ready/,
    );
    await page.getByTestId('staff-menu').click();
    await expect(page.getByTestId('account-status')).toContainText(
      'Printer Ready',
    );
    await page.getByTestId('account-status').click();
    await expect(page.getByTestId('printer-status')).toContainText(
      'Printer Ready',
    );
  });

  for (const size of [
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
    { width: 1280, height: 800 },
    { width: 1920, height: 1080 },
  ]) {
    test(`no horizontal scroll at ${size.width}×${size.height} (AC 5)`, async ({
      page,
    }, testInfo) => {
      test.skip(
        testInfo.project.name !== 'desktop',
        'one pass covers all sizes',
      );
      await page.setViewportSize(size);
      await openWithSales(page);
      await expect(page.getByTestId('today-sold')).toBeVisible();
      await expectNoHorizontalScroll(page);
      await setLanguage(page, 'ur');
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      await expectNoHorizontalScroll(page);
      await setLanguage(page, 'en');
    });
  }
});
