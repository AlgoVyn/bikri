import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  expectNoHorizontalScroll,
  idbAll,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

const amount = 'Rs 324,999.75';
const phone = {
  name: 'Samsung Galaxy S25 Ultra 512GB Titanium Silverblue Dual SIM',
  barcode: '8881112223338',
  price: 32_499_975,
  cost: 29_300_000,
  stock: 128,
};

async function navigate(page: Page, path: string) {
  await page.evaluate((to) => window.__bikriTest?.navigate(to), path);
}

// A text assertion alone passes when only the last four digits are visible in RTL.
async function expectPrice(price: Locator) {
  await expect(price).toHaveText(amount);
  await expect
    .poll(() =>
      price.evaluate(async (node) => {
        await document.fonts.ready;
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        let parent = node.parentElement;
        while (parent) {
          const box = parent.getBoundingClientRect();
          if (
            box.width &&
            (rect.left < box.left - 1 || rect.right > box.right + 1)
          )
            return false;
          parent = parent.parentElement;
        }
        return rect.width > 0;
      }),
    )
    .toBe(true);
}

async function expectInputFits(input: Locator) {
  await input.blur();
  expect(
    await input.evaluate((field: HTMLInputElement) => {
      const style = getComputedStyle(field);
      const ctx = document.createElement('canvas').getContext('2d');
      if (!ctx) throw new Error('missing canvas');
      ctx.font = style.font;
      const width =
        field.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      return (
        ctx.measureText(field.value).width <= width + 1 &&
        field.scrollWidth <= field.clientWidth + 1
      );
    }),
  ).toBe(true);
}

