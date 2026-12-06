import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/cashiers')({
  component: lazyRouteComponent(
    () => import('../../settings/StaffSettingsPage.tsx'),
    'StaffSettingsPage',
  ),
});
