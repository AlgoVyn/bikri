import { readFile } from 'node:fs/promises';
import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  clickPageAction,
  clickRecordBack,
  expectNoHorizontalScroll,
  idbAll,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// T-045: suppliers, deliveries and paying a supplier (screens/13 ACs 1–5).

async function openSuppliers(page: Page) {
  await openReadyShop(page, '/bikri/suppliers');
}

async function newSupplier(page: Page, name = 'Hall Road Traders') {
  await page
    .getByRole('button', { name: /New Supplier/ })
    .first()
    .click();
  const d = page.getByRole('dialog', { name: 'New Supplier' });
  await d.getByLabel('Name').fill(name);
  await d.getByLabel('Phone').fill('03001234567');
  await d.getByRole('button', { name: 'Save' }).click();
  await expect(d).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: new RegExp(name) }),
  ).toBeVisible();
}

async function expectFieldAboveSaveBar(page: Page, field: Locator) {
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  const saveBar = page.locator('.fixed.inset-x-0.bottom-tabbar');
  await expect(field).toBeVisible();
  const [fieldBox, saveBarBox] = await Promise.all([
    field.boundingBox(),
    saveBar.boundingBox(),
  ]);
  expect(fieldBox).not.toBeNull();
  expect(saveBarBox).not.toBeNull();
  expect((fieldBox?.y ?? 0) + (fieldBox?.height ?? 0)).toBeLessThanOrEqual(
    (saveBarBox?.y ?? 0) + 1,
  );
}

async function exportStatement(
  page: Page,
  container: string,
  kind: 'CSV' | 'PDF',
) {
  const detail = page.getByTestId(container);
  if (kind === 'PDF') {
    if ((page.viewportSize()?.width ?? 0) < 768) {
      await detail.getByTestId('page-actions-more').click();
      await page
        .getByRole('toolbar', { name: 'More' })
        .getByRole('button', { name: 'Share', exact: true })
        .click();
    } else {
      await detail.getByTestId('supplier-share-statement').click();
    }
    await page
      .getByRole('dialog', { name: 'Share' })
      .getByRole('button', { name: 'Download', exact: true })
      .click();
    return;
  }
  const action = detail.getByRole('button', {
    name: 'Export CSV',
    exact: true,
  });
  await detail.getByTestId('page-actions-more').click();
  await action.filter({ visible: true }).click();
}

