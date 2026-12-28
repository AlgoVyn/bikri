import { useTranslation } from 'react-i18next';
import { buttonPrimary, buttonQuiet } from '../components/classes.ts';
import { DialogFooter } from '../components/DialogFooter.tsx';
import { CheckIcon } from '../components/icons.tsx';
import { Modal } from '../components/Modal.tsx';
import { waNumber } from '../data/printerConfig.ts';

export type SendOption = {
  id: string;
  label: string;
  hint?: string;
  /** A WhatsApp text (reminder), not a downloadable file. */
  textOnly?: boolean;
};

export type SendDelivery = 'whatsapp' | 'download' | 'share';

/**
 * One send surface for receipts, invoices, reminders and statements. The parent owns the
 * document build so this component stays presentational; `onSend` is called from the click
 * so the parent can open the WhatsApp tab synchronously before rendering.
 */
export function SendDialog({
  open,
  onClose,
  title,
  subtitle,
  options,
  selected,
  onSelect,
  phone,
  busy,
  onSend,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  options: readonly SendOption[];
  selected: string;
  onSelect: (id: string) => void;
  phone: string | null;
  busy: boolean;
  onSend: (delivery: SendDelivery) => void;
}) {
  const { t } = useTranslation();
  // A stored number can be a landline or malformed; only offer WhatsApp when
  // wa.me can actually open it. Otherwise the primary action shares/downloads.
  const hasPhone = Boolean(phone && waNumber(phone));
  const selectedOption = options.find((option) => option.id === selected);
  const textOnly = selectedOption?.textOnly === true;
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        // A send in flight cannot be cancelled safely here; keep the sheet open
        // until it resolves so Cancel/Escape do not imply a cancelled delivery.
        if (!next && !busy) onClose();
      }}
      title={title}
      description={subtitle ?? t('ui.send_hint')}
      sheet
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="sr-only">{title}</legend>
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-pressed={selected === option.id}
            aria-label={option.label}
            disabled={busy}
            className={`flex min-h-14 flex-col items-start gap-0.5 rounded-card border p-3 text-start transition-colors disabled:opacity-60 ${
              selected === option.id
                ? 'border-primary bg-primary-subtle text-primary-subtle-ink'
                : 'border-border bg-surface text-text hover:bg-surface-2'
            }`}
            onClick={() => onSelect(option.id)}
          >
            <span className="flex w-full items-center justify-between gap-2 font-medium">
              {option.label}
              {selected === option.id ? (
                <CheckIcon aria-hidden="true" className="size-4 shrink-0" />
              ) : null}
            </span>
            {option.hint ? (
              <span
                className={`text-small ${
                  selected === option.id
                    ? 'text-primary-subtle-ink'
                    : 'text-text-muted'
                }`}
              >
                {option.hint}
              </span>
            ) : null}
          </button>
        ))}
      </fieldset>
      {!hasPhone ? (
        <p className="text-small text-text-muted">{t('ui.send_no_phone')}</p>
      ) : null}
      <DialogFooter>
        <button
          type="button"
          className={buttonQuiet}
          disabled={busy}
          onClick={onClose}
        >
          {t('common.cancel')}
        </button>
        {textOnly ? null : (
          <button
            type="button"
            className={buttonQuiet}
            disabled={busy}
            onClick={() => onSend('download')}
          >
            {t('ui.send_download')}
          </button>
        )}
        <button
          type="button"
          className={buttonPrimary}
          disabled={busy || (textOnly && !hasPhone)}
          aria-busy={busy}
          onClick={() =>
            onSend(textOnly ? 'whatsapp' : hasPhone ? 'whatsapp' : 'share')
          }
        >
          {textOnly || hasPhone ? t('ui.send_whatsapp') : t('ui.send_share')}
        </button>
      </DialogFooter>
    </Modal>
  );
}
