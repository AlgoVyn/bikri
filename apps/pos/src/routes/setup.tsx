import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/setup')({
  component: lazyRouteComponent(
    () => import('../setup/SetupWizard.tsx'),
    'SetupWizard',
  ),
});
