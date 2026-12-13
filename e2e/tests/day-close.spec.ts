import { readFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';
import { idbAll, openReadyShop, setLanguage } from './helpers.ts';

// T-047: day close and Z-report (screens/15 ACs 1–7).

async function counted(page: Page, amount: string) {
  await page.getByRole('button', { name: 'Total', exact: true }).click();
  await page.getByLabel('Total counted').fill(amount);
}

test.describe('Day close (T-047)', () => {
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
      page.getByText('Expected in drawer', { exact: true }),
    ).toBeVisible();
    await counted(page, '750');
    await expect(page.getByTestId('day-close-difference')).toContainText(
      'Drawer is correct',
    );
    await page.getByRole('button', { name: 'Close day' }).click();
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
    await page.getByRole('button', { name: 'Print Z-report' }).click();
    await expect(page.getByTestId('thermal-preview')).toBeVisible();
    await page.getByTestId('thermal-preview-print').click();
    await expect(page.getByText('Z-report queued.')).toBeVisible();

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
      page.getByText('Expected in drawer', { exact: true }),
    ).toHaveCount(0);
    await counted(page, '750');
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(
      page.getByText('Expected in drawer', { exact: true }),
    ).toBeVisible();
  });

  test('an uncounted drawer is neutral; an explicitly empty drawer has a variance', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    await page.goto('/bikri/day-close');
    const difference = page.getByTestId('day-close-difference');
    await expect(difference).toHaveText('Not counted yet');
    await expect(
      page.getByRole('button', { name: 'Close day' }),
    ).toBeDisabled();
    await expect(page.getByText(/Less cash/)).toHaveCount(0);
    await page.getByRole('button', { name: 'Drawer is empty' }).click();
    await expect(difference).toHaveText('Less cash Rs 750');
    await expect(page.getByLabel('Note')).toBeInViewport();
  });

  test('a short drawer needs a note and is audited', async ({ page }) => {
    await openReadyShop(page, '/bikri/');
    await page.evaluate(() => window.__bikriTest?.seedTodaySales());
    await page.goto('/bikri/day-close');
    await counted(page, '500');
    await expect(page.getByTestId('day-close-difference')).toContainText(
      'Less cash Rs 250',
    );
    await expect(
      page.getByText('Write a note for a difference of Rs 100 or more.'),
    ).toBeVisible();
    await page.getByLabel('Note').fill('Short by Rs 250');
    await page.getByRole('button', { name: 'Close day' }).click();
    await expect(page.getByTestId('day-closed')).toBeVisible();
    const audit = await idbAll<{ action: string }>(page, 'audit_log');
    expect(audit.some((a) => a.action === 'day_close_difference')).toBe(true);
  });

  test('Urdu day close labels', async ({ page }) => {
    await openReadyShop(page, '/bikri/day-close');
    await setLanguage(page, 'ur');
    await expect(
      page.getByRole('heading', { name: 'دن کا حساب' }),
    ).toBeVisible();
    await expect(page.getByText('نقد گنیں')).toBeVisible();
  });
});
