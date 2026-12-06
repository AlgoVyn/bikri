import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/shop')({
  component: lazyRouteComponent(
    () => import('../../settings/ShopSettingsPage.tsx'),
    'ShopSettingsPage',
  ),
});
