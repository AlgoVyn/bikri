import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../lib/lazyRouteComponent.ts';

export const Route = createFileRoute('/sell')({
  component: lazyRouteComponent(
    () => import('../sell/SellPage.tsx'),
    'SellPage',
  ),
});
