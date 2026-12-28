import { newId } from '@bikri/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonPrimary, buttonQuiet } from '../components/classes.ts';
import { DialogFooter } from '../components/DialogFooter.tsx';
import { Modal } from '../components/Modal.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import {
  type AgentHealth,
  agentCompatible,
  agentSupportsA4,
  httpAgentClient,
} from './agent.ts';
import type { PrintDeps } from './printService.ts';
import { SendDialog } from './SendDialog.tsx';
import {
  deliverFile,
  type SendDelivery,
  sendResultMessage,
} from './sendFile.ts';
import { closeShareWindow, openShareWindow } from './shareWindow.ts';
import { errorCode, PrintError } from './transports.ts';

export type A4PrintLabels = {
  title: string;
  description: string;
  print: string;
  close: string;
  preparing: string;
  error: string;
  retry: string;
  pages: (count: number) => string;
  share: string;
};

export type A4ShareSpec = {
  build: () => Promise<Blob>;
  filename: string;
  title: string;
  phone: string | null;
  optionLabel: string;
  optionHint?: string;
};

/** Keeps one object URL per A4 page and revokes them when replaced/closed. */
export function useA4Preview() {
  const [items, setItems] = useState<{ blob: Blob; url: string }[]>([]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(
    () => () => {
      for (const item of itemsRef.current) URL.revokeObjectURL(item.url);
    },
    [],
  );
  const set = (blobs: readonly Blob[] | null) => {
    for (const item of itemsRef.current) URL.revokeObjectURL(item.url);
    const next = (blobs ?? []).map((blob) => ({
      blob,
      url: URL.createObjectURL(blob),
    }));
    // Update the ref before React commits: a close/unmount that runs before the
    // next render must still revoke these URLs.
    itemsRef.current = next;
    setItems(next);
  };
  return {
    urls: items.map((item) => item.url),
    blobs: items.map((item) => item.blob),
    set,
  };
}

export type A4PreviewPrintOptions = {
  /** Stable preview id: page N keeps the same agent job id across retries. */
  jobId?: string;
  /** First page to send; earlier pages already printed in this preview. */
  startPage?: number;
  signal?: AbortSignal;
  /** Called after each page is spooled, with its zero-based page index. */
  onPage?: (index: number) => void;
  deps?: PrintDeps;
};

export async function printA4Preview(
  blobs: readonly Blob[],
  urls: readonly string[],
  options: A4PreviewPrintOptions = {},
): Promise<void> {
  const [
    { a4PrintHtml },
    { browserPrintDeps },
    { printA4PagesWithAgent, printHtmlViaSystem, readPrinter },
  ] = await Promise.all([
    import('./a4Document.ts'),
    import('./printDeps.ts'),
    import('./printService.ts'),
  ]);
  const printer = await readPrinter(getDb());
  const deps = options.deps ?? browserPrintDeps();
  const start = Math.max(0, options.startPage ?? 0);
  if (printer?.kind === 'a4' && printer.transport === 'agent') {
    const config = printer.agent;
    // An older thermal-only or unpaired agent would reject the 210 mm job.
    // Probe it, but only fall back to the OS dialog before any page has been
    // spooled: a mid-job failure must surface so Retry resumes at printed.current
    // instead of reprinting page 1 on a possibly different printer.
    if (config?.mode === 'driver') {
      let agentReady = false;
      let probeError: unknown = null;
      let health: AgentHealth | null = null;
      try {
        health = await (deps.agent ?? httpAgentClient).health(
          config.url,
          options.signal,
        );
        agentReady =
          health.paired === true &&
          agentCompatible(health) &&
          agentSupportsA4(health);
      } catch (err) {
        probeError = err;
      }
      if (agentReady && health !== null) {
        await printA4PagesWithAgent(printer, blobs, deps, {
          jobId: options.jobId,
          startPage: options.startPage,
          signal: options.signal,
          onPage: options.onPage,
          agentHealth: health,
        });
        return;
      }
      if (options.signal?.aborted)
        throw new DOMException('print cancelled', 'AbortError');
      if (start > 0) {
        throw new PrintError(probeError ? 'DISCONNECTED' : 'UNSUPPORTED');
      }
    }
  }
  if (options.signal?.aborted)
    throw new DOMException('print cancelled', 'AbortError');
  if (start >= urls.length) return;
  // The preview owns its object URLs and revokes them as soon as the dialog
  // closes. The print iframe keeps its own URLs alive until `afterprint`; sharing
  // the preview URLs would revoke them while the browser is still spooling.
  const printUrls = blobs.slice(start).map((blob) => URL.createObjectURL(blob));
  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    for (const url of printUrls) URL.revokeObjectURL(url);
  };
  try {
    const result = await printHtmlViaSystem(
      a4PrintHtml(printUrls),
      210,
      undefined,
      undefined,
      revoke,
    );
    if (!result.ok)
      throw new PrintError(
        result.code === 'TIMEOUT' ? 'TIMEOUT' : 'UNSUPPORTED',
      );
  } catch (err) {
    revoke();
    throw err;
  }
}

