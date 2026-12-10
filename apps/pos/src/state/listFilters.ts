/**
 * Session-scoped list/report/activity/statement filter state (D-353).
 * Lives in memory for the active POS staff session and resets on lock, staff
 * switch, enrolment/leave, and test cleanup. Type-only imports keep this module
 * free of runtime feature-module edges so it can sit in `app-helpers`.
 */
import { create } from 'zustand';
import type { ProductSort, StockFilter } from '../data/catalog.ts';
import type { QuoteDisplayStatus } from '../data/quotes.ts';
import type { ReportTab } from '../data/reportCsv.ts';
import type {
  MethodFilter,
  SaleSort,
  SaleStatus,
} from '../data/salesHistory.ts';
import type { SupplierSort } from '../data/suppliers.ts';
import type { CustomerFilter, CustomerSort } from '../data/udhaar.ts';
import type { SortDirection } from '../lib/sort.ts';

export type QuoteSort = 'date' | 'total' | 'validity';

export type ProductsFilterState = {
  query: string;
  categoryId: string;
  stock: StockFilter;
  sort: ProductSort;
  direction: SortDirection;
};

export type SalesFilterState = {
  query: string;
  method: '' | MethodFilter;
  status: '' | SaleStatus;
  staffId: string;
  deviceId: string;
  sort: SaleSort;
  direction: SortDirection;
  page: number;
};

export type QuotesFilterState = {
  query: string;
  status: '' | QuoteDisplayStatus;
  sort: QuoteSort;
  direction: SortDirection;
  page: number;
};

export type UdhaarFilterState = {
  query: string;
  filter: CustomerFilter;
  sort: CustomerSort;
  direction: SortDirection;
  page: number;
};

export type SuppliersFilterState = {
  query: string;
  sort: SupplierSort;
  direction: SortDirection;
  page: number;
};

export type ReportsFilterState = {
  tab: ReportTab;
  deviceId: string;
};

export type ActivityFilterState = {
  from: string | null;
  to: string | null;
  action: string;
  staffId: string;
  deviceId: string;
  page: number;
};

export type DateRangeValue = {
  from: string;
  to: string;
};

export type ListFiltersSnapshot = {
  products: ProductsFilterState;
  sales: SalesFilterState;
  quotes: QuotesFilterState;
  udhaar: UdhaarFilterState;
  suppliers: SuppliersFilterState;
  reports: ReportsFilterState;
  activity: ActivityFilterState;
  partyRanges: Record<string, DateRangeValue>;
};

export function defaultProductsFilters(): ProductsFilterState {
  return {
    query: '',
    categoryId: '',
    stock: 'all',
    sort: 'name',
    direction: 'asc',
  };
}

export function defaultSalesFilters(): SalesFilterState {
  return {
    query: '',
    method: '',
    status: '',
    staffId: '',
    deviceId: '',
    sort: 'time',
    direction: 'desc',
    page: 0,
  };
}

export function defaultQuotesFilters(): QuotesFilterState {
  return {
    query: '',
    status: '',
    sort: 'date',
    direction: 'desc',
    page: 0,
  };
}

export function defaultUdhaarFilters(): UdhaarFilterState {
  return {
    query: '',
    filter: 'all',
    sort: 'balance',
    direction: 'desc',
    page: 0,
  };
}

export function defaultSuppliersFilters(): SuppliersFilterState {
  return {
    query: '',
    sort: 'name',
    direction: 'asc',
    page: 0,
  };
}

export function defaultReportsFilters(): ReportsFilterState {
  return {
    tab: 'summary',
    deviceId: '',
  };
}

export function defaultActivityFilters(): ActivityFilterState {
  return {
    from: null,
    to: null,
    action: '',
    staffId: '',
    deviceId: '',
    page: 0,
  };
}

function initialSnapshot(): ListFiltersSnapshot {
  return {
    products: defaultProductsFilters(),
    sales: defaultSalesFilters(),
    quotes: defaultQuotesFilters(),
    udhaar: defaultUdhaarFilters(),
    suppliers: defaultSuppliersFilters(),
    reports: defaultReportsFilters(),
    activity: defaultActivityFilters(),
    partyRanges: {},
  };
}

export type ListFiltersStore = ListFiltersSnapshot & {
  setProducts: (patch: Partial<ProductsFilterState>) => void;
  setSales: (patch: Partial<SalesFilterState>) => void;
  setQuotes: (patch: Partial<QuotesFilterState>) => void;
  setUdhaar: (patch: Partial<UdhaarFilterState>) => void;
  setSuppliers: (patch: Partial<SuppliersFilterState>) => void;
  setReports: (patch: Partial<ReportsFilterState>) => void;
  setActivity: (patch: Partial<ActivityFilterState>) => void;
  setPartyRange: (key: string, range: DateRangeValue) => void;
  reset: () => void;
};

export const useListFilters = create<ListFiltersStore>((set) => ({
  ...initialSnapshot(),
  setProducts: (patch) =>
    set((state) => ({ products: { ...state.products, ...patch } })),
  setSales: (patch) =>
    set((state) => ({ sales: { ...state.sales, ...patch } })),
  setQuotes: (patch) =>
    set((state) => ({ quotes: { ...state.quotes, ...patch } })),
  setUdhaar: (patch) =>
    set((state) => ({ udhaar: { ...state.udhaar, ...patch } })),
  setSuppliers: (patch) =>
    set((state) => ({ suppliers: { ...state.suppliers, ...patch } })),
  setReports: (patch) =>
    set((state) => ({ reports: { ...state.reports, ...patch } })),
  setActivity: (patch) =>
    set((state) => ({ activity: { ...state.activity, ...patch } })),
  setPartyRange: (key, range) =>
    set((state) => ({
      partyRanges: { ...state.partyRanges, [key]: range },
    })),
  reset: () => set(initialSnapshot()),
}));

/** Clear all remembered session filters (called on PIN lock, staff switch, enrol/leave). */
export function resetListFilters(): void {
  useListFilters.getState().reset();
}
