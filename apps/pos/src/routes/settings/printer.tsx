import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/settings/printer')({
  component: lazyRouteComponent(
    () => import('../../settings/PrinterPage.tsx'),
    'PrinterPage',
  ),
});
