import { downloadBlob } from '../lib/download.ts';

export type ShareImageResult = 'shared' | 'downloaded';

/**
 * Hands a PNG to the platform share sheet when it accepts files, and downloads
 * it otherwise. `deliverFile` treats a dismissed share sheet (`AbortError`) as a cancel.
 */
export async function shareImage(
  file: File,
  options: { title?: string; text?: string } = {},
): Promise<ShareImageResult> {
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file], ...options });
    return 'shared';
  }
  downloadBlob(file.name, file);
  return 'downloaded';
}
