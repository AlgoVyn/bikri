import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/sync')({
  component: lazyRouteComponent(
    () => import('../../settings/SyncPage.tsx'),
    'SyncPage',
  ),
});
