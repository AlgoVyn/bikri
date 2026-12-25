import { expect, test } from '@playwright/test';
import {
  clickPageAction,
  idbAll,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// D-330: one printer per till, Option B A4 documents and the one Share sheet.

test.describe('A4 printing (D-330)', () => {
  test('Settings → Printer switches the till to A4 and previews the test invoice', async ({
    page,
  }, testInfo) => {
    await openReadyShop(page, '/bikri/settings/printer');
    await page.getByRole('button', { name: 'A4 Office Printer' }).click();
    await expect(page.getByTestId('printer-summary')).toContainText(
      'A4 invoice · System print dialog',
    );
    await expect(
      page.getByRole('heading', { name: 'A4 Document Options' }),
    ).toBeVisible();
    if (testInfo.project.name === 'desktop') {
      await expect(
        page.getByRole('button', { name: 'Set Up Print Agent' }),
      ).toBeVisible();
    } else {
      // Agent setup is desktop-only; a phone A4 till uses the system dialog.
      await expect(
        page.getByText(/Print-agent setup for A4 is available on a desktop/),
      ).toBeVisible();
    }
    await page.getByRole('button', { name: 'Test A4 Invoice' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'A4 Invoice' });
    const image = dialog.getByRole('img', { name: 'A4 Invoice' });
    await expect(image).toBeVisible();
    const imageBox = await image.boundingBox();
    expect(imageBox?.width ?? 0).toBeLessThanOrEqual(
      (page.viewportSize()?.width ?? 1280) - 32,
    );
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    const kv = await idbAll<{ key: string; value: unknown }>(page, 'kv');
    expect(kv.find((row) => row.key === 'printer')?.value).toMatchObject({
      kind: 'a4',
      transport: 'system',
    });
  });

  test('switching to A4 and back restores the thermal agent queue and mode', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/printer');
    await page.evaluate(() =>
      window.__bikriTest?.setKv('printer', {
        kind: 'thermal',
        transport: 'agent',
        paper_mm: 80,
        agent: {
          url: 'http://127.0.0.1:17890',
          token: 'test-token',
          agentId: 'agent-1',
          printerName: 'Bixolon',
          mode: 'raw',
        },
      }),
    );
    await expect(page.getByTestId('printer-summary')).toContainText('Bixolon');
    await page.getByRole('button', { name: 'A4 Office Printer' }).click();
    await expect(page.getByTestId('printer-summary')).toContainText(
      'A4 invoice',
    );
    await page.getByRole('button', { name: 'Thermal Receipt Printer' }).click();
    const kv = await idbAll<{ key: string; value: unknown }>(page, 'kv');
    expect(kv.find((row) => row.key === 'printer')?.value).toMatchObject({
      kind: 'thermal',
      transport: 'agent',
      agent: { printerName: 'Bixolon', mode: 'raw' },
      thermal_agent: { printerName: 'Bixolon', mode: 'raw' },
    });
  });

  test('Urdu A4 Invoice preview renders the RTL document', async ({ page }) => {
    await openReadyShop(page, '/bikri/settings/printer');
    await page.getByRole('button', { name: 'A4 Office Printer' }).click();
    await setLanguage(page, 'ur');
    await page
      .getByRole('button', { name: 'A4 انوائس ٹیسٹ کریں' })
      .first()
      .click();
    const dialog = page.getByRole('dialog', { name: 'A4 انوائس' });
    await expect(dialog.getByRole('img', { name: 'A4 انوائس' })).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('bill detail opens the A4 preview and the receipt/A4 Share sheet', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop bill actions');
    await openReadyShop(page, '/bikri/setup');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedDemo();
      await window.__bikriTest?.setKv('printer', {
        kind: 'a4',
        transport: 'system',
        auto_print: false,
        print_logo: true,
        a4: { amount_words: true },
      });
    });
    const sales = await idbAll<{ id: string }>(page, 'sales');
    const saleId = sales.at(-1)?.id;
    expect(saleId).toBeTruthy();
    await page.goto(`/bikri/sales/${saleId}`);
    await expect(
      page.getByRole('button', { name: 'Print', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Print', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'A4 Invoice' });
    const image = dialog.getByRole('img', { name: 'A4 Invoice' });
    await expect(image).toBeVisible();
    const imageBox = await image.boundingBox();
    expect(imageBox?.width ?? 0).toBeLessThanOrEqual(
      (page.viewportSize()?.width ?? 1280) - 32,
    );
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();

    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const send = page.getByRole('dialog', { name: 'Share' });
    await expect(
      send.getByRole('button', { name: 'Receipt Image' }),
    ).toBeVisible();
    await send.getByRole('button', { name: 'A4 Invoice PDF' }).click();
    await expect(
      send.getByRole('button', { name: 'Download', exact: true }),
    ).toBeVisible();
  });

  test('an A4 refund preview opens from the refund dialog', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop refund actions');
    await openReadyShop(page, '/bikri/sell');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedProducts([
        { name: 'Earbuds', price: 350000, cost: 200000, stock: 5 },
      ]);
      await window.__bikriTest?.setKv('printer', {
        kind: 'a4',
        transport: 'system',
        auto_print: true,
        print_logo: true,
        a4: { amount_words: true },
      });
    });
    await page.getByTestId('sell-tile').filter({ hasText: 'Earbuds' }).click();
    await page.keyboard.press('F8');
    await page.getByTestId('pay-done').click();
    const done = page.getByRole('dialog', { name: 'Sale Complete' });
    await done.getByRole('button', { name: 'Open Bill' }).click();
    const detail = page.getByTestId('sales-detail');
    await detail.getByTestId('page-actions-more').click();
    await page.getByRole('button', { name: /^Refund\b/ }).click();
    const refund = page.getByRole('dialog', { name: /Refund/ });
    await refund.getByRole('button', { name: 'Faulty' }).click();
    await refund.getByRole('button', { name: 'Refund Rs 3,500' }).click();
    await expect(refund.getByTestId('refund-saved')).toBeVisible();
    await refund.getByRole('button', { name: 'Print Refund Receipt' }).click();
    const preview = page.getByRole('dialog', { name: 'A4 Refund Receipt' });
    await expect(
      preview.getByRole('img', { name: 'A4 Refund Receipt' }),
    ).toBeVisible();
  });

  test('Urdu A4 supplier statement preview renders the RTL ledger', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop supplier actions');
    await openReadyShop(page, '/bikri/suppliers');
    const supplierId = await page.evaluate(async () => {
      const id = await window.__bikriTest?.seedSupplier({
        name: 'Hall Road Traders',
        phone: '+923001234567',
      });
      await window.__bikriTest?.setKv('printer', {
        kind: 'a4',
        transport: 'system',
        print_logo: true,
        a4: { amount_words: true },
      });
      return id ?? null;
    });
    expect(supplierId).toBeTruthy();
    await page.goto(`/bikri/suppliers/${supplierId}`);
    await expect(page.getByTestId('supplier-balance')).toBeVisible();
    await setLanguage(page, 'ur');
    await page.getByRole('button', { name: 'پرنٹ', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'A4 اسٹیٹمنٹ' });
    await expect(
      dialog.getByRole('img', { name: 'A4 اسٹیٹمنٹ' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('supplier return and statement use the A4 documents', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop supplier actions');
    await openReadyShop(page, '/bikri/suppliers');
    const supplierId = await page.evaluate(async () => {
      await window.__bikriTest?.seedProducts([
        { name: 'Earbuds', price: 350000, cost: 200000, stock: 5 },
      ]);
      const id = await window.__bikriTest?.seedSupplier({
        name: 'Hall Road Traders',
        phone: '+923001234567',
      });
      await window.__bikriTest?.setKv('printer', {
        kind: 'a4',
        transport: 'system',
        print_logo: true,
        a4: { amount_words: true },
      });
      return id ?? null;
    });
    expect(supplierId).toBeTruthy();
    await page.goto(`/bikri/suppliers/${supplierId}/return/new`);
    await page.getByLabel('Add A Product').fill('Earbuds');
    await page
      .getByRole('button', { name: /Earbuds/ })
      .last()
      .click();
    const addedQtyBox = await page
      .getByLabel('Return Qty Earbuds')
      .boundingBox();
    expect(addedQtyBox?.width ?? 0).toBeGreaterThan(120);
    await page.getByLabel('Return Qty Earbuds').fill('1');
    await page.getByRole('button', { name: 'Save Return' }).click();
    const preview = page.getByRole('dialog', {
      name: 'A4 Supplier Return',
    });
    await expect(
      preview.getByRole('img', { name: 'A4 Supplier Return' }),
    ).toBeVisible();
    await preview.getByRole('button', { name: 'Share', exact: true }).click();
    const send = page.getByRole('dialog', { name: 'Share' });
    await expect(
      send.getByRole('button', { name: 'Supplier Return PDF' }),
    ).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      send.getByRole('button', { name: 'Download', exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^supplier-return-.*\.pdf$/);
    await expect(send).toHaveCount(0);
    await preview.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page.getByTestId('supplier-balance')).toBeVisible();

    await page.getByRole('button', { name: 'Print', exact: true }).click();
    const statement = page.getByRole('dialog', { name: 'A4 Statement' });
    await expect(
      statement.getByRole('img', { name: 'A4 Statement' }),
    ).toBeVisible();
  });

  test('switching A4 back to thermal does not fabricate a ready printer', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/settings/printer');
    await page.getByRole('button', { name: 'A4 Office Printer' }).click();
    await page.getByRole('button', { name: 'Thermal Receipt Printer' }).click();
    const kv = await idbAll<{ key: string; value: unknown }>(page, 'kv');
    expect(kv.find((row) => row.key === 'printer')?.value).toMatchObject({
      kind: 'thermal',
    });
    expect(
      (kv.find((row) => row.key === 'printer')?.value as { transport?: string })
        ?.transport,
    ).toBeUndefined();
    await expect(page.getByTestId('printer-summary')).toContainText(
      'No printer set up on this device.',
    );
  });

  test('A4 Cancellation Notice opens for a voided bill', async ({ page }) => {
    await openReadyShop(page, '/bikri/sell');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedProducts([
        { name: 'Earbuds', price: 350000, cost: 200000, stock: 5 },
      ]);
      await window.__bikriTest?.setKv('printer', {
        kind: 'a4',
        transport: 'system',
        auto_print: false,
        a4: { amount_words: true },
      });
    });
    await page.getByTestId('sell-tile').filter({ hasText: 'Earbuds' }).click();
    await page.keyboard.press('F8');
    await page
      .getByRole('dialog', { name: 'Take Payment' })
      .getByTestId('pay-done')
      .click();
    const done = page.getByRole('dialog', { name: 'Sale Complete' });
    await done.getByRole('button', { name: 'Open Bill' }).click();
    await page
      .getByTestId('sales-detail')
      .getByTestId('page-actions-more')
      .click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Cancel This Bill?' });
    await confirm.getByRole('button', { name: 'Customer Cancelled' }).click();
    await confirm.getByRole('button', { name: 'Yes, Cancel Bill' }).click();
    await page
      .getByRole('button', { name: 'Print Cancellation Notice' })
      .click();
    const preview = page.getByRole('dialog', {
      name: 'A4 Cancellation Notice',
    });
    await expect(
      preview.getByRole('img', { name: 'A4 Cancellation Notice' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('A4 Z-Report preview opens after a day close', async ({ page }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    await page.evaluate(() =>
      window.__bikriTest?.setKv('printer', {
        kind: 'a4',
        transport: 'system',
        print_day_close: false,
        a4: { amount_words: true },
      }),
    );
    await page.goto('/bikri/day-close');
    await page.getByRole('button', { name: 'Total', exact: true }).click();
    await page.getByLabel('Total Counted').fill('750');
    await page.getByRole('button', { name: 'Close Day' }).click();
    await expect(page.getByTestId('day-closed')).toBeVisible();
    await page.getByRole('button', { name: 'Print Z-Report' }).click();
    const preview = page.getByRole('dialog', { name: 'A4 Z-Report' });
    await expect(
      preview.getByRole('img', { name: 'A4 Z-Report' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('A4 bill share works offline', async ({ page }) => {
    await openReadyShop(page, '/bikri/setup');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedDemo();
      await window.__bikriTest?.setKv('printer', {
        kind: 'a4',
        transport: 'system',
        auto_print: false,
        a4: { amount_words: true },
      });
    });
    const sales = await idbAll<{ id: string }>(page, 'sales');
    const saleId = sales.at(-1)?.id;
    expect(saleId).toBeTruthy();
    await page.goto(`/bikri/sales/${saleId}`);
    await page.context().setOffline(true);
    try {
      await clickPageAction(page, /^Share$/);
      const send = page.getByRole('dialog', { name: 'Share' });
      await send.getByRole('button', { name: 'A4 Invoice PDF' }).click();
      const downloadPromise = page.waitForEvent('download');
      await send.getByRole('button', { name: 'Download', exact: true }).click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toMatch(/-A4\.pdf$/);
      await expect(send).toBeHidden();
    } finally {
      await page.context().setOffline(false);
    }
  });
});