test.describe('Suppliers and Deliveries (T-045)', () => {
  test('every supplier column sorts in both directions', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop header');
    await openReadyShop(page, '/bikri/suppliers');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedSupplier({
        name: 'Alpha',
        opening: 100000,
      });
      await window.__bikriTest?.seedSupplier({
        name: 'Bravo',
        opening: 300000,
      });
    });
    const header = page.getByTestId('suppliers-list-header');
    await expect(header).toBeVisible();
    for (const column of ['Supplier', 'Balance', 'Last Delivery']) {
      await expect(
        header.getByRole('button', { name: new RegExp(`^${column}`) }),
      ).toBeVisible();
    }
    const first = page
      .locator('[data-testid="suppliers-list-header"] ~ li a')
      .first();
    await expect(first).toContainText('Alpha');
    const balance = header.getByRole('button', { name: /^Balance/ });
    await balance.click();
    await expect(balance).toHaveAttribute('data-sort-direction', 'desc');
    await expect(first).toContainText('Bravo');
    await balance.click();
    await expect(balance).toHaveAttribute('data-sort-direction', 'asc');
    await expect(first).toContainText('Alpha');

    const direction = page.getByTestId('suppliers-sort-direction');
    await expect(direction).toHaveAttribute('data-direction', 'asc');
    await direction.click();
    await expect(direction).toHaveAttribute('data-direction', 'desc');
    await expect(first).toContainText('Bravo');
    await expectNoHorizontalScroll(page);
  });

  test('AC 1, 2, 3, 5: delivery raises stock/avg cost, paid-now is a cash out, balance is deliveries minus payments', async ({
    page,
  }) => {
    await openSuppliers(page);
    const [productId] =
      (await page.evaluate(() =>
        window.__bikriTest?.seedProducts([
          { name: 'Phone X', price: 500000, cost: 110000, stock: 20 },
        ]),
      )) ?? [];
    await newSupplier(page);
    await page.getByRole('link', { name: /Hall Road Traders/ }).click();
    await expect(page.getByTestId('supplier-balance')).toContainText('Settled');

    await page.getByRole('link', { name: 'Record Delivery' }).click();
    await page.getByLabel('Supplier Invoice No').fill('SUP-552');
    await page.getByLabel('Add a Product').fill('Phone X');
    await page
      .getByRole('button', { name: /Phone X/ })
      .first()
      .click();
    await expect(page.getByTestId('delivery-line-count')).toHaveText('1 Item');
    await page.getByLabel('Qty').first().fill('5');
    await expect(
      page.getByTestId('delivery-line-qty').getByLabel('Qty'),
    ).toHaveValue('5');
    const qtyBox = await page
      .getByTestId('delivery-line-qty')
      .getByLabel('Qty')
      .boundingBox();
    expect(qtyBox?.width ?? 0).toBeGreaterThan(45);
    await page.getByLabel('Unit Cost').first().fill('1200');
    await page.getByLabel('Paid Now').fill('5500');
    await page.getByRole('button', { name: 'Cash' }).click();
    await page.getByRole('button', { name: 'Save Delivery' }).click();

    // AC 5: the saved-delivery toast opens the label dialog with received copies.
    await page.getByRole('button', { name: 'Print Labels' }).click();
    const labels = page.getByRole('dialog', { name: 'Print Labels' });
    await expect(labels).toBeVisible();
    await expect(labels.getByLabel('Copies Phone X')).toHaveValue('5');
    await labels.getByRole('button', { name: 'Cancel' }).click();

    await page
      .getByText(/Delivery #SUP-552, 1 Item/)
      .first()
      .click();
    const delivery = page.getByRole('dialog', { name: 'Delivery #SUP-552' });
    await expect(delivery).toBeVisible();
    await expect(delivery).toContainText('Phone X');
    await delivery.getByRole('button', { name: 'Share', exact: true }).click();
    const send = page.getByRole('dialog', { name: 'Share' });
    await expect(
      send.getByRole('button', { name: 'Delivery Slip PDF' }),
    ).toBeVisible();
    const [deliverySharePdf] = await Promise.all([
      page.waitForEvent('download'),
      send.getByRole('button', { name: 'Download', exact: true }).click(),
    ]);
    const deliveryShareBytes = await readFile(
      (await deliverySharePdf.path()) ?? '',
    );
    expect(deliveryShareBytes.subarray(0, 8).toString('latin1')).toBe(
      '%PDF-1.4',
    );
    await expect(send).toHaveCount(0);
    // Only Share is offered for a delivery; the CSV/PDF export menu is gone.
    await expect(
      delivery.getByRole('button', { name: 'Export', exact: true }),
    ).toHaveCount(0);
    await delivery.getByRole('button', { name: 'Close', exact: true }).click();

    // The product's stock history opens the same delivery through the deep link.
    await page.evaluate(
      (id) => window.__bikriTest?.navigate(`/products/${id}`),
      productId,
    );
    // The saved delivery already moved this till's stock; no sync round trip needed.
    await expect(page.getByTestId('detail-on-hand')).toContainText('25 Pc');
    const deliveryLink = page
      .getByTestId('history-ref')
      .filter({ hasText: /^Delivery SUP-552/u })
      .first();
    await expect(deliveryLink).toBeVisible();
    await deliveryLink.click();
    const deliveryPeek = page.getByRole('dialog');
    await expect(deliveryPeek).toContainText('Delivery Reference');
    await expect(deliveryPeek).toContainText('SUP-552');
    await deliveryPeek.getByRole('button', { name: 'Open Delivery' }).click();
    await expect(
      page.getByRole('dialog', { name: 'Delivery #SUP-552' }),
    ).toBeVisible();
    await page
      .getByRole('dialog', { name: 'Delivery #SUP-552' })
      .getByRole('button', { name: 'Close', exact: true })
      .click();

    await expect(page.getByTestId('supplier-balance')).toContainText(
      'You Owe Rs 500',
    );
    const [product] = await idbAll<{
      id: string;
      avg_cost: number;
      last_cost: number;
    }>(page, 'products');
    expect(product).toMatchObject({
      avg_cost: 112000,
      last_cost: 120000,
    });
    expect(product?.id).toBe(productId);
    const levels = await idbAll<{ product_id: string; on_hand_milli: number }>(
      page,
      'stock_levels',
    );
    expect(levels.find((l) => l.product_id === productId)?.on_hand_milli).toBe(
      25000,
    );
    const [purchase] = await idbAll<{
      total: number;
      paid_now: number;
      line_count: number;
    }>(page, 'purchases');
    expect(purchase).toMatchObject({
      total: 600000,
      paid_now: 550000,
      line_count: 1,
    });
    const payments = await idbAll<{
      purpose: string;
      amount: number;
      method: string;
    }>(page, 'payments');
    expect(
      payments.find((p) => p.purpose === 'purchase_paid_now'),
    ).toMatchObject({
      amount: 550000,
      method: 'cash',
    });

    await clickPageAction(page, 'Pay Supplier');
    const pay = page.getByRole('dialog', { name: 'Pay Supplier' });
    await expect(pay.getByLabel('Amount')).toHaveValue('500');
    await pay.getByLabel('Reference (Optional)').fill('TX-42');
    await pay.getByLabel('Note').fill('Bank slip 42');
    await pay.getByRole('button', { name: 'Save Payment' }).click();
    await expect(pay).toHaveCount(0);
    await expect(page.getByTestId('supplier-balance')).toContainText('Settled');
    const detail = page.getByTestId('suppliers-detail');
    await expect(detail).toContainText('Reference: TX-42');
    await expect(detail).toContainText('Note: Bank slip 42');
    await detail
      .getByRole('button', { name: 'Paid · Cash', exact: true })
      .click();
    const paymentDialog = page.getByRole('dialog', { name: 'Payment Details' });
    await expect(paymentDialog).toContainText(
      'Payment paid to Hall Road Traders',
    );
    await expect(paymentDialog).toContainText('TX-42');
    await expect(paymentDialog).toContainText('Bank slip 42');
    await paymentDialog
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    const payments2 = await idbAll<{ purpose: string; amount: number }>(
      page,
      'payments',
    );
    expect(
      payments2.filter((p) => p.purpose === 'supplier_payment'),
    ).toMatchObject([{ amount: 50000 }]);

    await page
      .getByRole('main')
      .getByRole('button', { name: 'More', exact: true })
      .click();
    await page.getByRole('link', { name: 'Return to Supplier' }).click();
    await expect(
      page.getByRole('heading', { name: 'Return to Supplier' }),
    ).toBeVisible();
    await page.getByLabel('Linked Delivery').selectOption({ index: 1 });
    const linkedQtyBox = await page
      .getByLabel('Return Qty Phone X')
      .boundingBox();
    expect(linkedQtyBox?.width ?? 0).toBeGreaterThan(120);
    await page.getByLabel('Return Qty Phone X').fill('2');
    await expect(page.getByText('Total Credit')).toBeVisible();
    await expect(page.getByText('Rs 2,400').first()).toBeVisible();
    await expect(
      page.getByText(/The supplier owes you Rs 2,400/),
    ).toBeVisible();
    await expect(page.getByLabel('Money Received Now')).toHaveValue('2,400');
    await page.getByRole('button', { name: 'Save Return' }).click();
    await expect(page.getByTestId('supplier-balance')).toContainText('Settled');
    const returns = await idbAll<{ total: number; refund_received: number }>(
      page,
      'supplier_returns',
    );
    expect(returns).toMatchObject([{ total: 240000, refund_received: 240000 }]);
    const returnLines = await idbAll<{
      qty_milli: number;
      unit_credit: number;
    }>(page, 'supplier_return_lines');
    expect(returnLines).toMatchObject([
      { qty_milli: 2000, unit_credit: 120000 },
    ]);
    const refunds = await idbAll<{ purpose: string; amount: number }>(
      page,
      'payments',
    );
    expect(
      refunds.filter((p) => p.purpose === 'supplier_refund'),
    ).toMatchObject([{ amount: 240000 }]);
    const levelsAfter = await idbAll<{
      product_id: string;
      on_hand_milli: number;
    }>(page, 'stock_levels');
    expect(
      levelsAfter.find((l) => l.product_id === productId)?.on_hand_milli,
    ).toBe(23000);

    if ((page.viewportSize()?.width ?? 0) >= 640) {
      const returnRow = page.getByRole('row', {
        name: /Returned .* items?/,
      });
      await returnRow.getByRole('button', { name: /^Share · / }).click();
      const returnSend = page.getByRole('dialog', { name: 'Share' });
      await expect(
        returnSend.getByRole('button', { name: 'Supplier Return PDF' }),
      ).toBeVisible();
      const [returnPdf] = await Promise.all([
        page.waitForEvent('download'),
        returnSend
          .getByRole('button', { name: 'Download', exact: true })
          .click(),
      ]);
      const returnBytes = await readFile((await returnPdf.path()) ?? '');
      expect(returnBytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    }

    const [statementPdf] = await Promise.all([
      page.waitForEvent('download'),
      exportStatement(page, 'suppliers-detail', 'PDF'),
    ]);
    const statementPdfBytes = await readFile((await statementPdf.path()) ?? '');
    expect(statementPdfBytes.subarray(0, 8).toString('latin1')).toBe(
      '%PDF-1.4',
    );
    const [statementCsv] = await Promise.all([
      page.waitForEvent('download'),
      exportStatement(page, 'suppliers-detail', 'CSV'),
    ]);
    const statementText = await readFile(
      (await statementCsv.path()) ?? '',
      'utf8',
    );
    expect(statementText).toContain(
      'date,description,reference,got,paid,balance',
    );
    expect(statementText).toContain('TX-42');
    expect(statementText).toContain('Phone X × 5');
    expect(statementText).toContain('Rs 1,200 each — Rs 6,000');

    const [purchaseRow] = await idbAll<{ business_date: string }>(
      page,
      'purchases',
    );
    const after = new Date(`${purchaseRow?.business_date}T00:00:00Z`);
    after.setUTCDate(after.getUTCDate() + 1);
    await page.getByLabel('From').fill(after.toISOString().slice(0, 10));
    await expect(page.getByText('No entries yet.')).toBeVisible();
    await page.getByRole('button', { name: 'All Time' }).click();
    await expect(page.getByText(/Delivery #SUP-552, 1 Item/)).toBeVisible();

    await clickRecordBack(page, 'Back to Suppliers');
    await expect(page.getByText('Total You Owe Suppliers')).toBeVisible();
    const [csv] = await Promise.all([
      page.waitForEvent('download'),
      clickPageAction(page, 'Export CSV'),
    ]);
    const text = await readFile((await csv.path()) ?? '', 'utf8');
    expect(text).toContain('name,phone,balance,last_delivery');
    expect(text).toContain('Hall Road Traders');
  });

  test('a delivery with freight allocates it to the lines', async ({
    page,
  }) => {
    await openSuppliers(page);
    await page.evaluate(() =>
      window.__bikriTest?.seedProducts([
        { name: 'A', price: 300000, cost: 100000, stock: 10 },
        { name: 'B', price: 300000, cost: 100000, stock: 10 },
      ]),
    );
    await newSupplier(page, 'Freight Co');
    await page.getByRole('link', { name: /Freight Co/ }).click();
    await page.getByRole('link', { name: 'Record Delivery' }).click();
    for (const name of ['A', 'B']) {
      await page.getByLabel('Add a Product').fill(name);
      // Scope to the delivery search; the staff-menu avatar also starts with a name.
      await page
        .locator('search')
        .getByRole('button', { name: new RegExp(`^${name}`) })
        .first()
        .click();
    }
    // Newest added item stays at the top of the list, directly below the search box.
    await expect(page.getByTestId('delivery-line').first()).toContainText('B');
    await expect(page.getByTestId('delivery-line').nth(1)).toContainText('A');
    await page.getByLabel('Qty').nth(0).fill('6');
    await page.getByLabel('Qty').nth(1).fill('3');
    await page.getByLabel('Unit Cost').nth(0).fill('1000');
    await page.getByLabel('Unit Cost').nth(1).fill('1000');
    await page
      .getByLabel("Other Charges (on the Supplier's Invoice)")
      .fill('300');
    await page.getByRole('button', { name: 'Save Delivery' }).click();
    await expect(page.getByTestId('supplier-balance')).toContainText(
      'You Owe Rs 9,300',
    );
    const [purchase] = await idbAll<{ supplier_invoice_no: string }>(
      page,
      'purchases',
    );
    expect(purchase?.supplier_invoice_no).toMatch(/^BKR-\d{8}-[A-Z0-9]{6}$/u);
    const lines = await idbAll<{
      charges_alloc: number;
      landed_unit_cost: number;
    }>(page, 'purchase_lines');
    expect(lines.map((l) => l.charges_alloc).sort((a, b) => a - b)).toEqual([
      10000, 20000,
    ]);
    expect(lines.every((l) => l.landed_unit_cost === 103333)).toBe(true);
  });

  test('the delivery note scrolls fully above the fixed save bar after adding items', async ({
    page,
  }) => {
    await openSuppliers(page);
    await page.evaluate(() =>
      window.__bikriTest?.seedProducts(
        ['One', 'Two', 'Three', 'Four', 'Five'].map((name) => ({
          name: `Note ${name}`,
          price: 100000,
          cost: 50000,
          stock: 5,
        })),
      ),
    );
    await newSupplier(page, 'Note Supplier');
    await page.getByRole('link', { name: /Note Supplier/ }).click();
    await page.getByRole('link', { name: 'Record Delivery' }).click();
    for (const name of ['One', 'Two', 'Three', 'Four', 'Five']) {
      await page.getByLabel('Add a Product').fill(`Note ${name}`);
      await page
        .locator('search')
        .getByRole('button', { name: new RegExp(`^Note ${name}`) })
        .first()
        .click();
    }
    await expectFieldAboveSaveBar(
      page,
      page.getByRole('textbox', { name: 'Note', exact: true }),
    );
  });

  test('the supplier return note stays fully above the fixed save bar after adding items', async ({
    page,
  }) => {
    await openSuppliers(page);
    await page.evaluate(() =>
      window.__bikriTest?.seedProducts(
        ['One', 'Two', 'Three', 'Four', 'Five'].map((name) => ({
          name: `Return ${name}`,
          price: 100000,
          cost: 50000,
          stock: 5,
        })),
      ),
    );
    await newSupplier(page, 'Return Note Supplier');
    await page.getByRole('link', { name: /Return Note Supplier/ }).click();
    await page
      .getByRole('main')
      .getByRole('button', { name: 'More', exact: true })
      .click();
    await page.getByRole('link', { name: 'Return to Supplier' }).click();
    for (const name of ['One', 'Two', 'Three', 'Four', 'Five']) {
      await page.getByLabel('Add a Product').fill(`Return ${name}`);
      await page
        .getByRole('button', { name: new RegExp(`^Return ${name}(?: ·|$)`) })
        .click();
    }
    await expectFieldAboveSaveBar(
      page,
      page.getByRole('textbox', { name: 'Note', exact: true }),
    );
  });

  test('Urdu: supplier list and new supplier dialog', async ({ page }) => {
    await openSuppliers(page);
    await setLanguage(page, 'ur');
    await expect(page.getByRole('heading', { name: 'سپلائر' })).toBeVisible();
    await page
      .getByRole('button', { name: /نیا سپلائر/ })
      .first()
      .click();
    await expect(
      page.getByRole('dialog', { name: 'نیا سپلائر' }),
    ).toBeVisible();
  });
});
