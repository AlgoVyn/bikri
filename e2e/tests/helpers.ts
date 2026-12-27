import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

/** Opens the app with a finished setup (bikri-dev, owner PIN 4826) and waits for the shell. */
export async function openReadyShop(
  page: Page,
  path = '/bikri/',
): Promise<void> {
  await page.goto('/bikri/setup');
  await page.waitForFunction(() => window.__bikriTest !== undefined);
  await page.evaluate(() => window.__bikriTest?.seedReadyShop());
  await page.goto(path);
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
}

/** Waits for two animation frames so layout and paint settle without a fixed sleep. */
export async function nextPaint(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      }),
  );
}

/** Client-side navigation, waiting for the URL, the lazy chunk and one paint. */
export async function navigateTo(page: Page, to: string): Promise<void> {
  await page.evaluate((path) => window.__bikriTest?.navigate(path), to);
  const expected = to === '/' ? '/bikri/' : `/bikri${to}`;
  await expect
    .poll(() => new URL(page.url()).pathname, { message: to })
    .toBe(expected);
  await expect(page.locator('main')).toBeVisible();
  await page.waitForFunction(
    () => !document.querySelector('[aria-busy="true"]'),
  );
  await nextPaint(page);
}

/** Switch language through the app (the picker lives in the staff menu). */
export async function setLanguage(
  page: Page,
  locale: 'en' | 'ur' | 'roman-ur',
): Promise<void> {
  await page.evaluate(async (value) => {
    await window.__bikriTest?.setLanguage(value);
  }, locale);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.lang))
    .toBe(locale);
  await nextPaint(page);
}

/** Date presets collapse into one range control on phone layouts. */
export async function openDateRange(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 1280) >= 768) return;
  const toggle = page.getByTestId('date-range-toggle');
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true')
    await toggle.click();
}

/**
 * Click a page action whether it is a desktop secondary button or a phone entry in
 * the PageActions overflow. `PageActions` hides secondary actions below `md`.
 */
export async function clickPageAction(
  page: Page,
  name: string | RegExp,
): Promise<void> {
  const match = page
    .getByRole('button', { name })
    .or(page.getByRole('link', { name }));
  if ((page.viewportSize()?.width ?? 0) >= 768) {
    await match.first().click();
    return;
  }
  await page.getByTestId('page-actions-more').click();
  await match.filter({ visible: true }).first().click();
}

/** Record-page back: top bar below 1024, icon-only in-page link at 1024+. */
export async function clickRecordBack(
  page: Page,
  label: string,
): Promise<void> {
  if ((page.viewportSize()?.width ?? 0) < 1024) {
    await page.getByTestId('topbar-back').click();
    return;
  }
  await page.getByRole('link', { name: label }).click();
}

/** No serious/critical axe violation (08 §8; T-063). */
export async function expectNoSeriousAxe(page: Page): Promise<void> {
  // Axe reads computed colours. A form that fills in from IndexedDB can be caught
  // part-way through a 150 ms colour transition, which reports a false contrast
  // failure. Freeze transitions and finite animations so the scan sees the colours
  // the user ends on.
  await page.addStyleTag({
    content:
      '*,*::before,*::after{transition:none!important;animation:none!important}',
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      }),
  );
  const axe = await new AxeBuilder({ page }).analyze();
  expect(
    axe.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    ),
    page.url(),
  ).toEqual([]);
}

/** No element may stick out past the viewport (screens/04 AC 5). */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow, page.url()).toBeLessThanOrEqual(0);
}

