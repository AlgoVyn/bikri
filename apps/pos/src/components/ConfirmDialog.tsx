import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonDanger, buttonQuiet } from './classes.ts';

const overlayClass = 'bikri-overlay fixed inset-0 z-40 bg-scrim';
const contentClass =
  'bikri-dialog fixed inset-0 z-50 m-auto flex h-fit max-h-[calc(100%-2rem)] w-[min(28rem,calc(100%-2rem))] flex-col gap-4 rounded-modal border border-divider bg-surface p-4 text-text shadow-modal';

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  body,
  confirmLabel,
  cancelLabel,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  body?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const clickedRef = useRef(false);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!open) return;
    clickedRef.current = false;
    setConfirming(false);
  }, [open]);
  const titleText = title ?? t('ui.confirm_title');
  const bodyText = body ?? t('ui.confirm_body');
  const confirmText = confirmLabel ?? t('ui.confirm_action');
  const cancelText = cancelLabel ?? t('common.cancel');

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={overlayClass} />
        <Dialog.Content
          aria-modal="true"
          className={contentClass}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelRef.current?.focus();
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.target === confirmRef.current) {
              return;
            }
            event.preventDefault();
          }}
        >
          <Dialog.Title className="text-title font-semibold">
            {titleText}
          </Dialog.Title>
          <Dialog.Description className="overflow-y-auto break-words">
            {bodyText}
          </Dialog.Description>
          <div className="flex flex-wrap justify-end gap-2">
            <Dialog.Close asChild>
              <button ref={cancelRef} type="button" className={buttonQuiet}>
                {cancelText}
              </button>
            </Dialog.Close>
            <button
              ref={confirmRef}
              type="button"
              className={buttonDanger}
              disabled={confirming}
              onClick={() => {
                // Reject a second click before React can re-render `disabled`.
                if (clickedRef.current) return;
                clickedRef.current = true;
                setConfirming(true);
                onConfirm();
                onOpenChange(false);
              }}
            >
              {confirmText}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
