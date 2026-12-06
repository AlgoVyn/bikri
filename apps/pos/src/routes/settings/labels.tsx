import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/labels')({
  component: lazyRouteComponent(
    () => import('../../settings/LabelsPage.tsx'),
    'LabelsPage',
  ),
});
