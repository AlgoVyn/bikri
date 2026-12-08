/** Canvas font stacks that contain shaping fonts for Urdu/Arabic labels. */
export const LATIN_FONT = 'Inter, sans-serif';
/**
 * Urdu first, then Inter: the @font-face unicode-ranges in styles/fonts.css split
 * Arabic from Latin, so Urdu glyphs shape from Noto while Latin names, digits and
 * amounts get Inter instead of a serif fallback.
 */
export const URDU_FONT =
  "'Noto Naskh Arabic UI', Inter, 'Noto Naskh Arabic', sans-serif";

/** Latin-only font shorthand; used for pure LTR runs inside an Urdu document. */
export function latinCanvasFont(weight: number | 'bold', px: number): string {
  return `${weight === 'bold' ? 700 : weight} ${px}px ${LATIN_FONT}`;
}

/**
 * Replaces the family of a canvas font shorthand with {@link LATIN_FONT}, keeping
 * the weight and size (e.g. inside an Urdu document's LTR phone/date value).
 */
export function latinFontFace(font: string): string {
  const match = /^(\s*(?:\d+\s+)?\d+px)\s+.+$/u.exec(font);
  return match ? `${match[1]} ${LATIN_FONT}` : font;
}

export function canvasFont(
  lang: string | undefined,
  weight: number | 'bold',
  px: number,
): string {
  return `${weight === 'bold' ? 700 : weight} ${px}px ${
    lang === 'ur' ? URDU_FONT : LATIN_FONT
  }`;
}

/** Canvas has no font-loading API; wait for the same fonts the DOM uses. */
export async function prepareCanvasFonts(
  lang: string | undefined,
): Promise<void> {
  if (lang !== 'ur' || typeof document === 'undefined') return;
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (!fonts) return;
  await Promise.all([
    fonts.load(`400 24px ${URDU_FONT}`, 'ب'),
    fonts.load(`700 24px ${URDU_FONT}`, 'ب'),
    fonts.load(`400 24px ${LATIN_FONT}`, 'Rs 0'),
    fonts.load(`700 24px ${LATIN_FONT}`, 'Rs 0'),
  ]);
}
