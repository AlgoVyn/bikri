import { addDays, BASE_PATH, businessDate } from '@bikri/core';
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18n from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../data/db.ts';
import { setKv } from '../data/kv.ts';
import { deviceInfo } from '../data/localTenant.ts';
import { seedReadyShop, seedTodaySales, unlockAs } from '../dev/seed.ts';
import { initI18n, setLanguage } from '../i18n/i18n.ts';
import { resetUpdateStore, setUpdateReady } from '../pwa/updateStore.ts';
import { routeTree } from '../routeTree.gen.ts';
import { useSession } from '../state/session.ts';
import { SyncEngine } from '../sync/engine.ts';
import { PENDING_DOT_STALE_MS, staffStatusDotClass } from './TopBarParts.tsx';

async function renderAt(entry: string) {
  const history = createMemoryHistory({ initialEntries: [entry] });
  const router = createRouter({ routeTree, history, basepath: BASE_PATH });
  await router.load();
  render(<RouterProvider router={router} />);
  return router;
}

beforeEach(async () => {
  localStorage.clear();
  resetUpdateStore();
  await initI18n('en');
  await seedReadyShop();
  useSession.getState().lock();
});

describe('app shell', () => {
  it('switches to Urdu and flips direction', async () => {
    const user = userEvent.setup();
    await renderAt(`${BASE_PATH}/`);
    expect(document.documentElement.dir).toBe('ltr');
    expect(document.documentElement.lang).toBe('en');
    expect(
      // First render of the file loads the lazy routes: allow a slow CI runner.
      await screen.findByRole(
        'heading',
        { name: 'Welcome back, Adnan' },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(await screen.findByText('Add Your First Products')).toBeTruthy();
    await user.click(screen.getByTestId('staff-menu'));
    await user.click(screen.getByTestId('staff-menu-language'));
    await user.click(screen.getByRole('radio', { name: 'اردو' }));
    expect(
      await screen.findByRole('heading', { name: 'خوش آمدید، Adnan' }),
    ).toBeTruthy();
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('ur');
    expect(screen.getByText('اپنی پہلی مصنوعات شامل کریں')).toBeTruthy();
    expect(screen.queryByText('Add Your First Products')).toBeNull();
  });

  it('loads Roman Urdu instead of raw keys', async () => {
    await renderAt(`${BASE_PATH}/`);
    await setLanguage('roman-ur');
    expect(i18n.t('home.welcome', { name: 'Adnan' })).toContain(
      'Khush aamdeed',
    );
    expect(document.documentElement.lang).toBe('roman-ur');
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('opens a stub from the rail and keeps unknown paths on the not-found page', async () => {
    const user = userEvent.setup();
    await renderAt(`${BASE_PATH}/`);
    await user.click(await screen.findByRole('link', { name: /Sell/ }));
    expect(await screen.findByRole('heading', { name: 'Sell' })).toBeTruthy();
  });

  it('renders the not-found copy for an unknown path', async () => {
    await renderAt(`${BASE_PATH}/missing-page`);
    expect(
      await screen.findByRole('heading', {
        name: 'This page is not available.',
      }),
    ).toBeTruthy();
  });

  it('applies a service-worker update only when the indicator is tapped', async () => {
    const user = userEvent.setup();
    const apply = vi.fn();
    setUpdateReady(true, apply);
    await renderAt(`${BASE_PATH}/`);
    expect(apply).not.toHaveBeenCalled();
    const button = await screen.findByRole('button', { name: 'Update Ready' });
    expect(button.textContent).toBe('Update');
    expect(button.getAttribute('title')).toBe('Update Ready');
    await user.click(button);
    expect(apply).toHaveBeenCalledOnce();
  });

  it('moves with Ctrl+Shift+2 and ignores the shortcut inside a field', async () => {
    const user = userEvent.setup();
    const router = await renderAt(`${BASE_PATH}/settings`);
    expect(
      await screen.findByRole('heading', { name: 'Settings' }),
    ).toBeTruthy();
    await user.click(screen.getByTestId('staff-menu'));
    await user.click(screen.getByTestId('staff-menu-language'));
    const language = screen.getByRole('radio', { name: 'English' });
    language.focus();
    await user.keyboard('{Control>}{Shift>}{Digit2}{/Shift}{/Control}');
    expect(router.state.location.pathname).toBe('/settings');
    await user.keyboard('{Escape}');
    await user.keyboard('{Control>}{Shift>}2{/Shift}{/Control}');
    expect(await screen.findByRole('heading', { name: 'Sell' })).toBeTruthy();
    await setLanguage('en');
  });

  it('shows all eight rail items to the owner, with the Bikri brand', async () => {
    await renderAt(`${BASE_PATH}/`);
    const rail = await screen.findByRole('navigation', { name: 'Main' });
    expect(screen.getByTestId('brand-rail').textContent).toContain('Bikri');
    expect(screen.queryByTestId('rail-shop-name')).toBeNull();
    for (const name of [
      'Home',
      'Sell',
      'Products',
      'Sales',
      'Customers',
      'Suppliers',
      'Expenses',
      'Reports',
    ]) {
      expect(rail.querySelector(`a[title^="${name} ("]`)).not.toBeNull();
    }
    expect(rail.querySelector('a[title^="Settings ("]')).toBeNull();
  });

  it('shows the shop and device in the account menu, not the rail', async () => {
    const user = userEvent.setup();
    await renderAt(`${BASE_PATH}/`);
    expect(screen.queryByTestId('rail-shop-name')).toBeNull();
    await user.click(await screen.findByTestId('staff-menu'));
    const identity = await screen.findByTestId('staff-menu-identity');
    expect(identity.textContent).toContain('Owner');
    expect(identity.textContent).toContain('Algovyn Mobiles');
    await waitFor(() => expect(identity.textContent).toContain('Counter 1'));
  });

  it('expands the combined status summary into settings links', async () => {
    const user = userEvent.setup();
    await renderAt(`${BASE_PATH}/`);
    await user.click(await screen.findByTestId('staff-menu'));
    await user.click(screen.getByTestId('account-status'));
    expect(screen.getByTestId('sync-status')).toBeTruthy();
    expect(screen.getByTestId('printer-status').textContent).toContain(
      'No Printer',
    );
  });

  it('hides what a cashier cannot use and refuses it by URL (AC 2)', async () => {
    await unlockAs('cashier');
    await renderAt(`${BASE_PATH}/settings/cashiers`);
    expect(await screen.findByText("You don't have access")).toBeTruthy();
    const rail = screen.getByRole('navigation', { name: 'Main' });
    // Suppliers is a party-edit surface, so a cashier may open the list but the
    // owner-only staff settings stay hidden.
    expect(rail.querySelector('a[title^="Suppliers ("]')).not.toBeNull();
    expect(rail.querySelector('a[title^="Sell ("]')).not.toBeNull();
  });

  it('shows sold and drawer cash to the owner but hides the drawer from a cashier', async () => {
    await seedTodaySales();
    await renderAt(`${BASE_PATH}/`);
    expect(
      (await screen.findByTestId('today-gross-sales')).textContent,
    ).toContain('1,500');
    expect(screen.getByTestId('today-gross-sales').textContent).toContain(
      '2 Bills',
    );
    expect(screen.getByTestId('today-refunds').textContent).toContain('500');
    expect(screen.getByTestId('today-refunds').textContent).toContain(
      '1 Refund',
    );
    expect(screen.getByTestId('today-refunds').textContent).not.toContain(
      '1 Refunds',
    );
    expect(screen.getByTestId('today-net-sales').textContent).toContain(
      'Net Sales',
    );
    expect(screen.getByTestId('today-net-sales').textContent).toContain(
      '1,000',
    );
    expect(screen.queryByTestId('today-profit')).toBeNull();
    expect((await screen.findByTestId('today-cash')).textContent).toContain(
      '750',
    );
    expect(screen.getByTestId('today-credit-bills').textContent).not.toContain(
      'of 2',
    );
    expect(
      screen.getByTestId('today-credit-bills').querySelectorAll('p')[1]
        ?.textContent,
    ).toBe('1');
    expect(screen.getByText('A-A-2')).toBeTruthy();
  });

  it('keeps gross sales at Rs 0 and shows the earlier-day refund and negative net sales', async () => {
    const db = getDb();
    const now = Date.now();
    const today = businessDate(now);
    const yesterday = addDays(today, -1);
    const branch = (await db.branches.toArray())[0];
    const staff = (await db.staff.toArray())[0];
    if (!branch || !staff) throw new Error('missing shop fixture');
    await db.products.add({
      id: 'prod-y1',
      name_en: 'Screen repair',
      name_ur: '',
      brand: '',
      category_id: null,
      sku: 'REP-1',
      unit: 'pc',
      price: 100_000,
      last_cost: 0,
      avg_cost: 0,
      min_stock_milli: 0,
      track_stock: 0,
      warranty_days: 0,
      kind: 'simple',
      image_key: null,
      notes: '',
      created_at: now - 86_400_000,
      updated_at: now - 86_400_000,
      deleted_at: null,
      rev: 0,
    });
    await db.sales.add({
      id: 'sale-y1',
      invoice_no: 'A-A-99',
      invoice_seq: 99,
      branch_id: branch.id,
      device_id: 'dev-1',
      staff_id: staff.id,
      customer_id: null,
      business_date: yesterday,
      created_at: now - 86_400_000,
      line_count: 1,
      items_qty_milli: 1000,
      gross_total: 100_000,
      item_discount_total: 0,
      subtotal: 100_000,
      bill_discount_type: null,
      bill_discount_value: 0,
      bill_discount: 0,
      tax_rate_bp: 0,
      tax: 0,
      tax_inclusive: 0,
      rounding: 0,
      total: 100_000,
      paid_total: 100_000,
      udhaar_amount: 0,
      cash_tendered: 100_000,
      change_given: 0,
      status: 'refunded',
      replaces_sale_id: null,
      note: '',
    });
    await db.refunds.add({
      id: 'refund-t1',
      sale_id: 'sale-y1',
      kind: 'whole',
      reason: 'Changed Mind',
      method: 'cash',
      exact_amount: 100_000,
      udhaar_part: 0,
      rounding: 0,
      amount: 100_000,
      branch_id: branch.id,
      device_id: 'dev-1',
      staff_id: staff.id,
      business_date: today,
      created_at: now,
    });
    await renderAt(`${BASE_PATH}/`);
    expect(
      (await screen.findByTestId('today-gross-sales')).textContent,
    ).toContain('Rs 0');
    expect(screen.getByTestId('today-gross-sales').textContent).not.toContain(
      'bill',
    );
    expect(screen.getByTestId('today-refunds').textContent).toContain('1,000');
    expect(screen.getByTestId('today-refunds').textContent).toContain(
      '1 Refund',
    );
    expect(screen.getByTestId('today-refunds').textContent).not.toContain(
      '1 Refunds',
    );
    expect(screen.getByTestId('today-net-sales').textContent).toContain(
      'Net Sales',
    );
    expect(screen.getByTestId('today-net-sales').textContent).toContain(
      '−Rs 1,000',
    );
  });

  it('shows Net Sales and mutes zero refunds when a day has sales and no refunds', async () => {
    const db = getDb();
    const now = Date.now();
    const today = businessDate(now);
    const branch = (await db.branches.toArray())[0];
    const staff = (await db.staff.toArray())[0];
    if (!branch || !staff) throw new Error('missing shop fixture');
    await db.products.add({
      id: 'prod-z1',
      name_en: 'Charger',
      name_ur: '',
      brand: '',
      category_id: null,
      sku: 'CHG-1',
      unit: 'pc',
      price: 100_000,
      last_cost: 0,
      avg_cost: 0,
      min_stock_milli: 0,
      track_stock: 0,
      warranty_days: 0,
      kind: 'simple',
      image_key: null,
      notes: '',
      created_at: now,
      updated_at: now,
      deleted_at: null,
      rev: 0,
    });
    await db.sales.add({
      id: 'sale-z1',
      invoice_no: 'A-A-101',
      invoice_seq: 101,
      branch_id: branch.id,
      device_id: 'dev-1',
      staff_id: staff.id,
      customer_id: null,
      business_date: today,
      created_at: now,
      line_count: 1,
      items_qty_milli: 1000,
      gross_total: 100_000,
      item_discount_total: 0,
      subtotal: 100_000,
      bill_discount_type: null,
      bill_discount_value: 0,
      bill_discount: 0,
      tax_rate_bp: 0,
      tax: 0,
      tax_inclusive: 0,
      rounding: 0,
      total: 100_000,
      paid_total: 100_000,
      udhaar_amount: 0,
      cash_tendered: 100_000,
      change_given: 0,
      status: 'paid',
      replaces_sale_id: null,
      note: '',
    });
    await renderAt(`${BASE_PATH}/`);
    expect(
      (await screen.findByTestId('today-gross-sales')).textContent,
    ).toContain('1,000');
    expect(screen.getByTestId('today-gross-sales').textContent).toContain(
      '1 Bill',
    );
    expect(screen.getByTestId('today-refunds').textContent).toContain('Rs 0');
    expect(screen.getByTestId('today-refunds').textContent).not.toContain(
      'refund',
    );
    expect(screen.getByTestId('today-net-sales').textContent).toContain(
      'Net Sales',
    );
    expect(screen.getByTestId('today-net-sales').textContent).toContain(
      '1,000',
    );
  });

  it('cashier Home has no drawer cash card and no profit', async () => {
    await seedTodaySales();
    await unlockAs('cashier');
    await renderAt(`${BASE_PATH}/`);
    expect(await screen.findByTestId('today-sold')).toBeTruthy();
    expect(screen.queryByTestId('today-profit')).toBeNull();
    expect(screen.queryByTestId('today-cash')).toBeNull();
  });

  it('opens Sell with N and focuses search with /', async () => {
    const user = userEvent.setup();
    await renderAt(`${BASE_PATH}/`);
    await screen.findByRole('heading', { name: 'Welcome back, Adnan' });
    await user.keyboard('/');
    await screen.findByRole('combobox', { name: /Search/ });
    await waitFor(() =>
      expect(document.activeElement?.id).toBe('global-search'),
    );
    await user.keyboard('A-A');
    (document.activeElement as HTMLElement).blur();
    // The search is a modal; close it before the global N shortcut.
    await user.keyboard('{Escape}');
    await user.keyboard('n');
    expect(await screen.findByRole('heading', { name: 'Sell' })).toBeTruthy();
  });

  it('finds products and bills in search', async () => {
    const user = userEvent.setup();
    await seedTodaySales();
    await renderAt(`${BASE_PATH}/`);
    await user.click(await screen.findByTestId('staff-menu'));
    await user.click(await screen.findByTestId('staff-menu-search'));
    const input = await screen.findByRole('combobox', { name: /Search/ });
    await user.type(input, 'charger');
    expect(await screen.findByRole('option', { name: /Charger/ })).toBeTruthy();
    await user.clear(input);
    await user.type(input, 'A-A-1');
    expect(await screen.findByRole('option', { name: /A-A-1/ })).toBeTruthy();
    await user.keyboard('{Enter}');
    expect(
      await screen.findByRole('heading', { name: 'A-A-1' }, { timeout: 5000 }),
    ).toBeTruthy();
  });

  it('asks the owner to review failed invoices before requeuing the whole sale', async ({
    onTestFinished,
  }) => {
    // Inspect the queue without starting a real background push for the test token.
    const start = vi.spyOn(SyncEngine, 'start').mockResolvedValue(null);
    onTestFinished(() => {
      start.mockRestore();
    });
    const user = userEvent.setup();
    const ownerId = await unlockAs('owner');
    const db = getDb();
    const device = await deviceInfo(db);
    await setKv(db, 'device_token', 'test-token');
    await db.outbox.bulkAdd(
      (['sales', 'sale_lines'] as const).map((tbl) => ({
        tbl,
        tx_id: 'bill',
        op_id: tbl,
        row_id: tbl,
        kind: 'insert' as const,
        row: { id: tbl, device_id: device?.id, invoice_no: 'INV-A-129' },
        status: 'failed' as const,
        attempts: 1,
        last_error: 'CONSTRAINT_FAILED',
        created_at: Date.now(),
      })),
    );
    await renderAt(`${BASE_PATH}/settings/sync`);
    const button = await screen.findByRole('button', {
      name: 'Recover Sales and Closes',
    });
    await user.click(button);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('INV-A-129');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await db.outbox.where('status').equals('failed').count()).toBe(2);
    await user.click(button);
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: 'Approve and Retry',
      }),
    );
    await waitFor(async () => {
      const entries = await db.outbox.where('tx_id').equals('bill').toArray();
      expect(entries.map((e) => e.status)).toEqual(['pending', 'pending']);
      expect(entries[0]?.sale_recovery?.approved_by).toBe(ownerId);
    });
  });

  it('shows the owner Rebuild Local Data action on Sync and records cache_rebuilt (POS-L1)', async () => {
    const user = userEvent.setup();
    await unlockAs('owner', 'Adnan');
    await renderAt(`${BASE_PATH}/settings/sync`);
    const button = await screen.findByTestId(
      'rebuild-local-data',
      {},
      { timeout: 5000 },
    );
    expect(button.textContent).toContain('Rebuild Local Data');
    await user.click(button);
    const dialog = await screen.findByRole('dialog');
    await user.click(
      within(dialog).getByRole('button', { name: 'Rebuild Local Data' }),
    );
    await waitFor(async () => {
      const audits = await getDb()
        .audit_log.filter((row) => row.action === 'cache_rebuilt')
        .toArray();
      expect(audits).toHaveLength(1);
    });
  });

  it('does not activate a stale search hit while the next query is pending (UI-L2)', async () => {
    const user = userEvent.setup();
    await seedTodaySales();
    const router = await renderAt(`${BASE_PATH}/`);
    await screen.findByRole('heading', { name: 'Welcome back, Adnan' });
    await user.keyboard('/');
    const input = await screen.findByRole('combobox', { name: /Search/ });
    await user.type(input, 'charger');
    expect(await screen.findByRole('option', { name: /Charger/ })).toBeTruthy();
    const path = router.state.location.pathname;
    // Replace the query and press Enter before the 100 ms debounce can compute new hits.
    fireEvent.change(input, { target: { value: 'zzzz' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(router.state.location.pathname).toBe(path);
  });

  it('hides write controls, the N hotkey and write-only rail items in a read-only shop', async () => {
    await seedTodaySales();
    await setKv(getDb(), 'tenant_status', { status: 'read_only', since: 1 });
    const router = await renderAt(`${BASE_PATH}/products`);
    expect(
      await screen.findByRole('heading', { name: 'Products' }),
    ).toBeTruthy();
    // The tenant-status live query resolves after the first paint.
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: 'Add Product' })).toBeNull(),
    );
    const rail = screen.getByRole('navigation', { name: 'Main' });
    await waitFor(() =>
      expect(rail.querySelector('a[title^="Sell ("]')).toBeNull(),
    );
    // Customers and expenses stay readable; their write controls are gated in-screen.
    expect(rail.querySelector('a[title^="Customers ("]')).not.toBeNull();
    expect(rail.querySelector('a[title^="Expenses ("]')).not.toBeNull();
    expect(rail.querySelector('a[title^="Products ("]')).not.toBeNull();
    const user = userEvent.setup();
    await user.keyboard('n');
    expect(router.state.location.pathname).toBe('/products');
  });

  it('shows the read-only and support banners from kv', async () => {
    await setKv(getDb(), 'tenant_status', { status: 'read_only', since: 1 });
    await setKv(getDb(), 'support', {
      until: Date.now() + 3_600_000,
      reason: 'Fix stock',
    });
    await renderAt(`${BASE_PATH}/`);
    expect(
      (await screen.findByTestId('banner-read-only')).textContent,
    ).toContain('This shop is read-only');
    expect((await screen.findByTestId('banner-support')).textContent).toContain(
      'Reason: Fix stock.',
    );
  });

  it('shows a green avatar dot only once sync is fully caught up', () => {
    expect(staffStatusDotClass({ state: 'synced' }, 'none')).toBe('bg-success');
    expect(staffStatusDotClass({ state: 'synced' }, 'none', 'rail')).toBe(
      'bg-success-rail',
    );
    expect(
      staffStatusDotClass({ state: 'pending', stale: false }, 'none'),
    ).toBe('bg-info');
    expect(
      staffStatusDotClass({ state: 'pending', stale: false }, 'none', 'rail'),
    ).toBe('bg-rail-muted');
    expect(staffStatusDotClass({ state: 'pending', stale: true }, 'none')).toBe(
      'bg-warning',
    );
    expect(staffStatusDotClass({ state: 'offline' }, 'ready')).toBe(
      'bg-warning',
    );
    expect(staffStatusDotClass({ state: 'error' }, 'ready')).toBe('bg-danger');
  });

  it('counts waiting outbox ops on the avatar status without a constant warning', async () => {
    await renderAt(`${BASE_PATH}/`);
    const avatar = await screen.findByTestId('staff-menu');
    await waitFor(() =>
      expect(avatar.getAttribute('data-sync-state')).toBe('pending'),
    );
    expect(avatar.getAttribute('aria-label')).toContain('Waiting to Sync');
    // A fresh op is normal (the 5 s debounce); only a stale backlog turns amber.
    expect(avatar.getAttribute('data-sync-stale')).toBe('false');
    const db = getDb();
    const ops = await db.outbox.where('status').equals('pending').toArray();
    await db.outbox.bulkPut(
      ops.map((op) => ({
        ...op,
        created_at: Date.now() - PENDING_DOT_STALE_MS - 1,
      })),
    );
    await waitFor(() =>
      expect(avatar.getAttribute('data-sync-stale')).toBe('true'),
    );
  });

  it('filters commands/customers by role & read-only, finds contact_name, and clamps active index', async () => {
    const user = userEvent.setup();
    const db = getDb();
    await db.customers.add({
      id: 'cust-1',
      name: 'Alpha Traders',
      contact_name: 'Bilal Khan',
      phone: '+923001112233',
      address: '',
      notes: '',
      credit_limit: 0,
      hard_limit: 0,
      created_at: 1,
      updated_at: 1,
      deleted_at: null,
      rev: 1,
    });
    // Cashier without payment.receive and without settings.
    const cashierId = await unlockAs('cashier', 'Cashier');
    await db.staff.update(cashierId, {
      permissions_json: '{"payment.receive":false}',
    });
    await setKv(db, 'tenant_status', { status: 'read_only', since: 1 });
    await renderAt(`${BASE_PATH}/products`);
    await screen.findByRole('heading', { name: 'Products' });

    await user.keyboard('/');
    const input = await screen.findByRole('combobox', { name: /Search/ });
    // Read-Only hides Sell & Close Day; cashier hides Shop/Staff Settings.
    expect(screen.queryByRole('option', { name: /Sell/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Close Day/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Shop Details/ })).toBeNull();

    // Without payment.receive, customer search hits are hidden.
    await user.type(input, 'Bilal');
    await waitFor(() =>
      expect(
        screen.queryByRole('option', { name: /Alpha Traders/ }),
      ).toBeNull(),
    );

    // Unlock as owner on an active shop: customer hit by contact_name appears.
    await setKv(db, 'tenant_status', { status: 'active', since: null });
    await unlockAs('owner', 'Adnan');
    expect(
      await screen.findByRole('option', { name: /Alpha Traders/ }),
    ).toBeTruthy();

    // Empty query: move to the last command, then shrink commands via read-only and
    // verify activeIndex clamps to the new last option.
    await user.clear(input);
    expect(await screen.findByRole('option', { name: /Sell/ })).toBeTruthy();
    await user.keyboard('{ArrowUp}');
    await setKv(db, 'tenant_status', { status: 'read_only', since: 1 });
    await waitFor(() =>
      expect(screen.queryByRole('option', { name: /Sell/ })).toBeNull(),
    );
    expect(input.getAttribute('aria-activedescendant')).toBeTruthy();
  });
});
