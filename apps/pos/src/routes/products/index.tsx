import { createFileRoute } from '@tanstack/react-router';
import type { StockFilter } from '../../data/catalog.ts';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

const STOCK_FILTERS: StockFilter[] = ['all', 'low', 'out', 'untracked'];

const ProductWorkspaceLazy = lazyRouteComponent(
  () => import('../../products/ProductWorkspace.tsx'),
  'ProductWorkspace',
);

const ProductsIndexRoute = Object.assign(
  function ProductsIndexRoute() {
    const { stock } = Route.useSearch();
    return <ProductWorkspaceLazy initialStock={stock} />;
  },
  { preload: ProductWorkspaceLazy.preload },
);

export const Route = createFileRoute('/products/')({
  validateSearch: (
    search: Record<string, unknown>,
  ): { stock?: StockFilter } => ({
    stock:
      typeof search.stock === 'string' &&
      STOCK_FILTERS.includes(search.stock as StockFilter)
        ? (search.stock as StockFilter)
        : undefined,
  }),
  component: ProductsIndexRoute,
});
