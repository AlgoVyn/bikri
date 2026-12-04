/**
 * System printing fallback (06 §5.3): the receipt HTML goes into a hidden iframe and its
 * window prints it, so the till page itself is never printed. Works with any printer that has
 * an OS driver; cannot kick the drawer.
 */
import { fitPageCss } from '@bikri/printer';

export type SystemPrintResult =
  | { ok: true }
  | { ok: false; code: 'NO_PRINT' | 'TIMEOUT' };

const LOAD_TIMEOUT_MS = 8000;
/** `fonts.ready` can wait forever for a face the iframe never receives. */
const FONT_TIMEOUT_MS = 2000;
/** A broken image must not stop the print dialog. */
const IMAGE_TIMEOUT_MS = 2000;
/** Safety net for browsers that never fire afterprint (the dialog is already gone). */
const CLEANUP_TIMEOUT_MS = 60_000;

/** Wait for the iframe fonts, but never longer than FONT_TIMEOUT_MS. */
function fontsReady(doc: Document): Promise<void> {
  const ready = doc.fonts?.ready;
  if (!ready) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, FONT_TIMEOUT_MS);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    ready.then(done, done);
  });
}

/** Wait for the iframe's images (A4 previews) but never longer than IMAGE_TIMEOUT_MS. */
async function imagesReady(doc: Document): Promise<void> {
  const pending = Array.from(doc.images).filter((image) => !image.complete);
  if (pending.length === 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, IMAGE_TIMEOUT_MS);
    let left = pending.length;
    const done = () => {
      left -= 1;
      if (left > 0) return;
      clearTimeout(timer);
      resolve();
    };
    for (const image of pending) {
      image.addEventListener('load', done, { once: true });
      image.addEventListener('error', done, { once: true });
    }
  });
}

/* Copying @font-face rules is a CSSOM scan of every stylesheet; the rules do not
   change while the app runs, so do it once per document. */
const fontFaceCache = new WeakMap<Document, string>();

function fontFaceCss(doc: Document): string {
  const cached = fontFaceCache.get(doc);
  if (cached !== undefined) return cached;
  const rules: string[] = [];
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules))
        if (rule instanceof CSSFontFaceRule) rules.push(rule.cssText);
    } catch {
      // Cross-origin stylesheets cannot be inspected; the OS fallback still applies.
    }
  }
  const css = rules.join('\n');
  fontFaceCache.set(doc, css);
  return css;
}

export async function printHtmlViaSystem(
  html: string,
  widthMm: 58 | 80 | 210,
  doc: Document = document,
  printWindow: (win: Window) => void = (win) => win.print(),
  onCleanup?: () => void,
): Promise<SystemPrintResult> {
  const frame = doc.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('data-testid', 'system-print-frame');
  frame.tabIndex = -1;
  Object.assign(frame.style, {
    position: 'fixed',
    right: '0',
    bottom: '0',
    width: '0',
    height: '0',
    border: '0',
    visibility: 'hidden',
  });
  const loaded = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), LOAD_TIMEOUT_MS);
    frame.addEventListener(
      'load',
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      { once: true },
    );
  });
  frame.srcdoc = html;
  doc.body.append(frame);
  let printed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    if (!(await loaded)) return { ok: false, code: 'TIMEOUT' };
    const win = frame.contentWindow;
    if (win === null || typeof win.print !== 'function') {
      return { ok: false, code: 'NO_PRINT' };
    }
    // @font-face rules do not cross into a srcdoc iframe; copy them before waiting.
    const fontRules = fontFaceCss(doc);
    if (fontRules !== '') {
      const fontStyle = win.document.createElement('style');
      fontStyle.textContent = fontRules;
      win.document.head.append(fontStyle);
    }
    // Noto Naskh Arabic UI / JetBrains Mono must be ready before the driver rasterises.
    await fontsReady(win.document);
    // The A4 page is one image; printing before it decodes can produce a blank sheet.
    await imagesReady(win.document);
    // Receipts get a page as long as their content (06 §5.3 / D-087); A4 pages
    // carry their own @page rule in the document.
    if (widthMm !== 210) {
      const style = win.document.createElement('style');
      style.textContent = fitPageCss(
        widthMm,
        win.document.documentElement.scrollHeight,
      );
      win.document.head.append(style);
    }
    // Safari/Firefox/mobile may show the dialog asynchronously; removing the
    // frame immediately cancels it. Keep it until afterprint (or a safe fallback).
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      frame.remove();
      onCleanup?.();
    };
    win.addEventListener('afterprint', cleanup, { once: true });
    timer = setTimeout(cleanup, CLEANUP_TIMEOUT_MS);
    win.focus();
    printWindow(win); // the default blocks until the dialog closes in Chromium
    printed = true;
    return { ok: true };
  } finally {
    if (!printed) {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      frame.remove();
      onCleanup?.();
    }
  }
}
