import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/products/prices')({
  component: lazyRouteComponent(
    () => import('../../products/PricesPage.tsx'),
    'PricesPage',
  ),
});
