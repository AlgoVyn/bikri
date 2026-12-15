import { expect, test } from '@playwright/test';
import {
  clickPageAction,
  expectNoHorizontalScroll,
  expectNoSeriousAxe,
  idbAll,
  idbPut,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// Reference peek: a product line in a bill opens a read-only summary without losing
// the bill; closing returns to it and Open full keeps a back path to the origin.
test('a bill line opens a product peek and returns to the bill', async ({
  page,
}, testInfo) => {
  const phone = testInfo.project.name === 'phone';
  await openReadyShop(page, '/bikri/sales');
  await page.evaluate(async () => {
    await window.__bikriTest?.seedTodaySales();
  });

  const openPeek = async () => {
    if (!(await page.getByTestId('bill-status').isVisible())) {
      await page.getByRole('link', { name: /A-A-/u }).first().click();
    }
    await expect(page.getByTestId('bill-status')).toBeVisible();
    await page
      .getByRole('link', { name: /Open product:/u })
      .first()
      .click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Product reference');
    await expect(dialog).toContainText('From Bill');
    return dialog;
  };

  let dialog = await openPeek();
  if (phone) {
    await dialog.getByRole('button', { name: /Back to Bill A-A-/u }).click();
  } else {
    await dialog.getByRole('button', { name: 'Close' }).click();
  }
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('bill-status')).toBeVisible();
  await expect(
    page.getByRole('link', { name: /Open product:/u }).first(),
  ).toBeFocused();

  dialog = await openPeek();
  await dialog.getByRole('button', { name: 'Open full product' }).click();
  await expect(page).toHaveURL(/\/bikri\/products\/[^/?]+$/u);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // A child edit screen must not lose the bill return context.
  await clickPageAction(page, 'Edit');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  if (phone) {
    await expect(page.getByTestId('topbar-back')).toContainText(/Bill A-A-/u);
  } else {
    await expect(
      page.getByRole('link', { name: /Back to Bill A-A-/u }).first(),
    ).toBeVisible();
  }

  if (phone) {
    const topbarBack = page.getByTestId('topbar-back');
    await expect(topbarBack).toContainText(/Bill A-A-/u);
    await topbarBack.click();
  } else {
    await page
      .getByRole('link', { name: /Back to Bill A-A-/u })
      .first()
      .click();
  }
  await expect(page.getByTestId('bill-status')).toBeVisible();

  dialog = await openPeek();
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('bill-status')).toBeVisible();
});

test('a bill customer opens a customer peek, then the ledger', async ({
  page,
}, testInfo) => {
  const phone = testInfo.project.name === 'phone';
  await openReadyShop(page, '/bikri/sales');
  await page.evaluate(async () => {
    await window.__bikriTest?.seedTodaySales();
  });
  await page.getByRole('link', { name: /A-A-2/u }).first().click();

  const customerLink = page
    .getByTestId('sales-detail')
    .getByRole('link', { name: 'Bilal', exact: true });
  await customerLink.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Customer reference');
  await expect(dialog).toContainText('12-A Gulberg III, Lahore');
  await dialog.getByRole('button', { name: 'Open ledger' }).click();

  await expect(page).toHaveURL(/\/bikri\/udhaar\//u);
  if (phone) {
    await expect(page.getByTestId('topbar-back')).toContainText(/Bill A-A-/u);
    await page.getByTestId('topbar-back').click();
  } else {
    await page
      .getByRole('link', { name: /Back to Bill A-A-/u })
      .first()
      .click();
  }
  await expect(page.getByTestId('bill-status')).toBeVisible();
});

test('double-clicking a record link opens only one peek entry', async ({
  page,
}, testInfo) => {
  const phone = testInfo.project.name === 'phone';
  await openReadyShop(page, '/bikri/sales');
  await page.evaluate(async () => {
    await window.__bikriTest?.seedTodaySales();
  });
  await page.getByRole('link', { name: /A-A-/u }).first().click();
  await page
    .getByRole('link', { name: /Open product:/u })
    .first()
    .evaluate((element) => {
      if (element instanceof HTMLElement) {
        element.click();
        element.click();
      }
    });

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  if (phone) {
    await dialog.getByRole('button', { name: /Back to Bill A-A-/u }).click();
  } else {
    await dialog.getByRole('button', { name: 'Close' }).click();
  }
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('bill-status')).toBeVisible();
});

