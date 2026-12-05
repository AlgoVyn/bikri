/**
 * One download/share filename rule for every generated document. Party names are
 * user input, so path separators, Windows-reserved characters and control bytes
 * must never reach `a.download` or `File`.
 */
export function safeFilename(filename: string, fallback = 'document'): string {
  const normalized = filename
    .normalize('NFKC')
    .replace(/[\p{Cc}<>:"/\\|?*]+/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim();
  // Keep a short extension even when the stem is longer than the cap; losing `.pdf`
  // makes Android/Windows/WhatsApp refuse to open a valid statement.
  const extension = /(\.[a-z0-9]{1,8})$/iu.exec(normalized)?.[1] ?? '';
  const stem = (extension ? normalized.slice(0, -extension.length) : normalized)
    .replace(/^\.+|\.+$/gu, '')
    .trim();
  const cap = Math.max(1, 120 - extension.length);
  // Cap by code point so a UTF-16 surrogate pair is never split; re-trim dots and
  // spaces exposed by the cut (a trailing dot is invalid on Windows).
  const capped = Array.from(stem)
    .slice(0, cap)
    .join('')
    .trim()
    .replace(/[.\s]+$/gu, '');
  const result = `${capped}${extension}`;
  return capped.length > 0 && result.length > 0 ? result : fallback;
}
