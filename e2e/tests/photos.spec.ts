import { expect, type Page, test } from '@playwright/test';
import {
  clickPageAction,
  idbCount,
  makePng,
  openReadyShop,
  setLanguage,
} from './helpers.ts';

// T-015: product photos — square 512 px WebP, stored on the device, queued for upload, shown offline.

async function usePhotoCrop(page: Page) {
  await page.getByTestId('crop-use').click();
}

async function handleCenter(page: Page, handle: string) {
  const box = await page.locator(`[data-handle="${handle}"]`).boundingBox();
  if (!box) throw new Error(`crop handle ${handle} is not visible`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

function expectOnCorner(
  handle: { x: number; y: number },
  corner: { x: number; y: number },
) {
  expect(Math.abs(handle.x - corner.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(handle.y - corner.y)).toBeLessThanOrEqual(2);
}

test.describe('Product photos (T-015)', () => {
  test('a photo taken while offline shows on the product immediately and after an offline reload', async ({
    page,
    context,
  }) => {
    await openReadyShop(page, '/bikri/products');
    await page.evaluate(
      async () => (await navigator.serviceWorker.ready).active?.state,
    );
    await page.reload(); // controlled by the service worker from here
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    const png = await makePng(page, 1200, 800);
    await context.setOffline(true);

    await page.evaluate(() => window.__bikriTest?.navigate('/products/new'));
    await page.getByLabel('Name (English)').fill('Earbuds Pro');
    await page.getByLabel('Sale price').fill('2500');
    await page.getByTestId('photo-choose').setInputFiles({
      name: 'earbuds.png',
      mimeType: 'image/png',
      buffer: png,
    });
    await usePhotoCrop(page);
    const preview = page.getByTestId('form-photo');
    await expect(preview).toBeVisible();
    await page.keyboard.press('Control+s');
    await expect(
      page.getByRole('heading', { name: 'Earbuds Pro' }),
    ).toBeVisible();

    const photo = page
      .getByTestId('products-detail')
      .getByTestId('product-photo');
    await expect(photo).toBeVisible();
    await page.getByTestId('product-photo-button').click();
    await expect(page.getByTestId('product-photo-view')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('product-photo-view')).toHaveCount(0);
    const size = await photo.evaluate((img) => [
      (img as HTMLImageElement).naturalWidth,
      (img as HTMLImageElement).naturalHeight,
    ]);
    expect(size).toEqual([512, 512]);
    expect(await idbCount(page, 'file_queue')).toBe(1);
    const queued = await page.evaluate(
      () =>
        new Promise<{ type: string; size: number; key: string }>((resolve) => {
          const open = indexedDB.open('bikri-dev');
          open.onsuccess = () => {
            const tx = open.result.transaction(
              ['file_queue', 'products'],
              'readonly',
            );
            tx.objectStore('file_queue').getAll().onsuccess = (e) => {
              const [entry] = (e.target as IDBRequest).result as {
                blob: Blob;
                target_id: string;
              }[];
              if (!entry) return;
              tx.objectStore('products').get(entry.target_id).onsuccess = (
                p,
              ) => {
                const product = (p.target as IDBRequest).result as {
                  image_key: string;
                };
                resolve({
                  type: entry.blob.type,
                  size: entry.blob.size,
                  key: product.image_key,
                });
                open.result.close();
              };
            };
          };
        }),
    );
    expect(queued.type).toBe('image/webp');
    expect(queued.size).toBeLessThanOrEqual(150 * 1024);
    expect(queued.key).toMatch(/^products\/[0-9A-Z]{26}\/[0-9a-f]{64}\.webp$/u);

    await page.reload();
    await expect(
      page.getByRole('heading', { name: 'Earbuds Pro' }),
    ).toBeVisible();
    await expect(
      page.getByTestId('products-detail').getByTestId('product-photo'),
    ).toBeVisible();
    await page.evaluate(() => window.__bikriTest?.navigate('/products'));
    await expect(
      page
        .getByRole('link', { name: /Earbuds Pro/ })
        .getByTestId('product-photo'),
    ).toBeVisible();
    await context.setOffline(false);
  });

  test('photo controls are split on touch devices and use one picker on desktop', async ({
    page,
  }, testInfo) => {
    await openReadyShop(page, '/bikri/products/new');
    const coarse = await page.evaluate(
      () => matchMedia('(pointer: coarse)').matches,
    );
    expect(coarse).toBe(testInfo.project.name === 'phone');
    await expect(page.getByTestId('photo-choose')).toHaveCount(1);
    if (!coarse) {
      await expect(page.getByTestId('photo-take')).toHaveCount(0);
      return;
    }
    await expect(page.getByTestId('photo-take')).toHaveCount(1);
    await expect(page.getByTestId('photo-take')).toHaveAttribute(
      'capture',
      'environment',
    );
    await expect(page.getByTestId('photo-choose')).not.toHaveAttribute(
      'capture',
    );
    const png = await makePng(page, 400, 400);
    await page.getByTestId('photo-take').setInputFiles({
      name: 'camera.png',
      mimeType: 'image/png',
      buffer: png,
    });
    await usePhotoCrop(page);
    await expect(page.getByTestId('form-photo')).toBeVisible();
  });

  test('Urdu: replace and remove a photo on edit', async ({ page }) => {
    await openReadyShop(page, '/bikri/products/new');
    const png = await makePng(page, 600, 900);
    await setLanguage(page, 'ur');
    await page.getByLabel('نام (انگریزی)').fill('Cover');
    await page.getByLabel('فروخت کی قیمت').fill('300');
    await page.getByTestId('photo-choose').setInputFiles({
      name: 'c.png',
      mimeType: 'image/png',
      buffer: png,
    });
    await expect(
      page.getByRole('dialog', { name: 'مصنوع کی تصویر کاٹیں' }),
    ).toBeVisible();
    await usePhotoCrop(page);
    await expect(page.getByTestId('form-photo')).toBeVisible();
    await page
      .getByRole('button', { name: /^محفوظ کریں/ })
      .last()
      .click();
    await expect(
      page.getByTestId('products-detail').getByTestId('product-photo'),
    ).toBeVisible();
    await clickPageAction(page, 'تبدیل کریں');
    await expect(page.getByTestId('form-photo')).toBeVisible();
    const replacement = await makePng(page, 500, 500);
    await page.getByTestId('photo-choose').setInputFiles({
      name: 'replacement.png',
      mimeType: 'image/png',
      buffer: replacement,
    });
    await usePhotoCrop(page);
    await expect(page.getByTestId('form-photo')).toBeVisible();
    await page.getByRole('button', { name: 'تصویر ہٹائیں' }).click();
    await expect(page.getByTestId('form-photo')).toHaveCount(0);
    await page
      .getByRole('button', { name: /^محفوظ کریں/ })
      .last()
      .click();
    await expect(page.getByRole('heading', { name: 'Cover' })).toBeVisible();
    await expect(
      page.getByTestId('products-detail').getByTestId('product-photo'),
    ).toHaveCount(0);
    await setLanguage(page, 'en');
  });

  test('the photo crop is square and can be moved before saving', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/products/new');
    const png = await makePng(page, 1200, 800);
    await page.getByTestId('photo-choose').setInputFiles({
      name: 'wide.png',
      mimeType: 'image/png',
      buffer: png,
    });
    await expect(
      page.getByRole('dialog', { name: 'Crop product photo' }),
    ).toBeVisible();
    await page.evaluate(async () => {
      await Promise.all(
        document
          .getAnimations()
          .map((animation) => animation.finished.catch(() => undefined)),
      );
    });
    const selection = page.getByTestId('crop-selection');
    const before = await selection.boundingBox();
    expect(before).not.toBeNull();
    if (!before) return;
    expect(Math.abs(before.width - before.height)).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('crop-size')).toHaveText('800 × 800 px');
    expectOnCorner(await handleCenter(page, 'nw'), {
      x: before.x,
      y: before.y,
    });
    expectOnCorner(await handleCenter(page, 'se'), {
      x: before.x + before.width,
      y: before.y + before.height,
    });

    const image = await page
      .getByRole('img', {
        name: 'Product photo to crop',
      })
      .boundingBox();
    expect(image).not.toBeNull();
    if (image) {
      await page.mouse.click(image.x + 8, image.y + 8);
      const afterTap = await selection.boundingBox();
      expect(afterTap).not.toBeNull();
      if (afterTap) {
        expect(afterTap.x).toBeCloseTo(before.x, 0);
        expect(afterTap.y).toBeCloseTo(before.y, 0);
        expect(afterTap.width).toBeCloseTo(before.width, 0);
        expect(afterTap.height).toBeCloseTo(before.height, 0);
      }
    }

    await page.mouse.move(
      before.x + before.width / 2,
      before.y + before.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      before.x + before.width / 2 + 30,
      before.y + before.height / 2,
    );
    await page.mouse.up();
    const after = await selection.boundingBox();
    expect(after).not.toBeNull();
    if (!after) return;
    expect(after.x).toBeGreaterThan(before.x + 20);
    expect(Math.abs(after.width - after.height)).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('crop-size')).toHaveText('800 × 800 px');
    expectOnCorner(await handleCenter(page, 'nw'), {
      x: after.x,
      y: after.y,
    });
    expectOnCorner(await handleCenter(page, 'se'), {
      x: after.x + after.width,
      y: after.y + after.height,
    });

    const corner = await handleCenter(page, 'se');
    await page.mouse.move(corner.x, corner.y);
    await page.mouse.down();
    await page.mouse.move(corner.x - 40, corner.y - 40);
    await page.mouse.up();
    const resized = await selection.boundingBox();
    expect(resized).not.toBeNull();
    if (!resized) return;
    expect(resized.width).toBeLessThan(after.width - 20);
    expect(Math.abs(resized.width - resized.height)).toBeLessThanOrEqual(1);
    expectOnCorner(await handleCenter(page, 'nw'), {
      x: resized.x,
      y: resized.y,
    });
    expectOnCorner(await handleCenter(page, 'se'), {
      x: resized.x + resized.width,
      y: resized.y + resized.height,
    });

    await usePhotoCrop(page);
    await expect(page.getByTestId('form-photo')).toBeVisible();
  });

  test('a panorama photo can still be cropped to its largest square', async ({
    page,
  }) => {
    await openReadyShop(page, '/bikri/products/new');
    const png = await makePng(page, 2100, 100);
    await page.getByTestId('photo-choose').setInputFiles({
      name: 'panorama.png',
      mimeType: 'image/png',
      buffer: png,
    });
    await expect(
      page.getByRole('dialog', { name: 'Crop product photo' }),
    ).toBeVisible();
    await expect(page.getByTestId('crop-size')).toHaveText('100 × 100 px');
    await expect(page.getByTestId('crop-use')).toBeEnabled();
    await usePhotoCrop(page);
    await expect(page.getByTestId('form-photo')).toBeVisible();
  });
});
