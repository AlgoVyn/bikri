import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/about')({
  component: lazyRouteComponent(
    () => import('../../settings/AboutPage.tsx'),
    'AboutPage',
  ),
});
