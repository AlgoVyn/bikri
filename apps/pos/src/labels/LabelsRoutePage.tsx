import { useNavigate } from '@tanstack/react-router';
import { lazy, Suspense, useEffect, useState } from 'react';
import { PermissionGate } from '../components/PermissionGate.tsx';
import { AreaStrings } from '../i18n/areas.tsx';
import type { LabelSeed } from './LabelsDialog.tsx';

const LabelsDialog = lazy(() =>
  import('./LabelsDialog.tsx').then((module) => ({
    default: module.LabelsDialog,
  })),
);

type Seed = { rows: LabelSeed[]; returnTo: string };

/** `/labels` opened from a toast (delivery saved); the dialog closes back to the caller. */
export function LabelsRoutePage() {
  return (
    <AreaStrings area="office">
      <PermissionGate anyOf={['catalog.edit', 'purchase.create']}>
        <LabelsRouteContent />
      </PermissionGate>
    </AreaStrings>
  );
}

function LabelsRouteContent() {
  const navigate = useNavigate();
  const [seed, setSeed] = useState<Seed>({ rows: [], returnTo: '/' });
  const [open, setOpen] = useState(true);
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('bikri.label_seed');
      if (!raw) return;
      sessionStorage.removeItem('bikri.label_seed');
      const parsed = JSON.parse(raw) as Partial<Seed>;
      if (Array.isArray(parsed.rows))
        setSeed({
          rows: parsed.rows.filter(
            (row): row is LabelSeed =>
              typeof row.productId === 'string' &&
              typeof row.copies === 'number',
          ),
          returnTo:
            typeof parsed.returnTo === 'string' &&
            parsed.returnTo.startsWith('/') &&
            !parsed.returnTo.startsWith('//')
              ? parsed.returnTo
              : '/',
        });
    } catch {
      // Ignore a malformed seed; the dialog still opens empty.
    }
  }, []);
  const close = () => {
    setOpen(false);
    // In-app navigation keeps the unlocked PIN session; a full reload locked the till.
    void navigate({ to: seed.returnTo });
  };
  return (
    <div className="p-4">
      <Suspense fallback={null}>
        <LabelsDialog
          open={open}
          onOpenChange={(next) => {
            if (!next) close();
          }}
          initial={seed.rows}
        />
      </Suspense>
    </div>
  );
}
