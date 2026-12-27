import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import {
  expectNoHorizontalScroll,
  idbAll,
  idbPut,
  navigateTo,
  nextPaint,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// T-050: remaining Settings sections, tax mode and Activity (screens/17 ACs 1–3, 8; journey 19).

async function navigate(page: Page, path: string) {
  await navigateTo(page, path);
}

async function logoPng(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 300;
    canvas.height = 100;
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, 300, 100);
    return canvas.toDataURL('image/png');
  });
  return Buffer.from(dataUrl.split(',')[1] ?? '', 'base64');
}

test('an unpaired device does not claim server backup coverage', async ({
  page,
}) => {
  await openReadyShop(page, '/bikri/settings');
  await expect(page.getByText('On This Device Only')).toBeVisible();
  await expect(page.getByText('No Server Backup')).toBeVisible();
  await expect(page.getByText('Server Backups Scheduled Nightly')).toHaveCount(
    0,
  );
});

for (const locale of ['en', 'ur'] as const) {
  test(`review a conflicting replacement offline in ${locale}`, async ({
    page,
    context,
  }) => {
    await openReadyShop(page);
    await setLanguage(page, locale);
    for (const tbl of ['sales', 'sale_lines', 'payments']) {
      await idbPut(page, 'outbox', {
        tbl,
        kind: 'insert',
        tx_id: 'reissue',
        op_id: tbl,
        row_id: tbl,
        status: 'failed',
        last_error: 'SALE_VOID_CONFLICT',
        attempts: 1,
        created_at: 100,
        row:
          tbl === 'sales'
            ? { id: tbl, invoice_no: 'INV-A-128', replaces_sale_id: 'original' }
            : { id: tbl, sale_id: 'sales' },
      });
    }
    await navigate(page, '/settings/sync');
    const name =
      locale === 'en'
        ? 'Submit as separate sale'
        : 'الگ فروخت کے طور پر بھیجیں';
    const review = page.getByRole('button', { name });
    await expect(review).toBeVisible();
    await context.setOffline(true);
    await review.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('INV-A-128');
    await expectNoHorizontalScroll(page);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('failed-op')).toHaveCount(3);
    await review.click();
    await dialog.getByRole('button', { name }).click();
    await expect(page.getByTestId('failed-op')).toHaveCount(0);
    const queued = (await idbAll(page, 'outbox')).filter(
      (e) => e.row_id === 'sales',
    );
    expect(queued).toMatchObject([
      { status: 'pending', row: { replaces_sale_id: null } },
    ]);
  });

  test(`review rejected sales offline in ${locale}`, async ({
    page,
    context,
  }) => {
    await openReadyShop(page);
    await setLanguage(page, locale);
    const device = (
      await idbAll<{ key: string; value: { id: string } }>(page, 'kv')
    ).find((r) => r.key === 'device')?.value;
    await idbPut(page, 'kv', { key: 'device_token', value: 'offline-fixture' });
    for (const tbl of ['sales', 'sale_lines', 'payments', 'day_closes']) {
      await idbPut(page, 'outbox', {
        tbl,
        kind: 'insert',
        tx_id: tbl === 'day_closes' ? 'close' : 'bill',
        op_id: tbl,
        row_id: tbl,
        status: 'failed',
        last_error: 'CONSTRAINT_FAILED',
        attempts: 1,
        created_at: 100,
        row: {
          id: tbl,
          device_id: device?.id,
          invoice_no: 'INV-A-127',
          method: 'cash',
          created_at: 100,
          period_start: 80,
          period_end: 120,
        },
      });
    }
    await navigate(page, '/settings/sync');
    const review = page.getByRole('button', {
      name:
        locale === 'en'
          ? 'Recover Sales And Closes'
          : 'فروخت اور دن کی بندش بحال کریں',
    });
    await expect(review).toBeVisible();
    await context.setOffline(true);
    await review.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('INV-A-127');
    await expectNoHorizontalScroll(page);
    await dialog
      .getByRole('button', {
        name:
          locale === 'en'
            ? 'Approve And Retry'
            : 'منظور کر کے دوبارہ کوشش کریں',
      })
      .click();
    await expect(page.getByTestId('failed-op')).toHaveCount(0);
    const queued = (await idbAll(page, 'outbox')).filter(
      (e) => e.tx_id === 'bill' || e.tx_id === 'close',
    );
    expect(queued.map((e) => e.status)).toEqual([
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    expect(queued[0]?.sale_recovery).toMatchObject({
      rejected_op_ids: ['sales', 'sale_lines', 'payments'],
    });
    expect(queued[3]?.sale_recovery).toBeUndefined();
  });
}

test.describe('Settings (T-050)', () => {
  test('AC 1, 8: tax 17 + inclusive updates the preview, saves and appears in Activity', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    await expect(
      page.getByRole('heading', { name: 'Shop Profile & Receipt' }),
    ).toBeVisible();
    await expect(page.getByLabel('Prices Include Tax')).toHaveCount(0);
    await page.getByLabel('Sales Tax %').fill('17');
    await expect(page.getByLabel('Prices Include Tax')).toBeVisible();
    await page.getByLabel('Prices Include Tax').check();
    await expect(page.getByTestId('receipt-preview')).toContainText(
      'Sales Tax 17%',
    );
    await expect(page.getByTestId('receipt-preview')).toContainText(
      'Includes Sales Tax 17%',
    );
    await expect(
      page.getByRole('button', { name: 'Save', exact: true }),
    ).toHaveCount(0);
    await expect
      .poll(async () => {
        const [shop] = await idbAll<{
          tax_rate_bp: number;
          tax_mode: string;
        }>(page, 'shop');
        return shop ? [shop.tax_rate_bp, shop.tax_mode] : null;
      })
      .toEqual([1700, 'inclusive']);

    await page.goto('/bikri/settings/activity');
    await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible();
    await expect(
      page.getByRole('cell', { name: 'Shop settings' }).first(),
    ).toBeVisible();
    const [csv] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export CSV' }).click(),
    ]);
    const text = await readFile((await csv.path()) ?? '', 'utf8');
    expect(text).toContain('time,staff,device,action,entity,summary');
    expect(text).toContain('shop_change');

    await page.goto('/bikri/settings/about');
    await expect(page.getByRole('heading', { name: 'About' })).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Terms Of Use' }),
    ).toBeVisible();
    await expect(page.getByText(/Who runs Bikri\./u)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Privacy' })).toBeVisible();
    await expect(
      page.getByText(/No analytics, ads or tracking scripts\./u),
    ).toBeVisible();
  });

  test('a logo crop selects only the dragged area', async ({ page }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    const image = page.getByAltText('Logo Image To Crop');
    await page.getByTestId('logo-input').setInputFiles({
      name: 'logo.png',
      mimeType: 'image/png',
      buffer: await logoPng(page),
    });
    await expect(
      page.getByRole('dialog', { name: 'Select Logo Area' }),
    ).toBeVisible();
    const box = await image.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.8);
      await page.mouse.up();
    }
    await page.getByRole('button', { name: 'Use Selected Area' }).click();
    await expect
      .poll(async () => {
        const row = (
          await idbAll<{
            key: string;
            value: { width: number; height: number };
          }>(page, 'kv')
        ).find((entry) => entry.key === 'logo_bitmap');
        return row?.value.width ?? null;
      })
      .not.toBeNull();
    const logo = (
      await idbAll<{ key: string; value: { width: number; height: number } }>(
        page,
        'kv',
      )
    ).find((row) => row.key === 'logo_bitmap');
    expect(logo?.value.width).toBeGreaterThanOrEqual(119);
    expect(logo?.value.width).toBeLessThanOrEqual(121);
    expect(logo?.value.height).toBeGreaterThanOrEqual(59);
    expect(logo?.value.height).toBeLessThanOrEqual(61);
  });

  test('the crop area supports keyboard resizing', async ({ page }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    await page.getByTestId('logo-input').setInputFiles({
      name: 'logo.png',
      mimeType: 'image/png',
      buffer: await logoPng(page),
    });
    const area = page.getByRole('button', { name: 'Logo Crop Area' });
    await expect(area).toBeVisible();
    await area.focus();
    for (let step = 0; step < 10; step += 1)
      await page.keyboard.press('Shift+ArrowLeft');
    await page.getByRole('button', { name: 'Use Selected Area' }).click();
    await expect
      .poll(async () => {
        const row = (
          await idbAll<{
            key: string;
            value: { width: number; height: number };
          }>(page, 'kv')
        ).find((entry) => entry.key === 'logo_bitmap');
        return row?.value.width ?? null;
      })
      .not.toBeNull();
    const logo = (
      await idbAll<{ key: string; value: { width: number; height: number } }>(
        page,
        'kv',
      )
    ).find((row) => row.key === 'logo_bitmap');
    expect(logo?.value.width).toBe(240);
    expect(logo?.value.height).toBeGreaterThanOrEqual(99);
    expect(logo?.value.height).toBeLessThanOrEqual(101);
  });

  test('the shop logo auto-saves, and its preview survives navigation', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    await expect(
      page.getByRole('button', { name: 'Save', exact: true }),
    ).toHaveCount(0);

    await page.getByTestId('logo-input').setInputFiles({
      name: 'logo.png',
      mimeType: 'image/png',
      buffer: await logoPng(page),
    });
    await expect(
      page.getByRole('dialog', { name: 'Select Logo Area' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Use Selected Area' }).click();
    const logoPreview = page.getByTestId('logo-preview');
    await expect(logoPreview).toBeVisible();
    const receiptLogo = page
      .getByTestId('receipt-preview-card')
      .getByAltText('Logo As The Printer Prints It');
    await expect(receiptLogo).toBeVisible();
    expect(
      await receiptLogo.evaluate((img: HTMLImageElement) => img.naturalWidth),
    ).toBe(576);
    // The logo must not widen the preview: the paper follows the receipt text and
    // the logo is centred over it.
    const cardBox = await page
      .getByTestId('receipt-preview-card')
      .boundingBox();
    const textBox = await page.getByTestId('receipt-preview').boundingBox();
    const logoBox = await receiptLogo.boundingBox();
    expect(cardBox?.width ?? 0).toBeLessThan(400);
    expect(logoBox?.width ?? 0).toBeLessThanOrEqual((textBox?.width ?? 0) + 1);
    expect(
      Math.abs(
        (logoBox?.x ?? 0) +
          (logoBox?.width ?? 0) / 2 -
          ((textBox?.x ?? 0) + (textBox?.width ?? 0) / 2),
      ),
    ).toBeLessThanOrEqual(1);
    await expect
      .poll(async () => {
        const [shop] = await idbAll<{ logo_key: string | null }>(page, 'shop');
        return shop?.logo_key ?? null;
      })
      .toMatch(/^shop\/logo-[0-9a-f]{64}\.png$/u);
    const saved = await idbAll<{ key: string; value: { format?: string } }>(
      page,
      'kv',
    );
    const logoRow = saved.find((row) => row.key === 'logo_bitmap');
    expect(logoRow).toBeDefined();
    expect(logoRow?.value.format).toBe('rgba');

    await page.goto('/bikri/settings/activity');
    await page.goto('/bikri/settings/shop');
    await expect(logoPreview).toBeVisible();
    await expect(receiptLogo).toBeVisible();
    expect(
      await receiptLogo.evaluate((img: HTMLImageElement) => img.naturalWidth),
    ).toBe(576);

    // The logo stays uploaded but can be hidden from printed receipts.
    await page.getByLabel('Show Logo On Receipts').uncheck();
    await expect(receiptLogo).toHaveCount(0);
    await expect
      .poll(async () => {
        const [shop] = await idbAll<{ show_logo_on_receipt: number }>(
          page,
          'shop',
        );
        return shop?.show_logo_on_receipt;
      })
      .toBe(0);
    await page.goto('/bikri/settings/activity');
    await page.goto('/bikri/settings/shop');
    await expect(page.getByLabel('Show Logo On Receipts')).not.toBeChecked();
    await expect(logoPreview).toBeVisible();
    await expect(receiptLogo).toHaveCount(0);
    await page.getByLabel('Show Logo On Receipts').check();

    // Removing the logo is saved immediately too.
    await page.getByRole('button', { name: 'Remove Logo' }).click();
    await expect(logoPreview).toHaveCount(0);
    await expect
      .poll(async () => {
        const [shop] = await idbAll<{ logo_key: string | null }>(page, 'shop');
        return shop?.logo_key ?? null;
      })
      .toBeNull();
    await page.goto('/bikri/settings/activity');
    await page.goto('/bikri/settings/shop');
    await expect(logoPreview).toHaveCount(0);
    await expect(receiptLogo).toHaveCount(0);
  });

  test('the shop name is bold in the preview and can be hidden from receipts', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    await expect(
      page.getByRole('button', { name: 'Save', exact: true }),
    ).toHaveCount(0);
    const preview = page.getByTestId('receipt-preview');
    const shopName = preview.getByText('ALGOVYN MOBILES', { exact: true });
    await expect(shopName).toBeVisible();
    await expect(shopName).toHaveCSS('font-weight', '700');

    await page.getByLabel('Show Shop Name On Receipts').uncheck();
    await expect(shopName).toHaveCount(0);
    await expect(preview).toContainText('Hall Road');

    await expect
      .poll(async () => {
        const [shop] = await idbAll<{ show_shop_name_on_receipt: number }>(
          page,
          'shop',
        );
        return shop?.show_shop_name_on_receipt;
      })
      .toBe(0);
    await page.goto('/bikri/settings/shop');
    await expect(
      page.getByLabel('Show Shop Name On Receipts'),
    ).not.toBeChecked();
    await expect(
      page.getByTestId('receipt-preview').getByText('ALGOVYN MOBILES', {
        exact: true,
      }),
    ).toHaveCount(0);
  });

  for (const [locale, label] of [
    ['en', 'Show Bundle Contents On Customer Documents'],
    ['ur', 'گاہک کی دستاویزات پر بنڈل کی اشیاء دکھائیں'],
  ] as const) {
    test(`bundle contents switch saves per shop and updates the preview (${locale})`, async ({
      page,
    }) => {
      await openReadyShop(page, '/bikri/');
      if (locale === 'ur') await setLanguage(page, locale);
      await page.goto('/bikri/settings/shop');
      const preview = page.getByTestId('receipt-preview');
      await expect(preview).toContainText('Starter Pack');
      await expect(preview).toContainText('Samsung A15 4/128');
      await page.getByLabel(label).uncheck();
      await expect(preview).not.toContainText('Samsung A15 4/128');
      await expect(preview).toContainText('Starter Pack');
      await expect
        .poll(async () => {
          const [shop] = await idbAll<{ show_bundle_items: number }>(
            page,
            'shop',
          );
          return shop?.show_bundle_items;
        })
        .toBe(0);
      await page.goto('/bikri/settings/shop');
      await expect(page.getByLabel(label)).not.toBeChecked();
      await expect(page.getByTestId('receipt-preview')).not.toContainText(
        'Samsung A15 4/128',
      );
      await page.getByLabel(label).check();
      await expect(page.getByTestId('receipt-preview')).toContainText(
        'Samsung A15 4/128',
      );
      await expect
        .poll(async () => {
          const [shop] = await idbAll<{ show_bundle_items: number }>(
            page,
            'shop',
          );
          return shop?.show_bundle_items;
        })
        .toBe(1);
    });
  }

  test('AC 3: the last owner cannot be deactivated, and a cashier can be added', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/cashiers');
    // The staff-menu avatar is also named Adnan; the cashier row is in main.
    await page
      .locator('main')
      .getByRole('button', { name: /Adnan/ })
      .first()
      .click();
    const ownerDialog = page.getByRole('dialog', { name: 'Edit Cashier' });
    await expect(ownerDialog.getByText('Last Owner')).toBeVisible();
    await expect(ownerDialog.getByLabel('Active')).toBeDisabled();
    await expect(ownerDialog.getByLabel('Role')).toBeDisabled();
    await ownerDialog.getByRole('button', { name: 'Cancel' }).click();

    await page.getByRole('button', { name: 'Add Cashier' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add Cashier' });
    await dialog.getByLabel('Name').fill('Sana');
    await dialog.getByLabel('PIN (4–6 Digits)').fill('2580');
    await dialog.getByLabel('Repeat PIN').fill('2580');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Sana/ })).toBeVisible();
    const staff = await idbAll<{ name: string; role: string; active: number }>(
      page,
      'staff',
    );
    expect(staff.find((row) => row.name === 'Sana')).toMatchObject({
      role: 'cashier',
      active: 1,
    });
  });

  test('AC 2 + journey 19: a cashier sees device settings only and cannot open owner pages by URL', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.unlockAs('cashier'));
    await navigate(page, '/settings');
    // Scope to the page: the top-bar printer pill is also a link to Printer.
    const settings = page.getByRole('main');
    await expect(
      settings.getByRole('link', { name: /Receipt or A4 printer/ }),
    ).toBeVisible();
    await expect(
      settings.getByRole('link', { name: /Scanner & Display/ }),
    ).toBeVisible();
    await expect(settings.getByRole('link', { name: /Language/ })).toHaveCount(
      0,
    );
    await expect(settings.getByRole('link', { name: /Sync/ })).toBeVisible();
    await expect(settings.getByRole('link', { name: /About/ })).toBeVisible();
    await expect(settings.getByRole('link', { name: /Cashiers/ })).toHaveCount(
      0,
    );
    await expect(settings.getByRole('link', { name: /Activity/ })).toHaveCount(
      0,
    );
    await expect(
      settings.getByRole('link', { name: /Shop Profile/ }),
    ).toHaveCount(0);
    for (const path of [
      '/settings/shop',
      '/settings/cashiers',
      '/settings/activity',
    ]) {
      await navigate(page, path);
      await expect(page.getByTestId('settings-no-access')).toBeVisible();
    }
  });

  test('a manager cannot download the full shop copy with staff PIN verifiers', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.unlockAs('manager'));
    await navigate(page, '/settings/backup');
    await expect(
      page.getByText('Only the owner can download a full shop copy.'),
    ).toBeVisible();
  });

  test('Devices hides the unsynced import before enrolment; receipt preview stays compact', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings');
    await page.evaluate(() =>
      window.__bikriTest?.navigate('/settings/devices'),
    );
    const dialog = page.getByRole('dialog', { name: "Confirm It's You" });
    await dialog
      .waitFor({ state: 'visible', timeout: 2_000 })
      .catch(() => undefined);
    if (await dialog.isVisible()) {
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);
    }
    // The dev shop is not enrolled: importing ops needs a device token and is hidden
    // rather than offering a picker that cannot be used (UI-L7).
    await expect(
      page.getByRole('heading', { name: 'Import Unsynced Ops' }),
    ).toHaveCount(0);

    await page.goto('/bikri/settings/shop');
    await expect(page.getByTestId('receipt-preview-card')).toBeVisible();
    const box = await page.getByTestId('receipt-preview-card').boundingBox();
    expect(box?.width ?? 0).toBeLessThan(400);
  });

  test('Data Safety is visible and settings can be searched', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings');
    const main = page.getByRole('main');
    await expect(main.getByText('Data Safety')).toBeVisible();
    const search = main.getByLabel('Search Settings');
    await search.fill('printer');
    await expect(
      main.getByRole('link', { name: /Receipt or A4 printer/ }),
    ).toBeVisible();
    await expect(main.getByRole('link', { name: /Cashiers/ })).toHaveCount(0);
    await search.fill('zzzz');
    await expect(main.getByText('No settings match.')).toBeVisible();
  });

  test('desktop Settings is a centred index and a row opens that section', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop layout');
    await openReadyShop(page, '/bikri/settings');
    const settings = page.getByRole('main');
    const index = settings.getByTestId('settings-index');
    await expect(index).toBeVisible();
    await expect(
      settings.getByRole('heading', { level: 1, name: 'Settings' }),
    ).toBeVisible();
    await expect(settings.getByText('Choose A Setting')).toHaveCount(0);
    await expect(
      settings.getByRole('heading', { name: 'Shop Profile & Receipt' }),
    ).toHaveCount(0);
    await expect(settings.locator('a[aria-current="page"]')).toHaveCount(0);

    // The index is a normal centred page in the workspace, like Products and Sales.
    const indexBox = await index.boundingBox();
    const railBox = await page
      .getByRole('navigation', { name: 'Main' })
      .boundingBox();
    const viewport = page.viewportSize();
    expect(indexBox).not.toBeNull();
    const contentCenter =
      (railBox?.width ?? 0) +
      ((viewport?.width ?? 0) - (railBox?.width ?? 0)) / 2;
    expect(
      Math.abs(
        (indexBox as { x: number; width: number }).x +
          (indexBox as { width: number }).width / 2 -
          contentCenter,
      ),
    ).toBeLessThan(2);

    await settings
      .getByRole('link', { name: /Shop Profile & Receipt/ })
      .click();
    await expect(page).toHaveURL(/\/settings\/shop$/u);
    await expect(
      settings.getByRole('heading', {
        level: 1,
        name: 'Shop Profile & Receipt',
      }),
    ).toBeVisible();
    await expect(settings.getByTestId('settings-index')).toBeVisible();
    await expect(
      settings.getByTestId('settings-index').locator('a[aria-current="page"]'),
    ).toHaveAttribute('href', '/bikri/settings/shop');
    await expect(
      settings.getByRole('link', { name: 'Back', exact: true }),
    ).toHaveAttribute('href', '/bikri/settings');
  });

  test('Settings index has no selected section before choosing', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings');
    const settings = page.getByRole('main');
    await expect(settings.getByTestId('settings-index')).toBeVisible();
    await expect(settings.locator('a[aria-current="page"]')).toHaveCount(0);
    await expect(
      settings.getByRole('heading', { name: 'Shop Profile & Receipt' }),
    ).toHaveCount(0);
  });

  test('choosing a section opens it at the top of the page', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings');
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await nextPaint(page);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThan(0);

    await page.getByRole('link', { name: /About/ }).click();
    await expect(page.getByRole('heading', { name: 'About' })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeLessThan(10);
  });

  test('every Settings section has a Back button to Settings', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/printer');
    await page.getByRole('link', { name: 'Back', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/u);

    await page.goto('/bikri/settings/sync');
    await expect(page.getByTestId('sync-page')).toBeVisible();
    await page.getByRole('link', { name: 'Back', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/u);

    for (const path of ['/settings/devices', '/settings/backup']) {
      await page.goto(`/bikri${path}`);
      const dialog = page.getByRole('dialog', { name: "Confirm It's You" });
      await dialog
        .waitFor({ state: 'visible', timeout: 2_000 })
        .catch(() => undefined);
      if (await dialog.isVisible()) {
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(dialog).toHaveCount(0);
      }
      await expect(
        page.getByRole('link', { name: 'Back', exact: true }),
      ).toHaveAttribute('href', '/bikri/settings');
    }
  });

  test('AC 7: the #printer link opens the Printer section directly', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings#printer');
    await expect(page).toHaveURL(/\/settings\/printer$/u);
    await expect(
      page.getByRole('heading', { name: 'Printer', exact: true }),
    ).toBeVisible();
  });

  test('About shows version and terms without external source links', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/about');
    await expect(page.getByRole('heading', { name: 'About' })).toBeVisible();
    await expect(page.getByText(/^Version:/u)).toBeVisible();
    await expect(page.getByText(/^Build:/u)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Source code' })).toHaveCount(
      0,
    );
    await expect(page.getByRole('link', { name: 'Licence' })).toHaveCount(0);
    await expect(
      page.getByRole('heading', { name: 'Terms Of Use' }),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Privacy' })).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Keyboard Shortcuts' }),
    ).toHaveCount(0);

    // The manual check now reports the real result instead of a blanket "checked".
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await page.getByRole('button', { name: 'Check For Updates' }).click();
    await expect(page.getByText("You're on the latest version.")).toBeVisible({
      timeout: 15_000,
    });
  });

  test('device language, theme and text size apply immediately', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/display');
    await page
      .getByRole('group', { name: 'Theme' })
      .getByRole('button', { name: 'Dark' })
      .click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page
      .getByRole('group', { name: 'Text Size' })
      .getByRole('button', { name: '130%' })
      .click();
    await expect(page.locator('html')).toHaveCSS('font-size', '19.5px');
    await page
      .getByRole('group', { name: 'Lock-Screen Keypad' })
      .getByRole('button', { name: /Computer/ })
      .click();
    await expect(
      page.getByRole('button', { name: 'Save', exact: true }),
    ).toHaveCount(0);
    await expect
      .poll(async () => {
        const rows = await idbAll<{
          key: string;
          value: { keypad?: string };
        }>(page, 'kv');
        return rows.find((row) => row.key === 'ui.prefs')?.value.keypad;
      })
      .toBe('computer');
    await page.reload();
    await expect(
      page
        .getByRole('group', { name: 'Lock-Screen Keypad' })
        .getByRole('button', { name: /Computer/ }),
    ).toHaveAttribute('aria-pressed', 'true');
    await page
      .getByRole('main')
      .getByRole('group', { name: 'Language' })
      .getByRole('button', { name: 'اردو' })
      .click();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  });

  test('label settings save on selection without a Save button', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/labels');
    await expect(
      page.getByRole('button', { name: 'Save', exact: true }),
    ).toHaveCount(0);
    await page.getByLabel('Show Shop Name').check();
    await page.getByLabel('Label Size').selectOption('40x30');
    await expect
      .poll(async () => {
        const rows = await idbAll<{
          key: string;
          value: { showShop?: boolean; size?: string };
        }>(page, 'kv');
        const label = rows.find((row) => row.key === 'label')?.value;
        return label ? `${label.showShop}:${label.size}` : null;
      })
      .toBe('true:40x30');
    await page.reload();
    await expect(page.getByLabel('Show Shop Name')).toBeChecked();
    await expect(page.getByLabel('Label Size')).toHaveValue('40x30');
  });

  test('the shop card saves its details automatically', async ({ page }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    await expect(
      page.getByRole('button', { name: 'Save', exact: true }),
    ).toHaveCount(0);
    await page.getByLabel('Shop Name', { exact: true }).fill('Saved Shop');
    await expect
      .poll(async () => {
        const [shop] = await idbAll<{ name: string }>(page, 'shop');
        return shop?.name;
      })
      .toBe('Saved Shop');
  });

  test('branch settings save automatically without Save buttons', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    await expect(
      page.getByRole('button', { name: 'Save', exact: true }),
    ).toHaveCount(0);
    await page.getByLabel('Branch Name').fill('Main Branch');
    await page.getByLabel('Bill Prefix').fill('MN');
    await expect
      .poll(async () => {
        const [branch] = await idbAll<{
          name: string;
          bill_prefix: string;
        }>(page, 'branches');
        return branch ? [branch.name, branch.bill_prefix] : null;
      })
      .toEqual(['Main Branch', 'MN']);
  });

  test('branch edit flushes when navigating away before the debounce', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    await page.getByLabel('Branch Name').fill('Main Branch');
    await page.getByLabel('Bill Prefix').fill('MN');
    await navigate(page, '/settings');
    await expect
      .poll(async () => {
        const [branch] = await idbAll<{ name: string }>(page, 'branches');
        return branch?.name;
      })
      .toBe('Main Branch');
  });

  test('a valid branch field saves while another field is invalid, then both save after correction', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    const prefix = page.getByLabel('Bill Prefix');
    const branchName = page.getByLabel('Branch Name');
    await prefix.fill('M');
    await branchName.fill('New counter');
    await expect
      .poll(async () => {
        const [branch] = await idbAll<{ name: string }>(page, 'branches');
        return branch?.name;
      })
      .toBe('New counter');
    await prefix.fill('MN');
    await prefix.blur();
    await expect
      .poll(async () => {
        const [branch] = await idbAll<{
          name: string;
          bill_prefix: string;
        }>(page, 'branches');
        return branch ? [branch.name, branch.bill_prefix] : null;
      })
      .toEqual(['New counter', 'MN']);
    await page.reload();
    await expect(branchName).toHaveValue('New counter');
    await expect(prefix).toHaveValue('MN');
  });

  test('invalid auto-saved values are reported on blur after the debounce', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/shop');
    const shopName = page.getByLabel('Shop Name', { exact: true });
    await shopName.fill('');
    await shopName.blur();
    await expect(page.getByText('Enter a valid name.')).toBeVisible();

    const prefix = page.getByLabel('Bill Prefix');
    await prefix.fill('M');
    await prefix.blur();
    await expect(
      page.getByText('Bill prefix must be 2–6 uppercase letters.'),
    ).toBeVisible();
  });
});