/** Preview/confirm before the browser's A4 print dialog. */
export function A4PrintDialog({
  open,
  onClose,
  labels,
  subtitle,
  previewUrls,
  loading,
  error,
  printing,
  sharing,
  onPrint,
  onRetry,
  onShare,
}: {
  open: boolean;
  onClose: () => void;
  labels: A4PrintLabels;
  subtitle?: string;
  previewUrls: readonly string[];
  loading: boolean;
  error: string | null;
  printing: boolean;
  sharing?: boolean;
  onPrint: () => void;
  onRetry?: () => void;
  onShare?: () => void;
}) {
  const { t } = useTranslation();
  const [zoomed, setZoomed] = useState(false);
  const PAGE_WINDOW = 10;
  const [prevUrls, setPrevUrls] = useState(previewUrls);
  const [visibleCount, setVisibleCount] = useState(PAGE_WINDOW);
  if (prevUrls !== previewUrls) {
    setPrevUrls(previewUrls);
    setVisibleCount(PAGE_WINDOW);
  }
  const visibleUrls =
    previewUrls.length > visibleCount
      ? previewUrls.slice(0, visibleCount)
      : previewUrls;
  const remaining = previewUrls.length - visibleUrls.length;
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        // A share in flight cannot be cancelled; its send sheet owns the close.
        if (!next && !sharing) {
          setZoomed(false);
          onClose();
        }
      }}
      title={labels.title}
      description={labels.description}
      wide
    >
      {subtitle ? (
        <p className="text-small text-text-muted">{subtitle}</p>
      ) : null}
      {previewUrls.length > 1 ? (
        <p className="text-small text-text-muted">
          {labels.pages(previewUrls.length)}
        </p>
      ) : null}
      {previewUrls.length > 0 && !loading && !error ? (
        <button
          type="button"
          className={`${buttonQuiet} self-start`}
          aria-pressed={zoomed}
          onClick={() => setZoomed((value) => !value)}
        >
          {zoomed ? t('ui.a4_fit_page') : t('ui.a4_zoom_page')}
        </button>
      ) : null}
      <section
        tabIndex={zoomed ? 0 : undefined}
        aria-label={labels.title}
        className={`flex max-h-[62vh] min-h-48 flex-col gap-3 overflow-auto rounded-card border border-divider bg-surface-2 p-3 ${zoomed ? 'items-start' : 'items-center'}`}
        onScroll={(event) => {
          if (remaining <= 0) return;
          const el = event.currentTarget;
          if (el.scrollTop + el.clientHeight >= el.scrollHeight - 400) {
            setVisibleCount((count) =>
              Math.min(previewUrls.length, count + PAGE_WINDOW),
            );
          }
        }}
      >
        {loading ? (
          <p className="py-10 text-small text-text-muted">{labels.preparing}</p>
        ) : error ? (
          <p role="alert" className="py-10 text-small text-danger">
            {error}
          </p>
        ) : visibleUrls.length > 0 ? (
          <>
            {visibleUrls.map((url, index) => (
              <img
                key={url}
                src={url}
                loading="lazy"
                decoding="async"
                alt={
                  index === 0 ? labels.title : `${labels.title} · ${index + 1}`
                }
                className={`shrink-0 border border-divider bg-surface shadow-card ${zoomed ? 'w-[800px] max-w-none' : 'w-auto max-w-full sm:max-w-[440px]'}`}
              />
            ))}
            {remaining > 0 ? (
              <button
                type="button"
                className={buttonQuiet}
                onClick={() =>
                  setVisibleCount((count) =>
                    Math.min(previewUrls.length, count + PAGE_WINDOW),
                  )
                }
              >
                {labels.pages(remaining)}
              </button>
            ) : null}
          </>
        ) : null}
      </section>
      <DialogFooter>
        {error && onRetry ? (
          <button type="button" className={buttonQuiet} onClick={onRetry}>
            {labels.retry}
          </button>
        ) : null}
        {onShare ? (
          <button
            type="button"
            className={buttonQuiet}
            disabled={loading || printing || sharing}
            aria-busy={sharing}
            onClick={onShare}
          >
            {labels.share}
          </button>
        ) : null}
        <button
          type="button"
          className={buttonQuiet}
          disabled={sharing}
          onClick={() => {
            setZoomed(false);
            onClose();
          }}
        >
          {labels.close}
        </button>
        <button
          type="button"
          className={buttonPrimary}
          disabled={previewUrls.length === 0 || loading || printing || sharing}
          aria-busy={printing}
          onClick={onPrint}
        >
          {labels.print}
        </button>
      </DialogFooter>
    </Modal>
  );
}

