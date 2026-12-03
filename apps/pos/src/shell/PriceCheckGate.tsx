import { lazy, Suspense, useEffect, useState } from 'react';
import { usePriceCheck } from './priceCheckStore.ts';

const PriceCheck = lazy(() =>
  import('./PriceCheck.tsx').then((module) => ({
    default: module.PriceCheck,
  })),
);

/**
 * The price-check dialog imports `Modal` (Radix) and the catalogue graph. Mount it only
 * after Ctrl+Shift+P / the command palette opens it, so the shell chunk stays lean.
 * Once opened it stays mounted so Radix can run its close transition and restore focus.
 */
export function PriceCheckGate() {
  const open = usePriceCheck((state) => state.open);
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);
  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <PriceCheck />
    </Suspense>
  );
}
