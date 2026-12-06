import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/backup')({
  component: lazyRouteComponent(
    () => import('../../settings/BackupPage.tsx'),
    'BackupPage',
  ),
});
