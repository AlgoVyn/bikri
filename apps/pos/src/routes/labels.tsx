import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/labels')({
  component: lazyRouteComponent(
    () => import('../labels/LabelsRoutePage.tsx'),
    'LabelsRoutePage',
  ),
});