/** Row count of a store in the dev shop's database. */
/** Row count in a named tenant's Dexie store, even after the app left that shop. */
export async function idbCountFor(
  page: Page,
  tenantId: string,
  store: string,
): Promise<number> {
  return page.evaluate(
    ([id, s]) =>
      new Promise<number>((resolve) => {
        const open = indexedDB.open(`bikri-${id}`);
        open.onerror = () => resolve(-1);
        open.onsuccess = () => {
          try {
            const req = open.result
              .transaction(s as string, 'readonly')
              .objectStore(s as string)
              .count();
            req.onsuccess = () => {
              open.result.close();
              resolve(req.result);
            };
            req.onerror = () => {
              open.result.close();
              resolve(-1);
            };
          } catch {
            open.result.close();
            resolve(-1);
          }
        };
      }),
    [tenantId, store] as const,
  );
}

export async function idbCount(page: Page, store: string): Promise<number> {
  return page.evaluate(
    (s) =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open(
          `bikri-${localStorage.getItem('bikri.active_tenant') ?? 'dev'}`,
        );
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const req = open.result
            .transaction(s, 'readonly')
            .objectStore(s)
            .count();
          req.onsuccess = () => {
            open.result.close();
            resolve(req.result);
          };
        };
      }),
    store,
  );
}

/** All rows of a store in the open shop's database (the dev shop unless enrolled). */
export async function idbAll<T = Record<string, unknown>>(
  page: Page,
  store: string,
): Promise<T[]> {
  return page.evaluate(
    (s) =>
      new Promise<T[]>((resolve, reject) => {
        const open = indexedDB.open(
          `bikri-${localStorage.getItem('bikri.active_tenant') ?? 'dev'}`,
        );
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const req = open.result
            .transaction(s, 'readonly')
            .objectStore(s)
            .getAll();
          req.onsuccess = () => {
            open.result.close();
            resolve(req.result as T[]);
          };
        };
      }),
    store,
  );
}

/** Inserts (or replaces) one row in a store of the open shop's database. */
export async function idbPut<T = Record<string, unknown>>(
  page: Page,
  store: string,
  value: T,
): Promise<void> {
  await page.evaluate(
    ([s, v]) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(
          `bikri-${localStorage.getItem('bikri.active_tenant') ?? 'dev'}`,
        );
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction(s, 'readwrite');
          tx.objectStore(s).put(v);
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    [store, value] as const,
  );
}

/** Updates one row by key in a store of the open shop's database. */
export async function idbUpdate(
  page: Page,
  store: string,
  key: string,
  patch: Record<string, unknown>,
): Promise<void> {
  await page.evaluate(
    ({ store: s, key: k, patch: p }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(
          `bikri-${localStorage.getItem('bikri.active_tenant') ?? 'dev'}`,
        );
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction(s, 'readwrite');
          const os = tx.objectStore(s);
          const get = os.get(k);
          get.onsuccess = () => {
            os.put({ ...get.result, ...p });
          };
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    { store, key, patch },
  );
}

/** A PNG made in the page (w×h, two colours) for file inputs. */
export async function makePng(
  page: Page,
  width: number,
  height: number,
): Promise<Buffer> {
  const b64 = await page.evaluate(
    ([w, h]) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      if (!ctx) throw new Error('no canvas');
      ctx.fillStyle = '#006bb3';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(w / 4, h / 4, w / 2, h / 2);
      return c.toDataURL('image/png').split(',')[1] ?? '';
    },
    [width, height] as const,
  );
  return Buffer.from(b64, 'base64');
}