test('full prices survive lookup, catalogue, the split record and cart editing', async ({
  page,
}) => {
  await openReadyShop(page);
  const [id] =
    (await page.evaluate(
      (p) => window.__bikriTest?.seedProducts([p]),
      phone,
    )) ?? [];
  if (!id) throw new Error('missing fixture');
  await page.keyboard.press('Control+Shift+p');
  const field = page.getByRole('dialog').getByRole('searchbox');
  await field.fill(phone.barcode);
  await field.press('Enter');
  for (const locale of ['en', 'ur', 'roman-ur'] as const) {
    await setLanguage(page, locale);
    await expectPrice(page.getByTestId('price-card-price').locator('bdi'));
    await expect(field).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await navigate(page, '/products');
  await expectPrice(
    page.locator('[aria-posinset] bdi').filter({ hasText: amount }).first(),
  );
  await navigate(page, `/products/${id}`);
  for (const locale of ['en', 'ur'] as const) {
    await setLanguage(page, locale);
    await expectPrice(page.getByTestId('detail-price').locator('bdi'));
  }
  await navigate(page, '/sell');
  const tile = page.getByTestId('sell-tile').first();
  await expectPrice(tile.locator('bdi'));
  await tile.click();
  if ((page.viewportSize()?.width ?? 0) < 1024)
    await page.getByTestId('cart-bar').click();
  const editor = page
    .getByTestId('cart-line')
    .locator('input[inputmode="decimal"]')
    .first();
  await expect(editor).toHaveValue(/324,?999\.75/u);
  await expectInputFits(editor);
});

test('label copies and the preview retain all digits independently of the name', async ({
  page,
}) => {
  await openReadyShop(page);
  await page.evaluate(async (p) => {
    const ids = await window.__bikriTest?.seedProducts([
      p,
      { ...p, name: 'Other product', barcode: '8881112223345' },
    ]);
    sessionStorage.setItem(
      'bikri.label_seed',
      JSON.stringify({
        rows: ids?.map((productId, index) => ({
          productId,
          copies: index ? 500 : 125,
        })),
        returnTo: '/products',
      }),
    );
  }, phone);
  await navigate(page, '/labels');
  const copies = page.getByRole('dialog').locator('input[inputmode="numeric"]');
  await expect(copies.first()).toHaveValue('125');
  await expect(copies.nth(1)).toHaveValue('500');
  for (const input of [copies.first(), copies.nth(1)])
    await expectInputFits(input);
  const price = page
    .getByTestId('label-preview')
    .locator('bdi')
    .filter({ hasText: amount });
  await expectPrice(price);
  await page.getByLabel('Show price').uncheck();
  await expect(price).toHaveCount(0);
  await page.getByLabel('Show price').check();
  await setLanguage(page, 'ur');
  await expectPrice(price);
  await expectInputFits(copies.first());
});

test('two-line bundle keeps its stock and quotes an extended amount without a phantom discount', async ({
  page,
}) => {
  await openReadyShop(page);
  await page.evaluate(() => window.__bikriTest?.seedDemo());
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__bikriTest));
  const bundle = (
    await idbAll<{ kind: string; id: string }>(page, 'products')
  ).find((row) => row.kind === 'bundle');
  if (!bundle) throw new Error('missing demo bundle');
  await navigate(page, `/products/${bundle.id}/edit`);
  await page
    .locator('input[id$="-name_en"]')
    .fill('Starter Pack with charger and case');
  await page.locator('form button[type=submit]').click();
  await expect(
    page.getByRole('heading', { name: /Starter Pack/ }),
  ).toBeVisible();
  await navigate(page, '/sell');
  const tile = page
    .getByTestId('sell-tile')
    .filter({ hasText: 'Starter Pack' });
  await tile.scrollIntoViewIfNeeded();
  await expect(tile).toContainText('2 left');
  await expect
    .poll(() =>
      tile.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        return [...el.querySelectorAll('span')].every(
          (span) => span.getBoundingClientRect().bottom <= bounds.bottom,
        );
      }),
    )
    .toBe(true);
  await tile.click();
  await tile.click();
  await page.getByTestId('sell-tile').filter({ hasText: 'Car mount' }).click();
  if ((page.viewportSize()?.width ?? 0) < 1024)
    await page.getByTestId('cart-bar').click();
  await expect(page.getByTestId('total-subtotal')).toHaveText('Rs 107,899');
  await expect(page.getByTestId('total-item-discounts')).toHaveCount(0);
  await page.getByTestId('save-quote').click();
  await page.getByTestId('save-quote-dialog').click();
  await expect(page.getByTestId('quote-bundle-amount')).toHaveText(
    'Rs 107,000',
  );
  await expect(page.getByTestId('quote-detail')).not.toContainText('Rs 0.02');

  await page.getByTestId('convert-quote').click();
  await expect(page).toHaveURL(/\/sell/u);
  const bar = page.getByTestId('cart-bar');
  if (
    (page.viewportSize()?.width ?? 0) < 1024 &&
    (await bar.getAttribute('aria-expanded')) !== 'true'
  )
    await bar.click();
  await expect(page.getByTestId('quote-convert-banner')).toBeVisible();
  await page.keyboard.press('F8');
  await page.getByTestId('pay-done').click();
  await expect(page.getByTestId('sale-saved')).toBeVisible();
  await page.getByRole('button', { name: 'Open bill' }).click();
  await expect(page.getByTestId('bill-status')).toBeVisible();
  await expect(page.getByTestId('sales-detail')).not.toContainText(
    'Item discounts',
  );
  await page.getByRole('button', { name: 'Audit' }).click();
  const audit = page.getByRole('dialog', { name: 'Audit' });
  await expect(audit).toContainText('Bundle rounding');
  await expect(audit).toContainText('Rs 0.02');
});

