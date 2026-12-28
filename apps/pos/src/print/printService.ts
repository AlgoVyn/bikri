/**
 * Print service (06 §9): takes queued print jobs oldest first, builds the receipt, sends it with
 * the device's transport and records done / failed. A failed print never touches the sale.
 */

import { newId } from '@bikri/core';
import type { BikriDb, PrintJob } from '@bikri/db';
import {
  type Block,
  buildTestPrint,
  encodeEscPos,
  type RasterRenderer,
  type RasterSource,
  renderReceiptHtml,
  scaleToFitColor,
} from '@bikri/printer';
import { deviceInfo } from '../data/localTenant.ts';
import { shopLogoBitmap } from '../data/logoBitmap.ts';
import {
  type PrinterKv,
  printerKind,
  resolveReceiptLanguage,
} from '../data/printerConfig.ts';
import { logDrawerOpen, receiptPaper } from '../data/receipt.ts';
import { ReadOnlyError } from '../data/write.ts';
import { isReadOnly } from '../sync/status.ts';
import {
  type AgentClient,
  type AgentHealth,
  type AgentJob,
  type AgentPrintRequest,
  AgentRequestError,
  httpAgentClient,
} from './agent.ts';
import { prepareRasterFonts } from './canvasRaster.ts';
import { A4_WIDTH } from './paginate.ts';
import { canvasBlob, renderReceiptCanvas } from './receiptImage.ts';
import { printHtmlViaSystem, type SystemPrintResult } from './systemPrint.ts';
import {
  errorCode,
  findSerial,
  findUsb,
  PrintError,
  type PrintErrorCode,
  type SerialLike,
  sendSerial,
  sendUsb,
  type UsbLike,
} from './transports.ts';

export { errorCode, printHtmlViaSystem };

export type PrintDeps = {
  usb: UsbLike | null;
  serial: SerialLike | null;
  /** Local print agent (docs/14-print-agent.md). */
  agent?: AgentClient;
  renderer?: RasterRenderer;
  system?: (html: string, widthMm: 58 | 80 | 210) => Promise<SystemPrintResult>;
  timeoutMs?: number;
  /** Logo as a data URL for system printing. */
  logoUrl?: (logo: RasterSource) => string | null;
};

export async function readPrinter(db: BikriDb): Promise<PrinterKv | null> {
  return ((await db.kv.get('printer'))?.value ?? null) as PrinterKv | null;
}

async function readLogo(db: BikriDb): Promise<RasterSource | null> {
  return shopLogoBitmap(db);
}

async function receiptLanguage(db: BikriDb): Promise<'ur' | 'en'> {
  const shop = await db.shop.get('shop');
  return resolveReceiptLanguage(
    typeof shop?.receipt_language === 'string'
      ? shop.receipt_language
      : undefined,
  );
}

/** ESC/POS bytes for blocks on this printer (06 §3). */
export function encodeFor(
  blocks: Block[],
  printer: PrinterKv,
  options: {
    logo: RasterSource | null;
    renderer?: RasterRenderer;
    language?: 'ur' | 'en';
    rasterText?: boolean;
  },
): Uint8Array {
  const paper = receiptPaper(printer);
  return encodeEscPos(blocks, {
    charsPerLine: paper.charsPerLine,
    dots: paper.dots,
    leftMarginDots: paper.leftMarginDots,
    sendWidth: paper.sendWidth,
    itemLayout: paper.itemLayout,
    cut: printer.cut ?? 'partial',
    drawerPin: printer.drawer_pin ?? 2,
    logo: printer.print_logo === false ? null : options.logo,
    renderer: options.renderer,
    language: options.language ?? 'en',
    raster: printer.raster !== false,
    rasterText: options.rasterText,
  });
}

/** Sends blocks to the printer: bytes over USB / Serial, or HTML through the system dialog. */
export type PrintBlockOptions = {
  /** Limit the logo to this fraction of the print width. Default 0.4 (the receipt size). */
  logoWidthPct?: number;
  /** Maximum logo height in dots. Default 80. */
  logoMaxHeight?: number;
  /** Already-read shop logo, to avoid a second IndexedDB bitmap read per job. */
  logo?: RasterSource | null;
  /** Already-resolved receipt language, to avoid a second shop row read per job. */
  language?: 'ur' | 'en';
};

