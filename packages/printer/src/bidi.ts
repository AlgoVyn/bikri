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
const LTR_RUN = /[+(]?[A-Za-z0-9][A-Za-z0-9 .,:/+()#&'@%-]*/gu;

function trimRunEnd(match: string): string {
  let end = match.length;
  while (end > 0) {
    const char = match[end - 1] ?? '';
    if (/[A-Za-z0-9)%]/u.test(char)) break;
    end -= 1;
  }
  return match.slice(0, end);
}

function leadingParenBalanced(run: string): boolean {
  let depth = 0;
  for (const char of run) {
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return true;
    }
  }
  return false;
}

function parenBalance(run: string): number {
  let depth = 0;
  for (const char of run) {
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
  }
  return depth;
}

/**
 * Wraps every maximal Latin/digit run in an LTR isolate so an RTL paragraph does
 * not reorder phones, dates, percentages or amounts. Trailing spaces/punctuation
 * and unmatched parentheses stay outside the isolate; pure-RTL strings are
 * returned unchanged.
 */
export function isolateLtrRuns(value: string): string {
  if (!hasRtlScript(value)) return value;
  return value.replace(LTR_RUN, (match) => {
    let run = trimRunEnd(match);
    if (run.length === 0) return match;
    const suffix = match.slice(run.length);
    let prefix = '';
    if (run.startsWith('(') && !leadingParenBalanced(run)) {
      prefix = '(';
      run = run.slice(1);
    }
    let trimmedSuffix = '';
    while (run.endsWith(')') && parenBalance(run) < 0) {
      const withoutParen = run.slice(0, -1);
      const nextRun = trimRunEnd(withoutParen);
      trimmedSuffix = `${withoutParen.slice(nextRun.length)})${trimmedSuffix}`;
      run = nextRun;
    }
    if (run.length === 0) return match;
    return `${prefix}${LRI}${run}${PDI}${trimmedSuffix}${suffix}`;
  });
}
