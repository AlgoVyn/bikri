import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import {
  expectNoHorizontalScroll,
  idbAll,
  idbPut,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// T-047: day close and Z-report (screens/15 ACs 1–7).

async function counted(page: Page, amount: string) {
  await page.getByRole('button', { name: 'Total', exact: true }).click();
  await page.getByLabel('Total Counted').fill(amount);
}

/** Seed a prior close two days ago plus sales/cash on that day and yesterday. */
async function seedMultiDay(page: Page): Promise<void> {
  const device = (
    await idbAll<{ key: string; value: { id: string } }>(page, 'kv')
  ).find((row) => row.key === 'device')?.value;
  if (!device) throw new Error('missing device');
  const DAY = 86_400_000;
  const now = Date.now();
  const start = now - 2 * DAY;
  const dateOf = (at: number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(
      new Date(at),
    );
  const day1 = dateOf(start);
  const day2 = dateOf(now - DAY);
  await idbPut(page, 'day_closes', {
    id: 'prior-close',
    device_id: device.id,
    business_date: day1,
    period_start: 0,
    period_end: start,
    opening_cash: 0,
    counted_cash: 0,
    expected_cash: 0,
    difference: 0,
    created_at: start,
  });
  await idbPut(page, 'sales', {
    id: 'open-sale-1',
    status: 'paid',
    total: 100000,
    udhaar_amount: 0,
    device_id: device.id,
    business_date: day1,
    created_at: start + 1000,
  });
  await idbPut(page, 'sales', {
    id: 'open-sale-2',
    status: 'paid',
    total: 200000,
    udhaar_amount: 0,
    device_id: device.id,
    business_date: day2,
    created_at: now - DAY,
  });
  await idbPut(page, 'payments', {
    id: 'open-cash-1',
    direction: 'in',
    method: 'cash',
    purpose: 'sale',
    amount: 100000,
    device_id: device.id,
    business_date: day1,
    created_at: start + 1000,
  });
  await idbPut(page, 'payments', {
    id: 'open-cash-2',
    direction: 'in',
    method: 'cash',
    purpose: 'sale',
    amount: 200000,
    device_id: device.id,
    business_date: day2,
    created_at: now - DAY,
  });
}

test.describe('Day Close (T-047)', () => {
  test('AC 1–7: sample day closes a correct drawer, queues the Z-report and starts a new period', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    // A configured printer is what enables the automatic Z-report (M6); without
    // one the close must not queue a phantom job.
    await page.evaluate(() =>
      window.__bikriTest?.setKv('printer', {
        transport: 'system',
        print_day_close: true,
      }),
    );
    await page.goto('/bikri/day-close');
    await expect(
      page.getByText('Expected In Drawer', { exact: true }),
    ).toBeVisible();
    await counted(page, '750');
    await expect(page.getByTestId('day-close-difference')).toContainText(
      'Drawer Is Correct',
    );
    await page.getByRole('button', { name: 'Close Day' }).click();
    await expect(page.getByTestId('day-closed')).toBeVisible();
    const [close] = await idbAll<{
      expected_cash: number;
      counted_cash: number;
      difference: number;
      period_end: number;
    }>(page, 'day_closes');
    expect(close).toMatchObject({
      expected_cash: 75000,
      counted_cash: 75000,
      difference: 0,
    });
    const jobs = await idbAll<{ kind: string; day_close_id?: string }>(
      page,
      'print_jobs',
    );
    expect(
      jobs.find((j) => j.kind === 'day_close')?.day_close_id,
    ).toBeDefined();
    await page.getByRole('button', { name: 'Print Z-Report' }).click();
    await expect(page.getByTestId('thermal-preview')).toBeVisible();
    await page.getByTestId('thermal-preview-print').click();
    await expect(page.getByText('Z-Report Queued.')).toBeVisible();

    const [csv] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'CSV' }).click(),
    ]);
    const csvText = await readFile((await csv.path()) ?? '', 'utf8');
    expect(csvText).toContain(
      'date,device,cashier,period_start,period_end,opening,cash_sales,udhaar_in,pay_ins,supplier_in,refunds,expenses,supplier_out,pay_outs,expected,counted,difference,card,bank,udhaar_given,bills,refunds_count,note',
    );
    expect(csvText).toContain('750.00');
    const [pdf] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'PDF' }).click(),
    ]);
    const pdfBytes = await readFile((await pdf.path()) ?? '');
    expect(pdfBytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
  });

  test('AC 4: a cashier sees the expected amount only after entering the count', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    await page.evaluate(() => window.__bikriTest?.navigate('/day-close'));
    await page.evaluate(() => window.__bikriTest?.unlockAs('cashier'));
    await expect(page.getByRole('button', { name: 'Next' })).toBeVisible();
    await expect(
      page.getByText('Expected In Drawer', { exact: true }),
    ).toHaveCount(0);
    await counted(page, '750');
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(
      page.getByText('Expected In Drawer', { exact: true }),
    ).toBeVisible();
  });

  test('an uncounted drawer is neutral; an explicitly empty drawer has a variance', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    await page.goto('/bikri/day-close');
    const difference = page.getByTestId('day-close-difference');
    await expect(difference).toHaveText('Not Counted Yet');
    await expect(
      page.getByRole('button', { name: 'Close Day' }),
    ).toBeDisabled();
    await expect(page.getByText(/Less Cash/)).toHaveCount(0);
    await page.getByRole('button', { name: 'Drawer Is Empty' }).click();
    await expect(difference).toHaveText('Less Cash Rs 750');
    await expect(page.getByLabel('Note')).toBeInViewport();
  });

  test('a short drawer needs a note and is audited', async ({ page }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    await page.goto('/bikri/day-close');
    await counted(page, '500');
    await expect(page.getByTestId('day-close-difference')).toContainText(
      'Less Cash Rs 250',
    );
    await expect(
      page.getByText('Write A Note For A Difference Of Rs 100 Or More.'),
    ).toBeVisible();
    await page.getByLabel('Note').fill('Short by Rs 250');
    await page.getByRole('button', { name: 'Close Day' }).click();
    await expect(page.getByTestId('day-closed')).toBeVisible();
    const audit = await idbAll<{ action: string }>(page, 'audit_log');
    expect(audit.some((a) => a.action === 'day_close_difference')).toBe(true);
  });

  test('a multi-day open period is explicit on the close screen, homepage and confirmation', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/day-close');
    await seedMultiDay(page);

    await page.reload();
    await expect(page.getByTestId('day-close-multi-day')).toBeVisible();
    await expect(page.getByTestId('day-close-covers')).toContainText('2 Days');
    const breakdown = page.getByTestId('day-close-day-breakdown');
    await expect(breakdown.locator('tbody tr')).toHaveCount(2);
    await expect(breakdown).toContainText('Rs 1,000');
    await expect(breakdown).toContainText('Rs 2,000');
    await expectNoHorizontalScroll(page);

    // The attention list lives on the full Home layout (not the empty-catalogue onboarding).
    await page.evaluate(() =>
      window.__bikriTest?.seedProducts([
        { name: 'Sample product', price: 10000, stock: 5 },
      ]),
    );
    await page.goto('/bikri/');
    const reminder = page.getByTestId('attn-day_not_closed');
    await expect(reminder).toContainText('Was Not Closed On This Device');
    await expect(page.getByTestId('attn-post_close_sales')).toContainText(
      'Post-Close Sales',
    );
    await expectNoHorizontalScroll(page);
    await reminder.click();
    await expect(page).toHaveURL(/\/bikri\/day-close$/);

    await counted(page, '3000');
    await page.getByRole('button', { name: 'Close Day' }).click();
    const confirm = page.getByRole('dialog', {
      name: 'Close 2 Days Together?',
    });
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('2 Days');
    await confirm
      .getByRole('button', { name: 'Close 2 Days Together' })
      .click();
    await expect(page.getByTestId('day-closed')).toBeVisible();
    const closes = await idbAll<{
      id: string;
      expected_cash: number;
      counted_cash: number;
      difference: number;
    }>(page, 'day_closes');
    expect(closes.find((row) => row.id !== 'prior-close')).toMatchObject({
      expected_cash: 300000,
      counted_cash: 300000,
      difference: 0,
    });
  });

  test('Urdu day close labels', async ({ page }) => {
    await openReadyShop(page, '/bikri/day-close');
    await seedMultiDay(page);
    await page.reload();
    await expect(page.getByTestId('day-close-multi-day')).toBeVisible();
    await setLanguage(page, 'ur');
    await expect(
      page.getByRole('heading', { name: 'دن کا حساب' }),
    ).toBeVisible();
    await expect(page.getByText('نقد گنیں')).toBeVisible();
    await expect(page.getByTestId('day-close-multi-day')).toBeVisible();
    await expect(page.getByTestId('day-close-covers')).toContainText('2 دن');
    await expectNoHorizontalScroll(page);
  });

  test('a normal next-day close is one day and closes without a multi-day confirmation', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/day-close');
    const device = (
      await idbAll<{ key: string; value: { id: string } }>(page, 'kv')
    ).find((row) => row.key === 'device')?.value;
    if (!device) throw new Error('missing device');
    const DAY = 86_400_000;
    const now = Date.now();
    const dateOf = (at: number) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(
        new Date(at),
      );
    const yesterday = now - DAY;
    await idbPut(page, 'day_closes', {
      id: 'yesterday-close',
      device_id: device.id,
      business_date: dateOf(yesterday),
      period_start: 0,
      period_end: yesterday,
      opening_cash: 0,
      counted_cash: 0,
      expected_cash: 0,
      difference: 0,
      created_at: yesterday,
    });
    await idbPut(page, 'sales', {
      id: 'today-sale',
      status: 'paid',
      total: 100000,
      udhaar_amount: 0,
      device_id: device.id,
      business_date: dateOf(now),
      created_at: now,
    });
    await idbPut(page, 'payments', {
      id: 'today-cash',
      direction: 'in',
      method: 'cash',
      purpose: 'sale',
      amount: 100000,
      device_id: device.id,
      business_date: dateOf(now),
      created_at: now,
    });

    await page.reload();
    await expect(page.getByTestId('day-close-multi-day')).toHaveCount(0);
    await counted(page, '1000');
    await page.getByRole('button', { name: 'Close Day' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('day-closed')).toBeVisible();
  });
});
