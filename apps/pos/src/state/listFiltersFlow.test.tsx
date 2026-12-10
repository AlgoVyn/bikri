import { BASE_PATH } from '@bikri/core';
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { ledgerContext, saveNewProduct } from '../data/catalog.ts';
import { createCustomerAccount } from '../data/customers.ts';
import { getDb } from '../data/db.ts';
import { seedReadyShop, unlockAs } from '../dev/seed.ts';
import { initI18n } from '../i18n/i18n.ts';
import { rememberDateFilter } from '../lib/dateFilter.ts';
import { routeTree } from '../routeTree.gen.ts';
import { resetListFilters, useListFilters } from './listFilters.ts';
import { useSession } from './session.ts';

async function renderAt(entry: string) {
  const history = createMemoryHistory({ initialEntries: [entry] });
  const router = createRouter({ routeTree, history, basepath: BASE_PATH });
  await router.load();
  render(<RouterProvider router={router} />);
  return router;
}

describe('filter persistence & Home attention deep-links', () => {
  beforeEach(async () => {
    localStorage.clear();
    resetListFilters();
    await initI18n('en');
    await seedReadyShop();
    await unlockAs('owner', 'Adnan');
  });

  it('applies ?stock=low from URL, strips the param, and keeps filter across detail round-trip until PIN lock', async () => {
    const db = getDb();
    const staffId = useSession.getState().session?.staff_id ?? '';
    const ctx = await ledgerContext(db, staffId);
    const lowProduct = await saveNewProduct(
      db,
      {
        name_en: 'USB Cable Low',
        price: 50000,
        opening_milli: 1000,
        min_stock_milli: 5000,
        track_stock: true,
      },
      ctx,
    );
    await saveNewProduct(
      db,
      {
        name_en: 'Charger Healthy',
        price: 150000,
        opening_milli: 20000,
        min_stock_milli: 2000,
        track_stock: true,
      },
      ctx,
    );

    const router = await renderAt(`${BASE_PATH}/products?stock=low`);

    expect(
      await screen.findByText('USB Cable Low', {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(screen.queryByText('Charger Healthy')).toBeNull();
    await waitFor(() => {
      expect(useListFilters.getState().products.stock).toBe('low');
      expect(router.state.location.searchStr).toBe('');
    });

    await act(async () => {
      await router.navigate({
        to: '/products/$id',
        params: { id: lowProduct.id },
      });
    });
    expect(useListFilters.getState().products.stock).toBe('low');

    await act(async () => {
      await router.navigate({ to: '/products' });
    });
    expect(
      await screen.findByText('USB Cable Low', {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(screen.queryByText('Charger Healthy')).toBeNull();

    act(() => {
      useSession.getState().lock();
    });
    expect(useListFilters.getState().products.stock).toBe('all');
  });

  it('navigates from Home low-stock attention item to Products filtered to low stock', async () => {
    const user = userEvent.setup();
    const db = getDb();
    const staffId = useSession.getState().session?.staff_id ?? '';
    const ctx = await ledgerContext(db, staffId);
    await saveNewProduct(
      db,
      {
        name_en: 'Screen Guard Low',
        price: 30000,
        opening_milli: 1000,
        min_stock_milli: 5000,
        track_stock: true,
      },
      ctx,
    );

    await renderAt(`${BASE_PATH}/`);
    const attnLink = await screen.findByTestId(
      'attn-low_stock',
      {},
      { timeout: 5000 },
    );
    await user.click(attnLink);

    expect(
      await screen.findByText('Screen Guard Low', {}, { timeout: 5000 }),
    ).toBeTruthy();
    await waitFor(() => {
      expect(useListFilters.getState().products.stock).toBe('low');
    });
  });

  it('applies ?filter=over_limit on /udhaar, strips the param, and preserves it when revisiting /udhaar', async () => {
    const router = await renderAt(`${BASE_PATH}/udhaar?filter=over_limit`);

    expect(
      await screen.findByRole(
        'heading',
        { name: 'Customers' },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    await waitFor(() => {
      expect(useListFilters.getState().udhaar.filter).toBe('over_limit');
      expect(router.state.location.searchStr).toBe('');
    });

    await act(async () => {
      await router.navigate({ to: '/' });
    });
    await act(async () => {
      await router.navigate({ to: '/udhaar' });
    });

    expect(
      await screen.findByRole(
        'heading',
        { name: 'Customers' },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(useListFilters.getState().udhaar.filter).toBe('over_limit');
  });

  it('navigates from Home over-limit attention item to Udhaar filtered to over_limit', async () => {
    const user = userEvent.setup();
    const db = getDb();
    const staffId = useSession.getState().session?.staff_id ?? '';
    const ctx = await ledgerContext(db, staffId);
    // Home leaves the first-run onboarding card once at least one product exists.
    await saveNewProduct(
      db,
      {
        name_en: 'Baseline Product',
        price: 50_000,
        opening_milli: 10_000,
        track_stock: true,
      },
      ctx,
    );
    await createCustomerAccount(
      db,
      {
        name: 'Ali Over Limit',
        credit_limit: 50_000,
        opening: 100_000,
      },
      ctx,
      staffId,
    );

    await renderAt(`${BASE_PATH}/`);
    const attnLink = await screen.findByTestId(
      'attn-over_limit',
      {},
      { timeout: 5000 },
    );
    await user.click(attnLink);

    expect(
      await screen.findByText('Ali Over Limit', {}, { timeout: 5000 }),
    ).toBeTruthy();
    await waitFor(() => {
      expect(useListFilters.getState().udhaar.filter).toBe('over_limit');
    });
  });

  it('allows clearing Activity select filters back to All', async () => {
    const user = userEvent.setup();
    await renderAt(`${BASE_PATH}/settings/activity`);

    const actionSelect = await screen.findByLabelText(
      'Action',
      {},
      { timeout: 5000 },
    );
    await user.selectOptions(actionSelect, 'void');
    expect(useListFilters.getState().activity.action).toBe('void');

    await user.selectOptions(actionSelect, '');
    expect(useListFilters.getState().activity.action).toBe('');
  });

  it('stores Quotations date filter under bikri.filter.quotations without mutating Sales', async () => {
    const user = userEvent.setup();
    rememberDateFilter('sales', '30d', '2026-12-01', '2026-12-10');

    await renderAt(`${BASE_PATH}/quotations`);
    const sevenDaysBtn = await screen.findByRole(
      'button',
      { name: '7 days' },
      { timeout: 5000 },
    );
    await user.click(sevenDaysBtn);

    await waitFor(() => {
      const quotesRaw = localStorage.getItem('bikri.filter.quotations');
      const salesRaw = localStorage.getItem('bikri.filter.sales');
      expect(quotesRaw).toBeTruthy();
      expect(salesRaw).toBeTruthy();
      expect(
        (JSON.parse(quotesRaw ?? '{}') as { preset?: string }).preset,
      ).toBe('7d');
      expect((JSON.parse(salesRaw ?? '{}') as { preset?: string }).preset).toBe(
        '30d',
      );
    });
  });

  it('preserves paginated page > 0 across list -> detail -> list navigation', async () => {
    const db = getDb();
    const now = Date.now();
    const rows = Array.from({ length: 55 }, (_, i) => ({
      id: `cust-${String(i).padStart(3, '0')}`,
      name: `Customer ${String(i).padStart(3, '0')}`,
      contact_name: null,
      phone: null,
      address: null,
      note: null,
      credit_limit: null,
      hard_limit: 0,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      rev: 0,
    }));
    await db.customers.bulkAdd(rows);

    useListFilters
      .getState()
      .setUdhaar({ page: 1, sort: 'name', direction: 'asc' });
    const router = await renderAt(`${BASE_PATH}/udhaar`);

    expect(
      await screen.findByText('Customer 050', {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(useListFilters.getState().udhaar.page).toBe(1);

    await act(async () => {
      await router.navigate({
        to: '/udhaar/$customerId',
        params: { customerId: 'cust-050' },
      });
    });
    expect(useListFilters.getState().udhaar.page).toBe(1);

    await act(async () => {
      await router.navigate({ to: '/udhaar' });
    });
    expect(
      await screen.findByText('Customer 050', {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(useListFilters.getState().udhaar.page).toBe(1);
  });
});
