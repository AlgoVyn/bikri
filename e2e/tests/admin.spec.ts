import { expect, test } from '@playwright/test';
import { expectNoSeriousAxe, idbAll, openReadyShop } from './helpers.ts';
import { createShop } from './syncHelpers.ts';

// T-031 (screens/19): the operator console against `wrangler dev`, where Access is not enforced
// for the local operator (13 §7.1). Desktop only.
test.beforeEach(({ browserName: _b }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'operator console is desktop');
});

test('operator console: overview, new shop with a one-time code, read-only and reactivate', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.goto('/bikri/admin');
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await expect(page).toHaveTitle('Bikri Operator Console');
  await expect(page.getByText('Platform Operator')).toBeVisible();
  // The console never opens a shop database or the PIN lock.
  await expect(page.getByTestId('lock-screen')).toHaveCount(0);

  await page.getByRole('link', { name: 'Shops' }).click();
  await expect(page.getByRole('heading', { name: 'Shops' })).toBeVisible();
  await page.getByRole('link', { name: 'New Shop' }).first().click();
  await expect(page.getByText('What Happens Next')).toBeVisible();
  const slug = `ui-${Date.now().toString(36)}`;
  await page.getByLabel('Display Name').fill(`Console ${slug}`);
  await page.getByLabel('Slug').fill(slug);
  await expect(page.getByText('Available.')).toBeVisible();
  await page.getByLabel('Owner Email').fill(`${slug}@e2e.test`);
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('Pairing Code — Shown Once')).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Pairing Code — Shown Once' }),
  ).toContainText(/[A-Z0-9]{4}-[A-Z0-9]{4}/);

  // The shop's page: make it read-only with a reason, then reactivate.
  await page.goto('/bikri/admin/tenants');
  await page.getByLabel('Search Shops').fill(slug);
  await page.getByRole('link', { name: `Console ${slug}` }).click();
  await expect(
    page.getByRole('heading', { name: `Console ${slug}` }),
  ).toBeVisible();
  await expect(page).toHaveTitle(`Console ${slug} — Bikri Operator Console`);
  await page.getByRole('button', { name: 'Make Read-Only' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Reason').fill('Payment overdue (e2e)');
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText(/Read-Only since/)).toBeVisible();
  await page.getByRole('button', { name: 'Reactivate' }).click();
  await page.getByRole('dialog').getByLabel('Reason').fill('Paid (e2e)');
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Confirm' })
    .click();
  await expect(page.getByText(/Active since/)).toBeVisible();
  await expect(page.getByText(/Payment overdue \(e2e\)/)).toBeVisible();
});

test('operator console follows the selected device theme', async ({ page }) => {
  await openReadyShop(page, '/bikri/settings/display');
  await page
    .getByRole('group', { name: 'Theme' })
    .getByRole('button', { name: 'Dark' })
    .click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect
    .poll(async () => {
      const rows = await idbAll<{ key: string; value: { theme?: string } }>(
        page,
        'kv',
      );
      return rows.find((row) => row.key === 'ui.prefs')?.value.theme;
    })
    .toBe('dark');
  await page.goto('/bikri/admin');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('operator console follows the language switcher and RTL direction', async ({
  page,
}) => {
  await page.goto('/bikri/admin');
  await page.getByTestId('admin-operator-menu').click();
  await page.getByRole('radio', { name: 'اردو' }).locator('..').click();
  await expect(page.getByRole('heading', { name: 'جائزہ' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('link', { name: 'دکانیں' })).toBeVisible();
});

test('operator rail compacts from the brand; the operator menu holds the account, language and Access note', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/bikri/admin');
  const rail = page.getByTestId('admin-rail');
  const brand = page.getByTestId('admin-brand-rail');
  await expect(rail).toHaveCSS('width', '88px');
  await expect(brand).toHaveAttribute('aria-pressed', 'false');
  await brand.click();
  await expect(rail).toHaveCSS('width', '64px');
  await expect(brand).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('nav .rail-label').first()).toBeHidden();

  await page.getByTestId('admin-operator-menu').click();
  const panel = page.getByTestId('admin-operator-panel');
  await expect(panel).toContainText('operator@example.com');
  await expect(panel).toContainText('Protected By Cloudflare Access');
  await expect(panel.getByRole('radio', { name: 'English' })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);

  await page.reload();
  await expect(rail).toHaveCSS('width', '64px');
  await brand.click();
  await expect(rail).toHaveCSS('width', '88px');
  await expect(page.locator('nav .rail-label').first()).toBeVisible();
});

test('operator console has no serious axe violations', async ({ page }) => {
  for (const path of [
    '/bikri/admin',
    '/bikri/admin/tenants',
    '/bikri/admin/tenants/new',
    '/bikri/admin/backups',
  ]) {
    await page.goto(path);
    await expect(page.locator('main')).not.toBeEmpty();
    await expectNoSeriousAxe(page);
  }
  // The operator trigger carries the Access email, and it stays LTR in Urdu.
  await page.goto('/bikri/admin');
  await expect(page.getByTestId('admin-operator-menu')).toHaveAttribute(
    'title',
    'Signed in as operator@example.com',
  );
});

test('tenant header pluralizes devices and the file pickers are localized', async ({
  page,
  request,
}) => {
  const shop = await createShop(request, `files-${Date.now()}@e2e.test`);
  await page.goto(`/bikri/admin/tenants/${shop.tenant.id}`);
  await expect(page.getByText('0 Devices')).toBeVisible();
  await page.getByRole('tab', { name: 'Devices' }).click();
  await expect(page.getByRole('button', { name: 'Choose File' })).toBeVisible();
  await expect(page.getByText('No file chosen')).toBeVisible();
  await expect(page.locator('input[type="file"]')).toHaveClass(/sr-only/u);
});
