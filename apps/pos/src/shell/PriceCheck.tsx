import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from '../components/Modal.tsx';
import { usePriceCheck } from './priceCheckStore.ts';

type PriceCheckBodyComponent =
  typeof import('./PriceCheckBody.tsx')['PriceCheckBody'];

/**
 * The card, catalogue search and bundle recipe pull the catalogue/report graph. Keep
 * that out of the shell chunk; a shop that never presses Ctrl+Shift+P never downloads it.
 * Keep the resolved component in state: React.lazy suspends even after the module is in
 * memory, which made the dialog pop from title-only to full height on first open.
 */
export function PriceCheck() {
  const open = usePriceCheck((s) => s.open);
  const setOpen = usePriceCheck((s) => s.setOpen);
  const { t } = useTranslation();
  const [Body, setBody] = useState<PriceCheckBodyComponent | null>(null);

  // Load the body before opening. Radix focuses the first field on open; if the body
  // arrived afterwards, its input would lose that focus.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void import('./PriceCheckBody.tsx')
      .then((module) => {
        if (alive) setBody(() => module.PriceCheckBody);
      })
      .catch(() => {
        if (alive) setOpen(false);
      });
    return () => {
      alive = false;
    };
  }, [open, setOpen]);

  return (
    <Modal
      open={open && Body !== null}
      onOpenChange={setOpen}
      title={t('pricecheck.title')}
      wide
    >
      <div className="min-h-40">
        {Body ? <Body onClose={() => setOpen(false)} /> : null}
      </div>
    </Modal>
  );
}
