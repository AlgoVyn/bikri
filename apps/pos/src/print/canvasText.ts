const LRI = '\u2066';
const PDI = '\u2069';

/**
 * True when the string contains Arabic-script letters (including Urdu, Arabic
 * presentation forms and the Arabic supplement blocks).
 */
export function hasRtlScript(value: string): boolean {
  return /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u.test(value);
}

/** A maximal Latin/digit run: optional +/( , a letter/digit, then inner chars. */
const LTR_RUN = /[+(]?[A-Za-z0-9][A-Za-z0-9 .,:/+()#&'@-]*/gu;

function trimRunEnd(match: string): string {
  let end = match.length;
  while (end > 0) {
    const char = match[end - 1] ?? '';
    if (/[A-Za-z0-9)]/u.test(char)) break;
    end -= 1;
  }
  return match.slice(0, end);
}

/**
 * Wraps every maximal Latin/digit run in an LTR isolate so an RTL paragraph does
 * not reorder phones, dates or amounts. Trailing spaces/punctuation stay outside
 * the isolate; pure-RTL strings are returned unchanged.
 */
export function isolateLtrRuns(value: string): string {
  if (!hasRtlScript(value)) return value;
  return value.replace(LTR_RUN, (match) => {
    const run = trimRunEnd(match);
    if (run.length === 0) return match;
    return `${LRI}${run}${PDI}${match.slice(run.length)}`;
  });
}

/** Balanced isolate count (never leave an LRI without its PDI). */
function balanceIsolates(value: string): string {
  let open = 0;
  for (const char of value) {
    if (char === LRI) open += 1;
    else if (char === PDI && open > 0) open -= 1;
  }
  return open > 0 ? `${value}${PDI.repeat(open)}` : value;
}

/** Truncate canvas text with an ellipsis so it fits `maxWidth`. */
export function fitText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  if (maxWidth <= 0 || text.length === 0) return '…';
  let lo = 0;
  let hi = text.length;
  let best = '…';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (mid === 0) {
      lo = 1;
      continue;
    }
    const candidate = `${balanceIsolates(text.slice(0, mid).trimEnd())}…`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export type BidiText = {
  text: string;
  direction: CanvasDirection;
  /** True when the value has no RTL script and can use the Latin canvas font. */
  latin: boolean;
};

/**
 * Chooses how one canvas value is laid out. A pure Latin/number/phone/date value
 * in an Urdu paragraph is laid out LTR (in the Latin face); a value that contains
 * Arabic script stays RTL with its Latin/digit runs isolated. `textAlign`
 * left/right are physical in this code base, so alignment stays put.
 */
export function bidiText(value: string, rtl: boolean): BidiText {
  if (!rtl) return { text: value, direction: 'ltr', latin: true };
  if (!hasRtlScript(value))
    return { text: value, direction: 'ltr', latin: true };
  return { text: isolateLtrRuns(value), direction: 'rtl', latin: false };
}

/** Greedy word wrap for a short footer note; the last line is ellipsized. */
export function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 3,
): string[] {
  const words = text.trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0 || maxLines < 1) return [];
  const lines: string[] = [];
  let line = '';
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? '';
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || line === '') {
      line = candidate;
      continue;
    }
    lines.push(fitText(ctx, line, maxWidth));
    line = word;
    if (lines.length === maxLines - 1) {
      const rest = [line, ...words.slice(index + 1)].join(' ');
      lines.push(fitText(ctx, rest, maxWidth));
      return lines;
    }
  }
  if (line) lines.push(fitText(ctx, line, maxWidth));
  return lines;
}
