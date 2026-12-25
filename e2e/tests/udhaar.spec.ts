import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import {
  clickPageAction,
  clickRecordBack,
  expectNoHorizontalScroll,
  idbAll,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// T-043/T-044: customers, statement, payments, reminders, promises and chase (screens/12).

async function exportStatement(
  page: Page,
  container: string,
  kind: 'CSV' | 'PDF',
) {
  if (kind === 'PDF') {
    await sendStatementPdf(page);
    return;
  }
  const detail = page.getByTestId(container);
  await detail.getByTestId('page-actions-more').click();
  await detail.getByRole('button', { name: 'Export CSV', exact: true }).click();
}

async function sendStatementPdf(page: Page): Promise<void> {
  await clickPageAction(page, 'Share');
  const d = page.getByRole('dialog', { name: 'Share' });
  await d.getByRole('button', { name: 'Statement PDF' }).click();
  await d.getByRole('button', { name: 'Download', exact: true }).click();
}

async function sendReminder(page: Page): Promise<void> {
  await clickPageAction(page, 'Share');
  const d = page.getByRole('dialog', { name: 'Share' });
  await d
    .getByRole('button', { name: 'Payment Reminder', exact: true })
    .click();
  await d.getByRole('button', { name: 'WhatsApp' }).click();
}

async function seedAli(page: Page, phone = '03001234567') {
  return (await page.evaluate(
    (p) =>
      window.__bikriTest?.seedCustomer({
        name: 'Ali',
        phone: p,
        limit: 1000000,
        balance: 300000,
      }),
    phone,
  )) as string;
}

const dialog = (page: Page, name: string | RegExp) =>
  page.getByRole('dialog', { name });

async function openAli(page: Page, id: string) {
  await page.goto(`/bikri/udhaar/${id}`);
  await expect(page.getByTestId('statement-balance')).toBeVisible();
}

async function addPromise(page: Page, amount: string) {
  await page
    .getByRole('main')
    .getByRole('button', { name: 'More', exact: true })
    .click();
  await page.getByRole('button', { name: 'Add Promise' }).click();
  const d = dialog(page, 'Add Promise');
  const today = await d.getByLabel('Date').inputValue();
  const next = new Date(`${today}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  await d.getByLabel('Date').fill(next.toISOString().slice(0, 10));
  await d.getByLabel('Amount (Optional)').fill(amount);
  await d.getByRole('button', { name: 'Save Promise' }).click();
  await expect(d).toHaveCount(0);
}

async function receive(page: Page, amount: string) {
  await page.getByRole('button', { name: 'Receive Money' }).click();
  const d = dialog(page, 'Receive Money');
  await d.getByLabel('Amount').fill(amount);
  await d.getByRole('button', { name: 'Save Payment' }).click();
  await expect(d).toHaveCount(0);
}

async function captureOpen(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __opened: string | null }).__opened = null;
    window.open = ((url?: string | URL) => {
      (window as unknown as { __opened: string | null }).__opened = String(url);
      return null;
    }) as typeof window.open;
  });
}

async function opened(page: Page): Promise<string> {
  await page.waitForFunction(
    () => (window as unknown as { __opened?: string | null }).__opened !== null,
  );
  return page.evaluate(
    () => (window as unknown as { __opened: string }).__opened,
  );
}

test.describe('Credit (T-043, T-044)', () => {
  test('every Credit column sorts in both directions', async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop header');
    await openReadyShop(page, '/bikri/udhaar');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedCustomer({
        name: 'Ali',
        phone: '03001234567',
        limit: 1000000,
        balance: 300000,
      });
      await window.__bikriTest?.seedCustomer({
        name: 'Bilal',
        phone: '03007654321',
        limit: 500000,
        balance: 100000,
      });
    });
    const header = page.getByTestId('udhaar-list-header');
    await expect(header).toBeVisible();
    for (const column of [
      'Customer',
      'Balance',
      'Oldest Unpaid',
      'Credit Limit',
      'Promise',
    ]) {
      await expect(
        header.getByRole('button', { name: new RegExp(`^${column}`) }),
      ).toBeVisible();
    }
    const first = page
      .locator('[data-testid="udhaar-list-header"] ~ li a')
      .first();
    await expect(first).toContainText('Ali');
    const balance = header.getByRole('button', { name: /^Balance/ });
    await balance.click();
    await expect(balance).toHaveAttribute('data-sort-direction', 'asc');
    await expect(first).toContainText('Bilal');
    await balance.click();
    await expect(balance).toHaveAttribute('data-sort-direction', 'desc');
    await expect(first).toContainText('Ali');

    const limit = header.getByRole('button', { name: /^Credit Limit/ });
    await limit.click();
    await expect(limit).toHaveAttribute('data-sort-direction', 'desc');
    await expect(first).toContainText('Ali');
    await limit.click();
    await expect(limit).toHaveAttribute('data-sort-direction', 'asc');
    await expect(first).toContainText('Bilal');

    const direction = page.getByTestId('udhaar-sort-direction');
    await expect(direction).toHaveAttribute('data-direction', 'asc');
    await direction.click();
    await expect(direction).toHaveAttribute('data-direction', 'desc');
    await expect(first).toContainText('Ali');
    await expectNoHorizontalScroll(page);
  });

  test('AC 1, 2, 4, 5, 7: statement 3,000 → 890, reminder URL, promise kept, chase total and offline exports', async ({
    page,
    context,
  }) => {
    await openReadyShop(page, '/bikri/udhaar');
    const ali = await seedAli(page);
    await expect(page.getByTestId('udhaar-total')).toContainText('Rs 3,000');
    await expect(page.getByTestId('udhaar-owing')).toContainText('1');

    await page.getByRole('link', { name: /Ali/ }).click();
    await expect(page.getByTestId('statement-balance')).toContainText(
      'Owes You Rs 3,000',
    );
    await addPromise(page, '2000');
    await receive(page, '2110');
    await expect(page.getByTestId('statement-balance')).toContainText(
      'Owes You Rs 890',
    );

    const promises = await idbAll<{ status: string }>(page, 'promises');
    expect(promises).toMatchObject([{ status: 'kept' }]);
    const [payment] = await idbAll<{ amount: number; purpose: string }>(
      page,
      'payments',
    );
    expect(payment).toMatchObject({
      amount: 211000,
      purpose: 'customer_payment',
    });

    await captureOpen(page);
    await sendReminder(page);
    const url = await opened(page);
    expect(url).toContain('https://wa.me/923001234567?text=');
    expect(url).toContain('Assalam-o-Alaikum%20Ali%2C');
    expect(url).toContain('Rs%20890');

    const detail = page.getByTestId('udhaar-detail');
    if ((page.viewportSize()?.width ?? 0) < 768)
      await detail.getByTestId('page-actions-more').click();
    await detail
      .getByRole('button', { name: 'Print', exact: true })
      .filter({ visible: true })
      .click();
    const printPreview = page.getByRole('dialog', { name: 'Print Preview' });
    await expect(printPreview.getByTestId('thermal-preview')).toBeVisible();
    await printPreview
      .getByRole('button', { name: 'Close', exact: true })
      .click();

    // Statement PDF works offline (AC 7).
    await context.setOffline(true);
    const [pdf] = await Promise.all([
      page.waitForEvent('download'),
      exportStatement(page, 'udhaar-detail', 'PDF'),
    ]);
    const bytes = await readFile((await pdf.path()) ?? '');
    expect(bytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    await context.setOffline(false);

    // Statement CSV has the documented header (AC 7).
    const [statementCsv] = await Promise.all([
      page.waitForEvent('download'),
      exportStatement(page, 'udhaar-detail', 'CSV'),
    ]);
    const statementText = await readFile(
      (await statementCsv.path()) ?? '',
      'utf8',
    );
    expect(statementText).toContain(
      'date,description,reference,debit,credit,balance',
    );

    await clickRecordBack(page, 'Back To Customers');
    const [csv] = await Promise.all([
      page.waitForEvent('download'),
      clickPageAction(page, 'Export CSV'),
    ]);
    const text = await readFile((await csv.path()) ?? '', 'utf8');
    expect(text).toContain(
      'name,contact_name,phone,balance,oldest_unpaid_days,credit_limit,promise_on,last_activity',
    );
    expect(text).toContain('Ali');

    await clickPageAction(page, 'Chase List');
    await expect(page.getByRole('heading', { name: '0–7 Days' })).toBeVisible();
    await expect(page.getByText('Total Owed To You:')).toBeVisible();
    await expect(page.getByTestId('chase-total')).toContainText('Rs 890');
    expect(ali).toBeTruthy();
  });

  test('a payment reference and note stay visible in the statement and details', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/udhaar');
    const ali = await seedAli(page);
    await openAli(page, ali);
    await expect(page.getByTestId('statement-balance')).toContainText(
      'Owes You Rs 3,000',
    );
    await page.getByRole('button', { name: 'Receive Money' }).click();
    const d = dialog(page, 'Receive Money');
    await d.getByLabel('Amount').fill('500');
    await d.getByLabel('Reference (Optional)').fill('TX-99');
    await d.getByLabel('Note').fill('Paid by cash');
    await d.getByRole('button', { name: 'Save Payment' }).click();
    await expect(d).toHaveCount(0);
    const detail = page.getByTestId('udhaar-detail');
    await expect(detail).toContainText('Reference: TX-99');
    await expect(detail).toContainText('Note: Paid by cash');
    await detail
      .getByRole('button', { name: 'Payment Received · Cash', exact: true })
      .click();
    const paymentDialog = page.getByRole('dialog', { name: 'Payment Details' });
    await expect(paymentDialog).toContainText('Payment Received From Ali');
    await expect(paymentDialog).toContainText('TX-99');
    await expect(paymentDialog).toContainText('Paid by cash');
    await paymentDialog
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    const [statementCsv] = await Promise.all([
      page.waitForEvent('download'),
      exportStatement(page, 'udhaar-detail', 'CSV'),
    ]);
    const statementText = await readFile(
      (await statementCsv.path()) ?? '',
      'utf8',
    );
    expect(statementText).toContain('TX-99');
  });

  test('statement export always includes the individual sale items', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/udhaar');
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    await page.goto('/bikri/udhaar');
    const customers = await idbAll<{ id: string; name: string }>(
      page,
      'customers',
    );
    const bilal = customers.find((customer) => customer.name === 'Bilal');
    expect(bilal).toBeTruthy();
    await page.goto(`/bikri/udhaar/${bilal?.id}`);
    await expect(page.getByTestId('statement-balance')).toBeVisible();
    await expect(page.getByTestId('statement-include-items')).toHaveCount(0);

    const [file] = await Promise.all([
      page.waitForEvent('download'),
      exportStatement(page, 'udhaar-detail', 'CSV'),
    ]);
    const csv = await readFile((await file.path()) ?? '', 'utf8');
    expect(csv).toContain('Charger × 1 · Rs 500 Each — Rs 500');
  });

  test('AC 2/3/6: new customer with a limit and opening balance; no phone disables the reminder', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/udhaar');
    await page.getByRole('button', { name: 'New Customer' }).first().click();
    const d = dialog(page, 'New Customer');
    await d.getByLabel('Name').fill('Sana Traders');
    await d.getByLabel('Contact Person (Optional)').fill('Raza');
    await d.getByLabel('Credit Limit').fill('1000');
    await d.getByLabel('Opening Balance').fill('500');
    await d.getByRole('button', { name: 'Save' }).click();
    await expect(d).toHaveCount(0);
    const sanaRow = page.getByRole('link', { name: /Sana Traders/ });
    await expect(sanaRow).toContainText('Raza');
    await expect(sanaRow).toContainText('Rs 500');
    if ((page.viewportSize()?.width ?? 0) >= 640) {
      await expect(
        page
          .getByTestId('udhaar-list-header')
          .getByText('Balance', { exact: true }),
      ).toBeVisible();
    }
    const customers = await idbAll<{
      name: string;
      contact_name: string;
      credit_limit: number;
      phone: string;
    }>(page, 'customers');
    expect(customers.find((c) => c.name === 'Sana Traders')).toMatchObject({
      contact_name: 'Raza',
      credit_limit: 100000,
      phone: '',
    });
    const opening = await idbAll<{ source_type: string; amount: number }>(
      page,
      'ledger_entries',
    );
    expect(opening).toMatchObject([{ source_type: 'opening', amount: 50000 }]);

    await page.getByRole('link', { name: /Sana Traders/ }).click();
    await expect(page.getByText('Raza', { exact: true }).first()).toBeVisible();
    await clickPageAction(page, 'Share');
    const share = page.getByRole('dialog', { name: 'Share' });
    await share
      .getByRole('button', { name: 'Payment Reminder', exact: true })
      .click();
    await expect(
      share.getByRole('button', { name: 'WhatsApp' }),
    ).toBeDisabled();
    await expect(
      share.getByText('Add A Phone Number To Share On WhatsApp.'),
    ).toBeVisible();
  });

  test('contact person is shown and used in the reminder greeting', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/udhaar');
    await page.evaluate(async () => {
      await window.__bikriTest?.seedCustomer({
        name: 'Acme Traders',
        contact_name: 'Sana',
        phone: '03001234567',
        limit: 100000,
        balance: 3000,
      });
    });
    const row = page.getByRole('link', { name: /Acme Traders/ });
    await expect(row).toContainText('Sana');
    await row.click();
    await expect(page.getByTestId('statement-balance')).toBeVisible();
    await expect(page.getByText('Sana', { exact: true }).first()).toBeVisible();
    await captureOpen(page);
    await sendReminder(page);
    expect(decodeURIComponent(await opened(page))).toContain('Sana');
  });

  test('Urdu statement and reminder', async ({ page }) => {
    await openReadyShop(page, '/bikri/udhaar');
    const ali = await seedAli(page);
    await setLanguage(page, 'ur');
    await openAli(page, ali as string);
    await expect(page.getByTestId('statement-balance')).toContainText('بقایا');
    if ((page.viewportSize()?.width ?? 0) >= 640)
      await expect(
        page.getByRole('columnheader', { name: 'تفصیل' }),
      ).toBeVisible();
    await captureOpen(page);
    await clickPageAction(page, 'شیئر کریں');
    const send = page.getByRole('dialog', { name: 'شیئر کریں' });
    await send
      .getByRole('button', { name: 'ادائیگی کی یاد دہانی', exact: true })
      .click();
    await send.getByRole('button', { name: 'واٹس ایپ' }).click();
    const url = await opened(page);
    expect(url.startsWith('https://wa.me/923001234567?text=%D8%A7')).toBe(true);
  });
});
