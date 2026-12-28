import { expect, test } from '@playwright/test';
import {
  expectNoHorizontalScroll,
  idbUpdate,
  openDateRange,
  openReadyShop,
} from './helpers.ts';

// Date-range choices are per-device preferences and must survive navigation.
test.describe('remembered date filters', () => {
  test('Sales remembers the selected range', async ({ page }) => {
    await openReadyShop(page, '/bikri/sales');
    await openDateRange(page);
    await page.getByRole('button', { name: '7 Days', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '7 Days', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await page.goto('/bikri/');
    await page.goto('/bikri/sales');
    await openDateRange(page);
    await expect(
      page.getByRole('button', { name: '7 Days', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
  });

  test('Sales and Quotations remember independent date ranges', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/sales');
    await openDateRange(page);
    await page.getByRole('button', { name: '7 Days', exact: true }).click();
    await page.getByRole('tab', { name: /Quotations/u }).click();
    await expect(
      page.getByRole('tab', { name: /Quotations/u }),
    ).toHaveAttribute('aria-selected', 'true');
    await openDateRange(page);
    await expect(
      page.getByRole('button', { name: 'Today', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '30 Days', exact: true }).click();
    await page.getByRole('tab', { name: /Bills/u }).click();
    await expect(page.getByRole('tab', { name: /Bills/u })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await openDateRange(page);
    await expect(
      page.getByRole('button', { name: '7 Days', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('tab', { name: /Quotations/u }).click();
    await expect(
      page.getByRole('tab', { name: /Quotations/u }),
    ).toHaveAttribute('aria-selected', 'true');
    await openDateRange(page);
    await expect(
      page.getByRole('button', { name: '30 Days', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
  });

  test('phone: collapsed Sales and Quotations show the saved custom dates', async ({
    page,
  }, info) => {
    test.skip(info.project.name !== 'phone');
    await openReadyShop(page, '/bikri/');
    await idbUpdate(page, 'shop', 'shop', {
      created_at: Date.UTC(2026, 10, 1, 12),
    });
    await page.goto('/bikri/sales');
    const setRange = async (from: string, to: string) => {
      await openDateRange(page);
      await page.getByRole('button', { name: 'Custom', exact: true }).click();
      await page.getByLabel('From', { exact: true }).fill(from);
      await page.getByLabel('To', { exact: true }).fill(to);
      await page.getByTestId('date-range-toggle').click();
    };
    await setRange('2026-11-04', '2026-11-05');
    const summary = page.getByTestId('active-custom-range');
    await expect(summary).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expect(summary).toContainText('4 Nov 2026');
    await expect(summary).toContainText('5 Nov 2026');
    await expect(page.getByLabel('From', { exact: true })).toBeHidden();
    await setRange('2026-10-29', '2026-11-05');
    await expect(summary).toContainText('1 Nov 2026');
    await expect(summary).not.toContainText('29 Oct 2026');
    await page.getByRole('tab', { name: /Quotations/ }).click();
    await expect(page.getByRole('tab', { name: /Quotations/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await setRange('2026-11-08', '2026-11-09');
    await expect(summary).toContainText('8 Nov 2026');
    await expect(summary).toContainText('9 Nov 2026');
    await page.getByRole('tab', { name: /Bills/ }).click();
    await expect(page.getByRole('tab', { name: /Bills/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(summary).toContainText('1 Nov 2026');
    await expect(summary).toContainText('5 Nov 2026');
  });

  test('Expenses offers last month and a remembered custom range', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/expenses');
    await openDateRange(page);
    await page.getByRole('button', { name: 'Last Month', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Last Month', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await page.goto('/bikri/');
    await page.goto('/bikri/expenses');
    await openDateRange(page);
    await expect(
      page.getByRole('button', { name: 'Last Month', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');

    await page.getByRole('button', { name: 'Custom', exact: true }).click();
    await page.getByLabel('From', { exact: true }).fill('2026-10-01');
    await page.getByLabel('To', { exact: true }).fill('2026-10-15');
    await expect(
      page.getByText('1 Oct 2026', { exact: true }).first(),
    ).toBeVisible();
    await page.goto('/bikri/');
    await page.goto('/bikri/expenses');
    await openDateRange(page);
    await expect(page.getByLabel('From', { exact: true })).toHaveValue(
      '2026-10-01',
    );
    await expect(page.getByLabel('To', { exact: true })).toHaveValue(
      '2026-10-15',
    );
  });

  test('Reports remembers the selected range', async ({ page }) => {
    await openReadyShop(page, '/bikri/reports');
    await openDateRange(page);
    await page.getByRole('button', { name: '30 Days', exact: true }).click();
    await expect(
      page.getByRole('button', { name: '30 Days', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await page.goto('/bikri/');
    await page.goto('/bikri/reports');
    await openDateRange(page);
    await expect(
      page.getByRole('button', { name: '30 Days', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
  });
});
