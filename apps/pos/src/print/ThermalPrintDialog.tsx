import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonPrimary, buttonQuiet } from '../components/classes.ts';
import { DialogFooter } from '../components/DialogFooter.tsx';
import { Modal } from '../components/Modal.tsx';
import { errorCode } from './printService.ts';

export type ThermalPrintLabels = {
  title: string;
  description: string;
  print: string;
  close: string;
  preparing: string;
  error: string;
  retry: string;
};

export function ThermalPrintDialog({
  open,
  onClose,
  labels,
  subtitle,
  previewUrl,
  loading,
  error,
  printing,
  onPrint,
  onRetry,
}: {
  open: boolean;
  onClose: () => void;
  labels: ThermalPrintLabels;
  subtitle?: string;
  previewUrl: string | null;
  loading: boolean;
  error: string | null;
  printing: boolean;
  onPrint: () => void;
  onRetry?: () => void;
}) {
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={labels.title}
      description={labels.description}
    >
      {subtitle ? (
        <p className="text-small text-text-muted">{subtitle}</p>
      ) : null}
      <div className="flex max-h-[68vh] min-h-48 items-start justify-center overflow-y-auto rounded-card border border-divider bg-surface-2 p-3">
        {loading ? (
          <p className="py-10 text-small text-text-muted">{labels.preparing}</p>
        ) : error ? (
          <p role="alert" className="py-10 text-small text-danger">
            {error}
          </p>
        ) : previewUrl ? (
          <img
            data-testid="thermal-preview"
            src={previewUrl}
            alt={labels.title}
            className="mx-auto w-auto max-w-full border border-divider bg-surface shadow-card sm:max-w-[340px]"
          />
        ) : null}
      </div>
      <DialogFooter>
        {error && onRetry ? (
          <button type="button" className={buttonQuiet} onClick={onRetry}>
            {labels.retry}
          </button>
        ) : null}
        <button type="button" className={buttonQuiet} onClick={onClose}>
          {labels.close}
        </button>
        <button
          type="button"
          data-testid="thermal-preview-print"
          className={buttonPrimary}
          disabled={!previewUrl || loading || printing}
          aria-busy={printing}
          onClick={onPrint}
        >
          {labels.print}
        </button>
      </DialogFooter>
    </Modal>
  );
}

/** One thermal receipt preview/print flow shared by bills, quotes, refunds and statements. */
export function useThermalPrintAction({
  build,
  onPrint: printReceipt,
  onError,
  title,
  subtitle,
  onClose: afterClose,
}: {
  build: () => Promise<Blob | null>;
  onPrint: () => Promise<void>;
  onError: (message: string) => void;
  /** Document-specific title; defaults to the generic print preview. */
  title?: string;
  subtitle?: string;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const previewRef = useRef<string | null>(null);
  previewRef.current = previewUrl;
  const request = useRef(0);
  const labels: ThermalPrintLabels = {
    title: title ?? t('ui.thermal_preview'),
    description: t('ui.thermal_preview_hint'),
    print: t('ui.print'),
    close: t('common.close'),
    preparing: t('ui.thermal_preparing'),
    error: t('ui.thermal_error'),
    retry: t('common.retry'),
  };
  const clearPreview = () => {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    previewRef.current = null;
    setPreviewUrl(null);
  };
  const close = () => {
    request.current += 1;
    clearPreview();
    setOpen(false);
    setLoading(false);
    setPrinting(false);
    setError(null);
    afterClose?.();
  };
  useEffect(
    () => () => {
      // A build that resolves after unmount must not create an untracked URL.
      request.current += 1;
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    },
    [],
  );
  const start = async () => {
    const token = request.current + 1;
    request.current = token;
    clearPreview();
    setOpen(true);
    setLoading(true);
    setError(null);
    setPrinting(false);
    try {
      const blob = await build();
      if (request.current !== token) return;
      if (!blob) {
        setError(labels.error);
        return;
      }
      const url = URL.createObjectURL(blob);
      // Track the URL before React commits so an immediate close still revokes it.
      previewRef.current = url;
      setPreviewUrl(url);
    } catch {
      if (request.current === token) setError(labels.error);
    } finally {
      if (request.current === token) setLoading(false);
    }
  };
  const print = async () => {
    if (!previewUrl || printing) return;
    const token = request.current;
    setPrinting(true);
    try {
      await printReceipt();
      if (request.current !== token) return;
      close();
    } catch (err) {
      if (request.current !== token) return;
      onError(t(`print.err_${errorCode(err)}`));
      setPrinting(false);
    }
  };
  const dialog = (
    <ThermalPrintDialog
      open={open}
      onClose={close}
      labels={labels}
      subtitle={subtitle}
      previewUrl={previewUrl}
      loading={loading}
      error={error}
      printing={printing}
      onPrint={() => void print()}
      onRetry={() => void start()}
    />
  );
  return { start, dialog, open, printing };
}
