import { beforeEach, describe, expect, it } from 'vitest';
import { readAdminFilter, writeAdminFilter } from '../admin/format.ts';
import {
  defaultActivityFilters,
  defaultProductsFilters,
  defaultQuotesFilters,
  defaultReportsFilters,
  defaultSalesFilters,
  defaultSuppliersFilters,
  defaultUdhaarFilters,
  resetListFilters,
  useListFilters,
} from './listFilters.ts';
import { useSession } from './session.ts';

describe('useListFilters', () => {
  beforeEach(() => {
    resetListFilters();
    useSession.getState().lock();
    sessionStorage.clear();
  });

  it('patches every slice independently and resets cleanly', () => {
    const store = useListFilters.getState();
    store.setProducts({
      query: 'cable',
      categoryId: 'cat-1',
      stock: 'low',
      sort: 'stock',
      direction: 'asc',
    });
    store.setSales({
      query: 'INV-1',
      method: 'cash',
      status: 'paid',
      staffId: 'st-1',
      deviceId: 'dev-1',
      sort: 'total',
      direction: 'desc',
      page: 2,
    });
    store.setQuotes({
      query: 'Q-5',
      status: 'open',
      sort: 'validity',
      direction: 'asc',
      page: 1,
    });
    store.setUdhaar({
      query: 'Ali',
      filter: 'over_limit',
      sort: 'oldest',
      direction: 'asc',
      page: 3,
    });
    store.setSuppliers({
      query: 'Anker',
      sort: 'balance',
      direction: 'desc',
      page: 1,
    });
    store.setReports({ tab: 'products', deviceId: 'dev-1' });
    store.setActivity({
      from: '2026-12-01',
      to: '2026-12-10',
      action: 'sale_create',
      staffId: 'st-1',
      deviceId: 'dev-1',
      page: 4,
    });
    store.setPartyRange('customer:c-1', {
      from: '2026-12-01',
      to: '2026-12-05',
    });

    const dirty = useListFilters.getState();
    expect(dirty.products).toEqual({
      query: 'cable',
      categoryId: 'cat-1',
      stock: 'low',
      sort: 'stock',
      direction: 'asc',
    });
    expect(dirty.sales.page).toBe(2);
    expect(dirty.quotes.status).toBe('open');
    expect(dirty.udhaar.filter).toBe('over_limit');
    expect(dirty.suppliers.sort).toBe('balance');
    expect(dirty.reports).toEqual({ tab: 'products', deviceId: 'dev-1' });
    expect(dirty.activity.page).toBe(4);
    expect(dirty.partyRanges['customer:c-1']).toEqual({
      from: '2026-12-01',
      to: '2026-12-05',
    });

    resetListFilters();
    const clean = useListFilters.getState();
    expect(clean.products).toEqual(defaultProductsFilters());
    expect(clean.sales).toEqual(defaultSalesFilters());
    expect(clean.quotes).toEqual(defaultQuotesFilters());
    expect(clean.udhaar).toEqual(defaultUdhaarFilters());
    expect(clean.suppliers).toEqual(defaultSuppliersFilters());
    expect(clean.reports).toEqual(defaultReportsFilters());
    expect(clean.activity).toEqual(defaultActivityFilters());
    expect(clean.partyRanges).toEqual({});
  });

  it('resets filters on lock and staff switch, but preserves for same staff', () => {
    useSession.getState().unlock({
      staff_id: 'staff-a',
      role: 'owner',
      unlocked_at: 1000,
    });
    useListFilters.getState().setProducts({ stock: 'low', query: 'usb' });

    useSession.getState().unlock({
      staff_id: 'staff-a',
      role: 'owner',
      unlocked_at: 2000,
    });
    expect(useListFilters.getState().products.stock).toBe('low');
    expect(useListFilters.getState().products.query).toBe('usb');

    useSession.getState().unlock({
      staff_id: 'staff-b',
      role: 'cashier',
      unlocked_at: 3000,
    });
    expect(useListFilters.getState().products).toEqual(
      defaultProductsFilters(),
    );

    useListFilters.getState().setUdhaar({ filter: 'over_limit' });
    useSession.getState().lock();
    expect(useListFilters.getState().udhaar).toEqual(defaultUdhaarFilters());
  });
});

describe('readAdminFilter / writeAdminFilter', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  type Filter = { search: string; status: string; page: number };
  const validate = (raw: unknown): Filter => {
    const obj =
      raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return {
      search: typeof obj.search === 'string' ? obj.search : '',
      status:
        obj.status === 'active' || obj.status === 'suspended' ? obj.status : '',
      page:
        typeof obj.page === 'number' &&
        Number.isInteger(obj.page) &&
        obj.page >= 1
          ? obj.page
          : 1,
    };
  };

  it('persists and sanitises tab-scoped sessionStorage values under bikri.admin.filter.*', () => {
    expect(readAdminFilter('tenants', validate)).toEqual({
      search: '',
      status: '',
      page: 1,
    });

    writeAdminFilter('tenants', { search: 'acme', status: 'active', page: 3 });
    expect(sessionStorage.getItem('bikri.admin.filter.tenants')).toBeTruthy();
    expect(readAdminFilter('tenants', validate)).toEqual({
      search: 'acme',
      status: 'active',
      page: 3,
    });

    sessionStorage.setItem('bikri.admin.filter.tenants', '{not-json');
    expect(readAdminFilter('tenants', validate)).toEqual({
      search: '',
      status: '',
      page: 1,
    });

    sessionStorage.setItem(
      'bikri.admin.filter.tenants',
      JSON.stringify({ search: 42, status: 'bogus', page: -5 }),
    );
    expect(readAdminFilter('tenants', validate)).toEqual({
      search: '',
      status: '',
      page: 1,
    });
  });
});