/** One A4 preview/print flow shared by bills, quotations, refunds and statements. */
export function useA4PrintAction({
  build,
  onError,
  title,
  share,
  onClose: afterClose,
}: {
  build: () => Promise<Blob | readonly Blob[] | null>;
  onError: (message: string) => void;
  /** Document-specific dialog title; defaults to the A4 invoice title. */
  title?: string;
  /** Optional PDF share sheet shown beside the print preview. */
  share?: A4ShareSpec;
  /** Runs after the preview closes (e.g. a return page navigates away). */
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const preview = useA4Preview();
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const printed = useRef(0);
  const jobId = useRef('');
  const labels: A4PrintLabels = {
    title: title ?? t('ui.a4_title'),
    description: t('ui.a4_description'),
    print: t('ui.a4_print'),
    close: t('common.close'),
    preparing: t('ui.a4_preparing'),
    error: t('ui.a4_error'),
    retry: t('common.retry'),
    pages: (count) => t('ui.preview_pages', { count }),
    share: t('ui.send'),
  };
  const close = () => {
    request.current += 1;
    controller.current?.abort();
    controller.current = null;
    printed.current = 0;
    jobId.current = '';
    setOpen(false);
    setLoading(false);
    setPrinting(false);
    setSharing(false);
    setSendOpen(false);
    setError(null);
    preview.set(null);
    afterClose?.();
  };
  useEffect(
    () => () => {
      // A build that resolves after unmount must not create untracked URLs.
      request.current += 1;
      controller.current?.abort();
    },
    [],
  );
  const start = async () => {
    const token = request.current + 1;
    request.current = token;
    controller.current?.abort();
    controller.current = null;
    printed.current = 0;
    jobId.current = newId();
    setOpen(true);
    setLoading(true);
    setError(null);
    setPrinting(false);
    preview.set(null);
    try {
      const blob = await build();
      if (request.current !== token) return;
      if (!blob) {
        setError(labels.error);
        return;
      }
      preview.set(blob instanceof Blob ? [blob] : [...blob]);
    } catch {
      if (request.current === token) setError(labels.error);
    } finally {
      if (request.current === token) setLoading(false);
    }
  };
  const send = async (delivery: SendDelivery) => {
    if (!share || sharing) return;
    const win = delivery === 'whatsapp' ? openShareWindow() : null;
    setSharing(true);
    try {
      let blob: Blob;
      try {
        if (preview.blobs.length === 0) throw new Error('no preview');
        const { imagePagesToPdfBlob } = await import('./a4Document.ts');
        blob = await imagePagesToPdfBlob(preview.blobs, 210);
      } catch {
        // Environments without image decoding fall back to a fresh document render.
        blob = await share.build();
      }
      const result = await deliverFile({
        blob,
        filename: share.filename,
        title: share.title,
        phone: share.phone,
        delivery,
        win,
      });
      setSendOpen(false);
      setSharing(false);
      const message = sendResultMessage(result);
      if (message) toast.push(t(message), 'info');
    } catch {
      closeShareWindow(win);
      setSharing(false);
      toast.push(t('ui.send_failed'), 'error');
    }
  };
  const print = async () => {
    if (preview.urls.length === 0 || printing) return;
    const current = new AbortController();
    controller.current = current;
    setPrinting(true);
    try {
      await printA4Preview(preview.blobs, preview.urls, {
        jobId: jobId.current,
        startPage: printed.current,
        signal: current.signal,
        onPage: (index) => {
          // Ignore a late page from a preview that was closed or restarted.
          if (controller.current !== current) return;
          printed.current = Math.max(printed.current, index + 1);
        },
      });
      // The preview may have been closed while the system dialog was open.
      if (current.signal.aborted) return;
      close();
    } catch (err) {
      // Closing the preview aborts the remaining agent pages; it is not a
      // print failure and needs no toast.
      if (current.signal.aborted) return;
      onError(t(`print.err_${errorCode(err)}`));
      setPrinting(false);
    } finally {
      if (controller.current === current) controller.current = null;
    }
  };
  const dialog = (
    <>
      <A4PrintDialog
        open={open}
        onClose={close}
        labels={labels}
        previewUrls={preview.urls}
        loading={loading}
        error={error}
        printing={printing}
        sharing={sharing}
        onPrint={() => void print()}
        onRetry={() => void start()}
        onShare={share ? () => setSendOpen(true) : undefined}
      />
      {share ? (
        <SendDialog
          open={sendOpen}
          onClose={() => setSendOpen(false)}
          title={t('ui.send')}
          subtitle={share.title}
          options={[
            {
              id: 'document',
              label: share.optionLabel,
              hint: share.optionHint,
            },
          ]}
          selected="document"
          onSelect={() => undefined}
          phone={share.phone}
          busy={sharing}
          onSend={(delivery) => void send(delivery)}
        />
      ) : null}
    </>
  );
  return { start, dialog, open, printing };
}
