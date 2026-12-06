import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/products/')({
  component: lazyRouteComponent(
    () => import('../../products/ProductWorkspace.tsx'),
    'ProductWorkspace',
  ),
});