test('repeated unknown barcode warnings collapse so the phone cart stays visible', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'phone', 'phone viewport check');
  await page.setViewportSize({ width: 360, height: 640 });
  await openReadyShop(page, '/bikri/sell');
  await page.evaluate(() =>
    window.__bikriTest?.seedProducts([
      { name: 'USB Cable', price: 50_000, cost: 30_000, stock: 10 },
    ]),
  );

  for (const locale of ['en', 'ur'] as const) {
    await setLanguage(page, locale);
    const tile = page.getByTestId('sell-tile').filter({ hasText: 'USB Cable' });
    await tile.click();

    const search = page.locator('#sell-search');
    for (const code of ['7812185234621', '7812185234622', '7812185234623']) {
      await search.fill(code);
      await search.press('Enter');
    }

    const host = page.locator('.bikri-toast-host');
    await expect(host).toBeVisible();
    const hostOnGrid = await host.boundingBox();
    expect(hostOnGrid?.y ?? -1).toBeGreaterThanOrEqual(0);
    await expect(page.getByRole('alert')).toHaveCount(1);

    await page.getByTestId('cart-bar').click();
    const line = page.getByTestId('cart-line').first();
    const payButton = page
      .getByTestId('cart-actions')
      .getByRole('button', { name: /^(Sell|بیچیں)$/u });
    await expect(line).toBeVisible();
    await expect(payButton).toBeVisible();

    const lineBox = await line.boundingBox();
    const toastBox = await page.getByRole('alert').first().boundingBox();
    expect(toastBox?.y ?? -1).toBeGreaterThanOrEqual(0);
    // The collapsed single alert stays below the cart line so the cashier can inspect it.
    expect(lineBox?.y ?? 999).toBeLessThan(toastBox?.y ?? 0);

    // Expanding shows all 3 barcodes inside a bounded scrollable container.
    await page.getByRole('button', { name: /\+2 more|مزید 2/u }).click();
    await expect(page.getByRole('alert')).toHaveCount(3);
    const expandedHost = await host.boundingBox();
    expect(expandedHost?.y ?? -1).toBeGreaterThanOrEqual(0);
    expect(expandedHost?.height ?? 999).toBeLessThanOrEqual(320);

    for (const code of ['7812185234621', '7812185234622', '7812185234623']) {
      await expect(host).toContainText(code);
    }

    // Dismiss all 3 so the cart is clean before checking payment and next locale.
    for (let i = 0; i < 3; i += 1) {
      await page
        .getByRole('alert')
        .first()
        .getByRole('button', { name: /Dismiss|ہٹا دیں/u })
        .click();
    }
    await expect(page.getByRole('alert')).toHaveCount(0);

    await payButton.click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await page
      .getByTestId('cart-actions')
      .getByRole('button', { name: /Clear|صاف کریں/u })
      .click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /Clear|صاف کریں/u })
      .click();
    const back = page.getByRole('button', {
      name: /Back to products|پروڈکٹس پر واپس/u,
    });
    if (await back.isVisible()) await back.click();
  }
});

test('large prices and average costs stay at least 12 px at 1024 px in English and Urdu', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop viewport check');
  await page.setViewportSize({ width: 1024, height: 800 });
  await openReadyShop(page, '/bikri/products');
  await page.evaluate(() =>
    window.__bikriTest?.seedProducts([
      {
        name: 'S25 Ultra',
        price: 32_499_975,
        cost: 29_889_950,
        stock: 4,
      },
      {
        name: 'Power inverter',
        price: 156_799_999,
        cost: 123_456_789,
        stock: 12,
      },
      {
        name: 'Industrial meter',
        price: 1_287_999_999,
        cost: 1_123_456_789,
        stock: 5,
      },
    ]),
  );
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__bikriTest));

  for (const locale of ['en', 'ur'] as const) {
    await setLanguage(page, locale);
    await expect(page.getByText('Industrial meter')).toBeVisible();
    const check = await page.evaluate(async () => {
      await document.fonts.ready;
      const bdis = [...document.querySelectorAll('[aria-posinset] bdi')].filter(
        (node) => node.textContent?.includes('Rs'),
      );
      const failures: string[] = [];
      for (const node of bdis) {
        const size = parseFloat(getComputedStyle(node).fontSize);
        if (size < 12) failures.push(`font=${size} for ${node.textContent}`);
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        let parent = node.parentElement;
        while (parent) {
          const box = parent.getBoundingClientRect();
          if (
            box.width > 0 &&
            (rect.left < box.left - 1 || rect.right > box.right + 1)
          ) {
            failures.push(`clip for ${node.textContent}`);
            break;
          }
          parent = parent.parentElement;
        }
      }
      return { count: bdis.length, failures };
    });
    expect(check.count).toBeGreaterThanOrEqual(6);
    expect(check.failures).toEqual([]);
    await expectNoHorizontalScroll(page);
  }
});
