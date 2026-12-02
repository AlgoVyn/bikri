import { lazy, Suspense } from 'react';
import { usePriceCheck } from './priceCheckStore.ts';

const PriceCheck = lazy(() =>
  import('./PriceCheck.tsx').then((module) => ({
    default: module.PriceCheck,
  })),
);

/**
 * The price-check dialog imports `Modal` (Radix) and the catalogue graph. Mount it only
 * after Ctrl+Shift+P / the command palette opens it, so the shell chunk stays lean.
 */
export function PriceCheckGate() {
  const open = usePriceCheck((state) => state.open);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <PriceCheck />
    </Suspense>
  );
}