export async function printBlocks(
  db: BikriDb,
  blocks: Block[],
  printer: PrinterKv | null,
  deps: PrintDeps,
  copies = 1,
  languageOverride?: 'en' | 'ur',
  jobId?: string,
  options: PrintBlockOptions = {},
): Promise<void> {
  if (!printer?.transport) throw new PrintError('NO_PRINTER');
  // A4 documents use the browser/OS print dialog, not the ESC/POS queue.
  if (printer.kind === 'a4') throw new PrintError('UNSUPPORTED');
  const paper = receiptPaper(printer);
  const logoMaxHeight = options.logoMaxHeight ?? 80;
  // A drawer kick is 5 bytes and needs no logo, shop read or font load.
  const drawerOnly = blocks.every((block) => block.t === 'drawer');
  const storedLogo = drawerOnly
    ? null
    : options.logo !== undefined
      ? options.logo
      : await readLogo(db);
  // Statements need a smaller mark than a sale receipt. Pre-scale the bitmap so
  // every transport (raw ESC/POS, agent PNG, system HTML) gets the same size.
  const logo =
    storedLogo && options.logoWidthPct !== undefined
      ? scaleToFitColor(
          storedLogo,
          Math.max(
            1,
            Math.round(
              paper.dots * Math.min(1, Math.max(0.1, options.logoWidthPct)),
            ),
          ),
          logoMaxHeight,
        )
      : storedLogo;
  if (printer.transport === 'agent' && printer.agent?.mode === 'driver') {
    const canvas = await renderReceiptCanvas(blocks, {
      dots: paper.dots,
      paperDots: paper.paperDots,
      charsPerLine: paper.charsPerLine,
      itemLayout: paper.itemLayout,
      logo: printer.print_logo === false ? null : logo,
      padding: 0,
    });
    let png = '';
    let widthDots = 0;
    try {
      widthDots = canvas.width;
      const blob = await canvasBlob(canvas, 'image/png');
      png = toBase64(new Uint8Array(await blob.arrayBuffer()));
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (!png) throw new PrintError('FAILED', 'receipt image is empty');
    await sendAgentJob(
      printer,
      {
        mode: 'driver',
        encoding: 'png',
        data: png,
        copies: Math.min(3, Math.max(1, copies)),
        paperMm: paper.paperMm,
        widthDots,
      },
      deps,
      jobId,
    );
    return;
  }
  if (printer.transport === 'agent' && printer.agent?.mode !== 'raw')
    throw new PrintError('NO_PRINTER');
  if (printer.transport === 'system') {
    // Pre-scale to the thermal dot cap and also pass logoMaxHeightMm so the HTML
    // renderer gets the same physical width and height cap as ESC/POS.
    const systemLogo =
      logo && printer.print_logo !== false
        ? scaleToFitColor(
            logo,
            Math.max(
              1,
              Math.round(
                paper.dots *
                  Math.min(1, Math.max(0.1, options.logoWidthPct ?? 0.4)),
              ),
            ),
            logoMaxHeight,
          )
        : null;
    const printableMm = paper.printMm === 58 ? 48 : 72;
    const html = renderReceiptHtml(blocks, {
      widthMm: paper.printMm,
      charsPerLine: paper.charsPerLine,
      itemLayout: paper.itemLayout,
      logoUrl: systemLogo ? (deps.logoUrl?.(systemLogo) ?? null) : null,
      logoWidthPct: options.logoWidthPct,
      logoMaxHeightMm: (logoMaxHeight / paper.dots) * printableMm,
    });
    const system = deps.system ?? printHtmlViaSystem;
    for (let i = 0; i < copies; i += 1) {
      const result = await system(html, paper.printMm);
      if (!result.ok)
        throw new PrintError(
          result.code === 'TIMEOUT' ? 'TIMEOUT' : 'UNSUPPORTED',
        );
    }
    return;
  }
  const language =
    languageOverride ??
    options.language ??
    (drawerOnly ? 'en' : await receiptLanguage(db));
  // Canvas raster lines need Inter (and Noto Naskh only when text is Urdu) loaded
  // before drawing; default raster text means English ESC/POS receipts need Inter too.
  // Web Serial defaults to text mode for throughput; full raster is opt-in.
  const rasterText = rasterTextFor(printer);
  if (
    !drawerOnly &&
    (language === 'ur' ||
      (printer.raster !== false && rasterText) ||
      blocksNeedRaster(blocks))
  )
    await prepareRasterFonts(
      undefined,
      language === 'ur' || blocksNeedRaster(blocks),
    );
  // A drawer kick belongs to the sale/refund action, not to every copy of its
  // receipt. Encode the body without drawer blocks and append one kick after all
  // copies (the command is harmless if no drawer is attached).
  const drawer = blocks.some((block) => block.t === 'drawer');
  const body = blocks.filter((block) => block.t !== 'drawer');
  const encode = (items: Block[]): Uint8Array =>
    items.length === 0
      ? new Uint8Array(0)
      : encodeFor(items, printer, {
          logo,
          renderer: deps.renderer,
          language,
          rasterText,
        });
  if (printer.transport === 'agent') {
    const copyCount = Math.min(3, Math.max(1, copies));
    const drawerBytes = drawer
      ? encodeFor([{ t: 'drawer' }], printer, {
          logo: null,
          renderer: deps.renderer,
          language,
          rasterText,
        })
      : null;
    if (drawerBytes !== null && copyCount > 1) {
      // Agent duplicates the body itself; append the drawer as its own final job so
      // a multi-copy cash sale never concatenates 2-3 raster copies on the main thread.
      if (body.length > 0) {
        await sendAgentJob(
          printer,
          {
            mode: 'raw',
            encoding: 'escpos',
            data: toBase64(encode(body)),
            copies: copyCount,
            paperMm: paper.paperMm,
            widthDots: paper.dots,
          },
          deps,
          jobId,
        );
      }
      await sendAgentJob(
        printer,
        {
          mode: 'raw',
          encoding: 'escpos',
          data: toBase64(drawerBytes),
          copies: 1,
          paperMm: paper.paperMm,
          widthDots: paper.dots,
        },
        deps,
        jobId ? `${jobId}-drawer` : undefined,
      );
      return;
    }
    const items: Block[] = [...body];
    if (drawerBytes !== null) items.push({ t: 'drawer' });
    await sendAgentJob(
      printer,
      {
        mode: 'raw',
        encoding: 'escpos',
        data: toBase64(encode(items)),
        copies: drawerBytes !== null ? 1 : copyCount,
        paperMm: paper.paperMm,
        widthDots: paper.dots,
      },
      deps,
      jobId,
    );
    return;
  }
  const one = encode(body);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < copies; i += 1) parts.push(one);
  if (drawer)
    parts.push(
      encodeFor([{ t: 'drawer' }], printer, {
        logo: null,
        renderer: deps.renderer,
        language,
        rasterText,
      }),
    );
  let bytes: Uint8Array;
  if (parts.length === 1) {
    bytes = parts[0] as Uint8Array;
  } else {
    let total = 0;
    for (const part of parts) total += part.length;
    bytes = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length;
    }
  }
  const timeout = deps.timeoutMs;
  if (printer.transport === 'usb') {
    const device = await findUsb(deps.usb, printer.usb);
    if (!device)
      throw new PrintError(deps.usb ? 'DISCONNECTED' : 'UNSUPPORTED');
    // transports.sendUsb scales the default deadline for long transfers.
    await sendUsb(device, bytes, timeout);
    return;
  }
  const port = await findSerial(deps.serial, printer.serial);
  if (!port) throw new PrintError(deps.serial ? 'DISCONNECTED' : 'UNSUPPORTED');
  await sendSerial(
    port,
    bytes,
    {
      baudRate: printer.serial?.baudRate ?? 9600,
      flowControl: printer.serial?.flowControl ?? 'none',
    },
    timeout,
  );
}