test('product peek shows more than 3 stock history entries, sold price, and Show older in EN and UR', async ({
  page,
}) => {
  await openReadyShop(page, '/bikri/sales');
  await page.evaluate(async () => {
    await window.__bikriTest?.seedTodaySales();
  });

  const sales = await idbAll<{
    id: string;
    invoice_no: string;
    business_date: string;
    branch_id: string;
    device_id: string;
    staff_id: string;
    created_at: number;
  }>(page, 'sales');
  const saleLines = await idbAll<{
    sale_id: string;
    product_id: string;
    qty_milli: number;
    unit_price: number;
  }>(page, 'sale_lines');
  const firstBill = sales[0];
  if (!firstBill) throw new Error('expected seeded bill');
  const billLine = saleLines.find((l) => l.sale_id === firstBill.id);
  if (!billLine) throw new Error('expected seeded bill line');
  const productId = billLine.product_id;

  // Seed one sale movement linked to the bill plus 11 older adjustment rows
  // (12 total) so the peek exceeds both the old 3-row cap and the 10-row page.
  await idbPut(page, 'stock_levels', {
    product_id: productId,
    on_hand_milli: 20_000,
  });
  await idbPut(page, 'stock_movements', {
    id: 'mv-peek-sale-1',
    product_id: productId,
    qty_delta_milli: -Number(billLine.qty_milli),
    reason_code: 'sale',
    ref_type: 'sale',
    ref_id: firstBill.id,
    unit_cost: null,
    note: '',
    branch_id: firstBill.branch_id,
    device_id: firstBill.device_id,
    staff_id: firstBill.staff_id,
    business_date: firstBill.business_date,
    created_at: Number(firstBill.created_at),
  });

  const extraCount = 11;
  for (let i = 0; i < extraCount; i++) {
    await idbPut(page, 'stock_movements', {
      id: `mv-peek-extra-${i}`,
      product_id: productId,
      qty_delta_milli: -1000,
      reason_code: 'entry_fix',
      ref_type: 'adjustment',
      ref_id: null,
      unit_cost: null,
      note: '',
      branch_id: firstBill.branch_id,
      device_id: firstBill.device_id,
      staff_id: firstBill.staff_id,
      business_date: firstBill.business_date,
      created_at: Number(firstBill.created_at) - (i + 1) * 1000,
    });
  }

  await page.getByRole('link', { name: firstBill.invoice_no }).first().click();
  await expect(page.getByTestId('bill-status')).toBeVisible();
  await page
    .getByTestId('sales-detail')
    .getByRole('link', { name: /Open product:/u })
    .first()
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`Bill ${firstBill.invoice_no}`);
  await expect(dialog).toContainText(/Sold at Rs /u);
  await expect(dialog.getByText('Fix entry', { exact: true })).toHaveCount(9);

  const showOlder = dialog.getByRole('button', { name: 'Show older' });
  await expect(showOlder).toBeVisible();
  await expectNoSeriousAxe(page);
  await expectNoHorizontalScroll(page);

  await showOlder.click();
  await expect(dialog.getByText('Fix entry', { exact: true })).toHaveCount(
    extraCount,
  );
  await expect(showOlder).toHaveCount(0);

  // Verify the expanded peek and sold price in Urdu RTL.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await setLanguage(page, 'ur');
  await page
    .getByTestId('sales-detail')
    .getByRole('link', { name: /مصنوع کھولیں:|Open product:/u })
    .first()
    .click();
  const urDialog = page.getByRole('dialog');
  await expect(urDialog).toBeVisible();
  await expect(urDialog).toContainText('فروخت قیمت');
  await expect(
    urDialog.getByRole('button', { name: 'پرانی دکھائیں' }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
});
