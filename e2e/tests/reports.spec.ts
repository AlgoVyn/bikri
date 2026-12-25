import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import {
  expectNoHorizontalScroll,
  idbUpdate,
  openDateRange,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// T-048: Reports (screens/16 ACs 1–6).

async function seedReports(page: import('@playwright/test').Page) {
  await openReadyShop(page, '/bikri/');
  await page.evaluate(() => window.__bikriTest?.seedTodaySales());
  await page.evaluate(() => window.__bikriTest?.navigate('/reports'));
  await expect(page.getByTestId('reports-page')).toBeVisible();
}

async function selectSection(
  page: import('@playwright/test').Page,
  name: string,
) {
  if ((page.viewportSize()?.width ?? 1280) < 768) {
    await page
      .getByTestId('report-section-select')
      .selectOption({ label: name });
  } else {
    await page.getByRole('tab', { name }).click();
  }
}

test.describe('Reports (T-048)', () => {
  test('AC 1, 6: summary cards, tabs and the documented two-decimal CSV', async ({
    page,
  }) => {
    await seedReports(page);
    const sales = page.getByTestId('report-sold');
    await expect(sales).toContainText('Net Sales');
    await expect(sales).toContainText('Rs 1,000');
    await expect(sales).not.toContainText('Gross Sales');
    await expect(page.getByTestId('report-gross-sales')).toContainText(
      'Gross Sales',
    );
    await expect(page.getByTestId('report-gross-sales')).toContainText(
      'Rs 1,500',
    );
    await expect(page.getByTestId('report-refunds')).toContainText(
      'Refunds (1)',
    );
    await expect(page.getByTestId('report-refunds')).toContainText('Rs 500');
    await expect(page.getByTestId('report-bills')).toContainText('2');
    await expect(page.getByTestId('report-profit')).toContainText('Rs 400');
    await expect(page.getByTestId('report-expenses-total')).toHaveCount(0);
    await expect(page.getByTestId('report-chart')).toContainText(
      'One active hour so far',
    );
    await expectNoHorizontalScroll(page);

    await openDateRange(page);
    await page.getByRole('button', { name: 'Export' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'CSV' }).click(),
    ]);
    const text = await readFile((await download.path()) ?? '', 'utf8');
    expect(text).toContain(
      'date,bills,sold,gross_profit,expenses,net_profit,udhaar_given,udhaar_received,tax_collected,cash,card,bank_wallet,udhaar',
    );
    expect(text).toContain('1000.00');
    expect(text).toContain('TOTAL');
    expect(text).not.toMatch(/,100000(,|\r)/);

    await page.getByRole('button', { name: 'Export' }).click();
    const [pdf] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'PDF' }).click(),
    ]);
    const pdfBytes = await readFile((await pdf.path()) ?? '');
    expect(pdfBytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfBytes.toString('latin1')).toContain('/Width 1240 /Height 1044');

    // Verify the rendered image inside the PDF actually paints the 4th payment column
    // (Credit) and the bottom credit given/received line without left-margin overflow.
    const pdfCheck = await page.evaluate(
      async (bytes) => {
        const raw = new Uint8Array(bytes);
        const latin = new TextDecoder('latin1').decode(raw);
        const streamStart = latin.indexOf(
          'stream\n',
          latin.indexOf('/Subtype /Image'),
        );
        const streamEnd = latin.indexOf('\nendstream', streamStart);
        const jpeg = raw.subarray(streamStart + 7, streamEnd);
        const bitmap = await createImageBitmap(
          new Blob([jpeg], { type: 'image/jpeg' }),
        );
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('missing 2d context');
        ctx.drawImage(bitmap, 0, 0);
        const hasDark = (x0: number, y0: number, x1: number, y1: number) => {
          const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
          for (let i = 0; i < data.length; i += 4) {
            if (
              (data[i] ?? 255) < 200 ||
              (data[i + 1] ?? 255) < 200 ||
              (data[i + 2] ?? 255) < 200
            )
              return true;
          }
          return false;
        };
        return {
          width: bitmap.width,
          height: bitmap.height,
          cashAmountInk: hasDark(60, 945, 250, 972),
          lastMethodAmountInk: hasDark(900, 945, 1100, 972),
          creditRowInk: hasDark(60, 978, 700, 1008),
          leftMarginClean: !hasDark(0, 60, 52, bitmap.height),
        };
      },
      [...pdfBytes],
    );
    expect(pdfCheck).toEqual({
      width: 1240,
      height: 1044,
      cashAmountInk: true,
      lastMethodAmountInk: true,
      creditRowInk: true,
      leftMarginClean: true,
    });

    await selectSection(page, 'Products');
    await expect(page.getByTestId('report-best-qty')).toContainText('Charger');
    const headers = page
      .getByTestId('report-best-qty')
      .getByRole('columnheader');
    const cells = page.getByTestId('report-best-qty').getByRole('cell');
    await expect(headers.nth(1)).toHaveCSS('text-align', 'start');
    await expect(cells.nth(1)).toHaveCSS('text-align', 'start');
    await expect(headers.nth(2)).toHaveCSS('text-align', 'start');
    await expect(cells.nth(2)).toHaveCSS('text-align', 'start');
    await expectNoHorizontalScroll(page);
    await selectSection(page, 'Credit');
    await expect(page.getByTestId('report-udhaar-total')).toContainText(
      'Rs 200',
    );
    await expect(page.getByTestId('report-top-debtors')).toContainText('Bilal');
    await selectSection(page, 'Staff');
    const staff = page.getByTestId('report-staff');
    await expect(staff).toContainText('Adnan');
    await expect(staff).toContainText('Gross Sales');
    await expect(staff).toContainText('Net Sales');
    if ((page.viewportSize()?.width ?? 0) < 768) {
      await expect(staff.getByRole('cell').last()).toBeInViewport();
      expect(
        await staff
          .locator('table')
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
    }
    await selectSection(page, 'Expenses');
    await expect(page.getByTestId('report-expenses')).toContainText(
      'Electricity',
    );
    await expect(page.getByTestId('report-expenses')).toContainText('Rs 50');
    await expect(page.getByTestId('report-expense-entries')).toBeVisible();
    await selectSection(page, 'Day Closes');
    await expect(page.getByText('No day closes in this range.')).toBeVisible();
  });

  test('custom ranges before the shop history clamp and warn above two years', async ({
    page,
  }) => {
    await seedReports(page);
    await openDateRange(page);
    await page.getByRole('button', { name: 'Custom' }).click();
    await page.getByLabel('From', { exact: true }).fill('2024-01-01');
    await page.getByLabel('To', { exact: true }).fill('2025-12-31');
    await expect(page.getByTestId('reports-page')).toBeVisible();
    // The shop's first business day is 2025-12-31, so the 2024 start clamps to it.
    await expect(page.getByTestId('report-range')).toContainText('2025');
    await expect(page.getByText(/over two years/)).toBeVisible();
    await expect(page.getByTestId('report-sold')).toBeVisible();
    await expect(page.getByText('Choose a valid date range.')).toHaveCount(0);
  });

  test('AC 5: stock value, low stock and slow movers', async ({ page }) => {
    await openReadyShop(page, '/bikri/');
    const ids = await page.evaluate(
      () =>
        window.__bikriTest?.seedProducts([
          { name: 'Cable', price: 50000, cost: 30000, stock: 5 },
        ]) ?? [],
    );
    const cableId = ids[0];
    if (!cableId) throw new Error('missing product');
    await idbUpdate(page, 'products', cableId, { min_stock_milli: 6000 });
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    await page.evaluate(() => window.__bikriTest?.navigate('/reports'));
    await selectSection(page, 'Stock');
    await expect(page.getByTestId('report-stock-attention')).toContainText(
      'Cable',
    );
    await expect(page.getByText('Rs 1,500').first()).toBeVisible();
    await selectSection(page, 'Products');
    await expect(page.getByTestId('report-slow-movers')).toContainText('Cable');
  });

  test('AC 4: a cashier sees only Today and no profit cards', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    await page.evaluate(() => window.__bikriTest?.unlockAs('cashier'));
    await page.evaluate(() => window.__bikriTest?.navigate('/reports'));
    await expect(page.getByTestId('report-sold')).toContainText('Rs 1,000');
    await expect(page.getByTestId('report-profit')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Yesterday' })).toHaveCount(
      0,
    );
    await expect(page.getByRole('button', { name: 'Export' })).toHaveCount(0);
    await selectSection(page, 'Products');
    await expect(page.getByText('Gross profit')).toHaveCount(0);
  });

  test('Urdu reports', async ({ page }) => {
    await seedReports(page);
    await setLanguage(page, 'ur');
    await expect(page.getByRole('heading', { name: 'رپورٹس' })).toBeVisible();
    await expect(page.getByTestId('report-sold')).toContainText('فروخت');
    await openDateRange(page);
    await page.getByRole('button', { name: 'برآمد' }).click();
    const [urPdf] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'PDF' }).click(),
    ]);
    const urBytes = await readFile((await urPdf.path()) ?? '');
    const urCheck = await page.evaluate(
      async (bytes) => {
        const raw = new Uint8Array(bytes);
        const latin = new TextDecoder('latin1').decode(raw);
        const streamStart = latin.indexOf(
          'stream\n',
          latin.indexOf('/Subtype /Image'),
        );
        const streamEnd = latin.indexOf('\nendstream', streamStart);
        const jpeg = raw.subarray(streamStart + 7, streamEnd);
        const bitmap = await createImageBitmap(
          new Blob([jpeg], { type: 'image/jpeg' }),
        );
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('missing 2d context');
        ctx.drawImage(bitmap, 0, 0);
        const hasDark = (x0: number, y0: number, x1: number, y1: number) => {
          const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
          for (let i = 0; i < data.length; i += 4) {
            if (
              (data[i] ?? 255) < 200 ||
              (data[i + 1] ?? 255) < 200 ||
              (data[i + 2] ?? 255) < 200
            )
              return true;
          }
          return false;
        };
        return {
          width: bitmap.width,
          height: bitmap.height,
          leftMarginClean: !hasDark(0, 60, 52, bitmap.height),
          rightMarginClean: !hasDark(1188, 60, 1240, bitmap.height),
          firstCardRightInk: hasDark(920, 250, 1170, 305),
          cashAmountRightInk: hasDark(950, 945, 1180, 972),
          creditRowRightInk: hasDark(600, 978, 1180, 1008),
        };
      },
      [...urBytes],
    );
    expect(urCheck).toEqual({
      width: 1240,
      height: 1044,
      leftMarginClean: true,
      rightMarginClean: true,
      firstCardRightInk: true,
      cashAmountRightInk: true,
      creditRowRightInk: true,
    });
    await selectSection(page, 'مصنوعات');
    await openDateRange(page);
    await expect(
      page.getByRole('button', { name: 'آج', exact: true }),
    ).toBeVisible();
  });

  test('phone: the header stacks and KPI cards stay two-up', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'phone', 'phone layout');
    await seedReports(page);
    const title = await page.getByTestId('screen-title-bar').boundingBox();
    expect(title?.width ?? 0).toBeGreaterThan(100);
    const sold = await page.getByTestId('report-sold').boundingBox();
    expect(sold?.width ?? 0).toBeGreaterThan(150);
    expect(sold?.width ?? 0).toBeLessThan(220);
    const toggle = page.getByTestId('date-range-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('button', { name: 'Export' })).toBeVisible();
    await expect(page.getByLabel('Device')).toBeHidden();
    expect(sold?.y ?? 999).toBeLessThan(310);
    await openDateRange(page);
    await expect(page.getByLabel('Device')).toBeVisible();
    await toggle.click();
    await expect(page.getByLabel('Device')).toBeHidden();
    await expectNoHorizontalScroll(page);

    // A desktop selection is still visible and selectable in the mobile picker.
    await page.setViewportSize({ width: 1280, height: 800 });
    await selectSection(page, 'Day Closes');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('report-section-select')).toHaveValue(
      'day_closes',
    );
    await expect(page.getByTestId('report-section-select')).toBeInViewport();
  });
});
