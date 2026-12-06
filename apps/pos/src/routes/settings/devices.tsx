import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/devices')({
  component: lazyRouteComponent(
    () => import('../../settings/DevicesPage.tsx'),
    'DevicesPage',
  ),
});
