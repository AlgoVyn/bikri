import { waLink } from '../data/printerConfig.ts';
import { downloadBlob } from '../lib/download.ts';
import { safeFilename } from '../lib/filename.ts';
import { shareImage } from './shareImage.ts';
import { closeShareWindow, navigateShareWindow } from './shareWindow.ts';

export type SendDelivery = 'whatsapp' | 'download' | 'share';
export type SendResult = 'whatsapp' | 'shared' | 'downloaded' | 'cancelled';

/** Toast for a finished send; null means the user dismissed the share sheet. */
export function sendResultMessage(
  result: SendResult,
): 'ui.send_attach' | 'ui.send_shared' | 'ui.send_saved' | null {
  if (result === 'cancelled') return null;
  if (result === 'whatsapp') return 'ui.send_attach';
  if (result === 'shared') return 'ui.send_shared';
  return 'ui.send_saved';
}

/**
 * Delivers one already-built file. WhatsApp needs the blank tab opened synchronously by the
 * caller before the document is rendered; `win` is that tab.
 */
export async function deliverFile({
  blob,
  filename,
  title,
  phone,
  delivery,
  win,
}: {
  blob: Blob;
  filename: string;
  title: string;
  phone: string | null;
  delivery: SendDelivery;
  win: Window | null;
}): Promise<SendResult> {
  const name = safeFilename(filename);
  if (delivery === 'whatsapp' && phone) {
    // The customer receives the rendered receipt/invoice file only; the chat is opened
    // without a duplicate text summary, and the toast tells the cashier to attach it.
    const link = waLink(phone);
    if (link && win) {
      downloadBlob(name, blob);
      if (navigateShareWindow(win, link)) return 'whatsapp';
      throw new Error('share blocked');
    }
  }
  if (delivery === 'share') {
    const file = new File([blob], name, { type: blob.type });
    try {
      const result = await shareImage(file, { title });
      return result === 'shared' ? 'shared' : 'downloaded';
    } catch (err) {
      // The user dismissed the OS share sheet; this is not a document failure.
      if ((err as Error).name === 'AbortError') return 'cancelled';
      throw err;
    }
  }
  closeShareWindow(win);
  downloadBlob(name, blob);
  return 'downloaded';
}
