import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/stock/count')({
  component: lazyRouteComponent(
    () => import('../../products/StockCount.tsx'),
    'StockCountPage',
  ),
});
