import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/display')({
  component: lazyRouteComponent(
    () => import('../../settings/DisplayPage.tsx'),
    'DisplayPage',
  ),
});
