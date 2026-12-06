import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/')({
  component: lazyRouteComponent(
    () => import('../../settings/SettingsHomePage.tsx'),
    'SettingsHomePage',
  ),
});