declare global {
  interface Window {
    __bikriTest?: {
      seedReadyShop: () => Promise<void>;
      setLanguage: (locale: 'en' | 'ur' | 'roman-ur') => Promise<void>;
      finishSetupHere: () => Promise<void>;
      syncNow: () => Promise<void>;
      reset: () => Promise<void>;
      /** Reset the local dev shop and seed a demo catalogue, parties and a sample day. */
      seedDemo: () => Promise<void>;
      unlockAs: (
        role: 'owner' | 'manager' | 'cashier',
        name?: string,
      ) => Promise<string>;
      seedTodaySales: () => Promise<void>;
      setKv: (key: string, value: unknown) => Promise<void>;
      navigate: (to: string) => Promise<void>;
      requestReport: (
        range: { from: string; to: string; deviceId?: string },
        options: Record<string, unknown>,
      ) => Promise<{
        summary: { bills: number };
        products: { rows: unknown[] };
      }>;
      seedProducts: (
        list: {
          name: string;
          name_ur?: string;
          price: number;
          cost?: number;
          barcode?: string;
          sku?: string;
          stock?: number;
          track?: boolean;
        }[],
      ) => Promise<string[]>;
      seedManyProducts: (n: number) => Promise<void>;
      beeps: () => number;
      seedCustomer: (c: {
        name: string;
        contact_name?: string;
        phone?: string;
        limit?: number | null;
        hard?: boolean;
        balance?: number;
      }) => Promise<string>;
      seedSupplier: (s: {
        name: string;
        phone?: string;
        opening?: number;
      }) => Promise<string>;
      printJobText: (id: string) => Promise<string | null>;
      printHtml: (
        html: string,
        widthMm: 58 | 80,
      ) => Promise<{ ok: boolean; code?: string; text: string }>;
    };
  }
}

/**
 * Fake WebUSB and Web Serial receipt printers (T-020). Bytes land in `window.__printed`;
 * `window.__printerUnplugged = true` makes the next write fail like a pulled cable.
 * A granted device survives reloads (like Chrome's permission) through localStorage.
 */
export async function installFakePrinters(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __printed: { via: string; bytes: number[] }[];
      __printerUnplugged: boolean;
    };
    w.__printed = [];
    w.__printerUnplugged = false;
    const record = (via: string, data: ArrayBufferView) => {
      if (w.__printerUnplugged)
        throw new DOMException('device gone', 'NotFoundError');
      w.__printed.push({
        via,
        bytes: Array.from(
          new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        ),
      });
    };
    const device = {
      vendorId: 0x0416,
      productId: 0x5011,
      serialNumber: 'P1',
      productName: 'POS-80',
      opened: false,
      configuration: null as unknown,
      async open() {
        device.opened = true;
      },
      async selectConfiguration() {
        device.configuration = {
          interfaces: [
            {
              interfaceNumber: 0,
              alternates: [
                {
                  interfaceClass: 7,
                  endpoints: [
                    { endpointNumber: 2, direction: 'out', type: 'bulk' },
                  ],
                },
              ],
            },
          ],
        };
      },
      async claimInterface() {},
      async transferOut(_ep: number, data: ArrayBufferView) {
        record('usb', data);
        return { status: 'ok' };
      },
    };
    const usbGranted = () => localStorage.getItem('fake-usb') === '1';
    Object.defineProperty(navigator, 'usb', {
      configurable: true,
      value: {
        async requestDevice() {
          localStorage.setItem('fake-usb', '1');
          return device;
        },
        async getDevices() {
          return usbGranted() ? [device] : [];
        },
      },
    });
    const port = {
      readable: null,
      writable: null as unknown,
      getInfo: () => ({ usbVendorId: 0x1a86, usbProductId: 0x7523 }),
      async open() {
        port.writable = {
          getWriter: () => ({
            write: async (b: Uint8Array) => record('serial', b),
            releaseLock: () => {},
          }),
        };
      },
    };
    Object.defineProperty(navigator, 'serial', {
      configurable: true,
      value: {
        async requestPort() {
          localStorage.setItem('fake-serial', '1');
          return port;
        },
        async getPorts() {
          return localStorage.getItem('fake-serial') === '1' ? [port] : [];
        },
      },
    });
  });
}

/** Everything the fake printers received, as latin1 text. */
export async function printedText(page: Page, via?: string): Promise<string> {
  return page.evaluate(
    (v) =>
      (
        window as unknown as { __printed: { via: string; bytes: number[] }[] }
      ).__printed
        .filter((p) => !v || p.via === v)
        .map((p) => String.fromCharCode(...p.bytes))
        .join(''),
    via,
  );
}