/**
 * A4 pages through the local print agent. Each page is one driver-mode PNG job
 * at 210 mm; the agent maps it onto the OS queue's A4 media.
 */
export type A4AgentPrintOptions = {
  /** Stable preview id: page N keeps the same agent job id across retries. */
  jobId?: string;
  /** First page to send; earlier pages already printed in this preview. */
  startPage?: number;
  signal?: AbortSignal;
  /** Called after each page is spooled, with its zero-based page index. */
  onPage?: (index: number) => void;
  /** Capability verified by the dialog for this job; a direct caller probes instead. */
  agentHealth?: AgentHealth;
};

function printAbortError(): Error {
  const error = new Error('print cancelled');
  error.name = 'AbortError';
  return error;
}

const MAX_AGENT_BATCH_PAGES = 12;
const MAX_AGENT_BATCH_BYTES = 4 * 1024 * 1024;

export async function printA4PagesWithAgent(
  printer: PrinterKv,
  pages: readonly Blob[],
  deps: PrintDeps,
  options: A4AgentPrintOptions = {},
): Promise<void> {
  if (printer.transport !== 'agent' || printer.agent?.mode !== 'driver')
    throw new PrintError('NO_PRINTER');
  const start = Math.max(0, options.startPage ?? 0);
  if (start >= pages.length) return;
  const config = printer.agent;
  const client = deps.agent ?? httpAgentClient;
  const remainingCount = pages.length - start;
  let supportsMultiPage = false;
  if (options.agentHealth !== undefined) {
    supportsMultiPage = options.agentHealth.multiPage === true;
  } else if (remainingCount > 1) {
    const health = await client
      .health(config.url, options.signal)
      .catch(() => null);
    supportsMultiPage = health?.multiPage === true;
  }

  if (!supportsMultiPage) {
    for (let index = start; index < pages.length; index += 1) {
      if (options.signal?.aborted) throw printAbortError();
      const png = toBase64(
        new Uint8Array(await (pages[index] as Blob).arrayBuffer()),
      );
      if (!png) throw new PrintError('FAILED', 'A4 page is empty');
      await sendAgentJob(
        printer,
        {
          mode: 'driver',
          encoding: 'png',
          data: png,
          copies: 1,
          paperMm: 210,
          widthDots: A4_WIDTH,
        },
        deps,
        options.jobId ? `${options.jobId}-p${index + 1}` : undefined,
        options.signal,
      );
      options.onPage?.(index);
    }
    return;
  }

  let batch: string[] = [];
  let batchBytes = 0;
  let batchStart = start;

  const flushBatch = async (): Promise<void> => {
    if (batch.length === 0) return;
    if (options.signal?.aborted) throw printAbortError();
    // Key each submission by its immutable absolute page range, never by the mutable
    // batch counter. A retry resumes at the first unconfirmed page and must present the
    // same id for the same range so the agent can deduplicate an accepted lost response.
    const endPage = batchStart + batch.length;
    const jobSuffix =
      batch.length === 1
        ? `-p${batchStart + 1}`
        : `-p${batchStart + 1}-${endPage}`;
    const payload: AgentPayload =
      batch.length === 1
        ? {
            mode: 'driver',
            encoding: 'png',
            data: batch[0] as string,
            copies: 1,
            paperMm: 210,
            widthDots: A4_WIDTH,
          }
        : {
            mode: 'driver',
            encoding: 'png',
            pages: batch,
            copies: 1,
            paperMm: 210,
            widthDots: A4_WIDTH,
          };
    await sendAgentJob(
      printer,
      payload,
      deps,
      options.jobId ? `${options.jobId}${jobSuffix}` : undefined,
      options.signal,
    );
    for (let idx = batchStart; idx < batchStart + batch.length; idx += 1) {
      options.onPage?.(idx);
    }
    batchStart += batch.length;
    batch = [];
    batchBytes = 0;
  };

  for (let index = start; index < pages.length; index += 1) {
    if (options.signal?.aborted) throw printAbortError();
    const png = toBase64(
      new Uint8Array(await (pages[index] as Blob).arrayBuffer()),
    );
    if (!png) throw new PrintError('FAILED', 'A4 page is empty');
    if (
      batch.length > 0 &&
      (batch.length >= MAX_AGENT_BATCH_PAGES ||
        batchBytes + png.length > MAX_AGENT_BATCH_BYTES)
    ) {
      await flushBatch();
    }
    batch.push(png);
    batchBytes += png.length;
  }
  await flushBatch();
}

