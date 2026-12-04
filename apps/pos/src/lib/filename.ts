/**
 * One download/share filename rule for every generated document. Party names are
 * user input, so path separators, Windows-reserved characters and control bytes
 * must never reach `a.download` or `File`.
 */
export function safeFilename(filename: string, fallback = 'document'): string {
  const cleaned = filename
    .normalize('NFKC')
    .replace(/[\p{Cc}<>:"/\\|?*]+/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^\.+|\.+$/gu, '');
  const capped = cleaned.slice(0, 120).trim();
  return capped.length > 0 ? capped : fallback;
}
