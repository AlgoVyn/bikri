import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/activity')({
  component: lazyRouteComponent(
    () => import('../../settings/ActivityPage.tsx'),
    'ActivityPage',
  ),
});