type AgentPayload = Omit<AgentPrintRequest, 'jobId' | 'printer'>;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(printAbortError());
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      reject(printAbortError());
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Raster text only when the transport can carry the larger payload promptly. */
function rasterTextFor(printer: PrinterKv): boolean {
  if (printer.transport !== 'serial') return true;
  return printer.serial_raster_text === true;
}

/** Non-ASCII names/notes always need the canvas renderer, even in text fallback. */
function hasNonAscii(value: string): boolean {
  for (const char of value) if ((char.codePointAt(0) ?? 0) > 0x7f) return true;
  return false;
}

/**
 * Whether any printed string contains non-ASCII text. Scanning string fields
 * avoids JSON-serialising the block list (and any binary payload a caller
 * happens to pass) just to look for Unicode text.
 */
export function blocksNeedRaster(blocks: Block[]): boolean {
  for (const block of blocks) {
    for (const value of Object.values(block)) {
      if (typeof value === 'string' && hasNonAscii(value)) return true;
    }
  }
  return false;
}

/** Browser-safe base64 for potentially large ESC/POS buffers. */
function toBase64(bytes: Uint8Array): string {
  // Modern runtimes expose Uint8Array#toBase64 natively; use it when available and
  // keep the chunked fallback for older browsers.
  const native = (
    bytes as Uint8Array & { toBase64?: (options?: unknown) => string }
  ).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function sendAgentJob(
  printer: PrinterKv,
  payload: AgentPayload,
  deps: PrintDeps,
  jobId?: string,
  signal?: AbortSignal,
): Promise<void> {
  const config = printer.agent;
  if (!config) throw new PrintError('NO_PRINTER');
  const client = deps.agent ?? httpAgentClient;
  const request: AgentPrintRequest = {
    ...payload,
    jobId: jobId ?? newId(),
    printer: config.printerName,
  };
  if (signal?.aborted) throw printAbortError();
  let job: AgentJob;
  try {
    job = await client.print(config.url, config.token, request, signal);
  } catch (err) {
    if (signal?.aborted) throw printAbortError();
    throw mapAgentError(err);
  }
  const defaultTimeout = payload.mode === 'driver' ? 120_000 : 30_000;
  const deadline = Date.now() + (deps.timeoutMs ?? defaultTimeout);
  let wait = 100;
  while (
    job.status !== 'done' &&
    job.status !== 'failed' &&
    job.status !== 'canceled'
  ) {
    if (signal?.aborted) throw printAbortError();
    if (Date.now() >= deadline) throw new PrintError('TIMEOUT');
    await sleep(wait, signal);
    wait = Math.min(wait * 2, 2_000);
    if (signal?.aborted) throw printAbortError();
    try {
      job = await client.job(config.url, config.token, job.jobId, signal);
    } catch (err) {
      if (signal?.aborted) throw printAbortError();
      throw mapAgentError(err);
    }
  }
  if (job.status === 'failed')
    throw new PrintError(agentErrorCode(job.error), job.detail);
  if (job.status === 'canceled')
    throw new PrintError('FAILED', 'print job canceled');
}

function agentErrorCode(code: string | undefined): PrintErrorCode {
  switch (code) {
    case 'PAPER_OUT':
      return 'PAPER_OUT';
    case 'PRINTER_OFFLINE':
      return 'DISCONNECTED';
    case 'RAW_UNSUPPORTED':
      return 'UNSUPPORTED';
    case 'UNKNOWN_PRINTER':
      return 'NO_PRINTER';
    case 'UNAUTHORIZED':
    case 'PAIRING_CODE':
      return 'AGENT_AUTH';
    case 'TIMEOUT':
      return 'TIMEOUT';
    default:
      return 'FAILED';
  }
}

function mapAgentError(err: unknown): PrintError {
  if (err instanceof PrintError) return err;
  if (err instanceof AgentRequestError) {
    if (err.code === 'UNAVAILABLE') return new PrintError('DISCONNECTED');
    if (err.status === 401) return new PrintError('AGENT_AUTH');
    return new PrintError(agentErrorCode(err.code));
  }
  return new PrintError('DISCONNECTED', (err as Error)?.message);
}

export type { PrintErrorCode };

/** Runs one job: printing → done, or failed with a code. */
export async function runJob(
  db: BikriDb,
  job: PrintJob,
  deps: PrintDeps,
  preloadedPrinter?: PrinterKv | null,
): Promise<PrintJob> {
  // `claimNextJob` already wrote `printing`; writing it again was a second IDB
  // transaction on every job. A direct caller with a queued job still gets the mark.
  if (job.status !== 'printing')
    await db.print_jobs.update(job.id, {
      status: 'printing',
      error: undefined,
      started_at: Date.now(),
    });
  try {
    const printer =
      preloadedPrinter !== undefined ? preloadedPrinter : await readPrinter(db);
    if (!printer?.transport) throw new PrintError('NO_PRINTER');
    const { jobReceipt } = await import('./receiptFiles.ts');
    const r = await jobReceipt(db, job, printer);
    if (!r) throw new PrintError('FAILED', 'nothing to print');
    await printBlocks(
      db,
      r.blocks,
      r.printer ?? printer,
      deps,
      Math.min(3, Math.max(1, printer.copies ?? 1)),
      r.language,
      job.id,
      { logo: r.logo, language: r.language },
    );
    const completedVia =
      printer.transport === 'system' ? 'system_dialog' : 'printer';
    await db.print_jobs.update(job.id, {
      status: 'done',
      completed_via: completedVia,
    });
    return {
      ...job,
      status: 'done',
      completed_via: completedVia,
      error: undefined,
    };
  } catch (err) {
    const error = errorCode(err);
    await db.print_jobs.update(job.id, { status: 'failed', error });
    return { ...job, status: 'failed', error };
  }
}

/** Atomically claims the oldest queued job. IndexedDB serialises this across tabs. */
async function claimNextJob(db: BikriDb): Promise<PrintJob | null> {
  return db.transaction('rw', db.print_jobs, async () => {
    // A broken printer can leave thousands of queued jobs. `sortBy` would load and
    // sort all of them on every claim; the compound index gives the oldest directly.
    const next = await db.print_jobs
      .where('[status+created_at]')
      .between(['queued', 0], ['queued', Number.MAX_SAFE_INTEGER])
      .first();
    if (!next) return null;
    const started_at = Date.now();
    await db.print_jobs.update(next.id, {
      status: 'printing',
      error: undefined,
      started_at,
    });
    return { ...next, status: 'printing', error: undefined, started_at };
  });
}

const running = new WeakMap<BikriDb, Promise<void>>();

/**
 * Prints every queued job, oldest first, one at a time per database. Without a set-up printer
 * jobs stay queued (the receipt is printed once a printer exists, or reprinted later).
 */
export function processQueue(
  db: BikriDb,
  deps: PrintDeps,
  onResult?: (job: PrintJob) => void,
): Promise<void> {
  const current = running.get(db);
  if (current) return current;
  const run = (async () => {
    try {
      for (;;) {
        const printer = await readPrinter(db);
        if (!printer?.transport) return;
        // Thermal jobs stay queued while the till is on an A4 profile. Claiming
        // them here would fail every receipt with UNSUPPORTED and lose the queue.
        if (printerKind(printer) === 'a4') return;
        const next = await claimNextJob(db);
        if (!next) return;
        // Not `onResult?.(await runJob(…))`: optional calls skip evaluating their arguments.
        const result = await runJob(db, next, deps, printer);
        onResult?.(result);
      }
    } finally {
      running.delete(db);
    }
  })();
  running.set(db, run);
  return run;
}

/** Test page (06 §4.3) at the draft settings, before they are saved. */
export async function printTestPage(
  db: BikriDb,
  printer: PrinterKv,
  deps: PrintDeps,
  options: { drawer?: boolean } = {},
): Promise<void> {
  const paper = receiptPaper(printer);
  const drawer = options.drawer ?? printer.drawer !== false;
  await printBlocks(
    db,
    buildTestPrint({
      charsPerLine: paper.charsPerLine,
      printLogo: printer.print_logo !== false,
      drawer,
    }),
    printer,
    deps,
    1,
    'en',
  );
}

/** F9 / Settings "Open drawer" (06 §7): drawer kick only; system printing cannot do it. */
export async function kickDrawer(
  db: BikriDb,
  printer: PrinterKv | null,
  deps: PrintDeps,
): Promise<void> {
  if (printer?.transport === 'system') throw new PrintError('UNSUPPORTED');
  if (printer?.transport === 'agent' && printer.agent?.mode !== 'raw')
    throw new PrintError('UNSUPPORTED');
  await printBlocks(db, [{ t: 'drawer' }], printer, deps);
}

/** Kick the drawer and write the `drawer_open` audit row (F9, Settings → Open drawer). */
export async function openDrawer(
  db: BikriDb,
  deps: PrintDeps,
  staffId: string | null,
): Promise<void> {
  if (
    (await isReadOnly(db)) ||
    (await db.kv.get('device_kind'))?.value === 'support'
  )
    throw new ReadOnlyError();
  await kickDrawer(db, await readPrinter(db), deps);
  const device = await deviceInfo(db);
  await logDrawerOpen(db, { device_id: device?.id ?? '', staff_id: staffId });
}
