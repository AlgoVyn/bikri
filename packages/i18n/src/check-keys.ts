import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const LOCALE_FILES = ['en', 'ur', 'roman-ur'] as const;

export function flattenKeys(value: unknown, prefix = ''): Map<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      prefix === '' ? 'catalog must be an object' : `bad value at ${prefix}`,
    );
  }
  const flat = new Map<string, string>();
  for (const [key, child] of Object.entries(value)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (typeof child === 'string') {
      flat.set(path, child);
      continue;
    }
    if (child !== null && typeof child === 'object' && !Array.isArray(child)) {
      for (const [nestedKey, nestedValue] of flattenKeys(child, path)) {
        flat.set(nestedKey, nestedValue);
      }
      continue;
    }
    throw new Error(`bad value at ${path}`);
  }
  return flat;
}

const LRI = '\u2066';
const PDI = '\u2069';

const URDU_DIGITS = '\\d\\u0660-\\u0669\\u06F0-\\u06F9';
const URDU_NUMBER = `[${URDU_DIGITS}]+(?:[,\\u066C][${URDU_DIGITS}]+)*`;
const URDU_VALUE = `(?:${URDU_NUMBER}|\\{\\{[^{}]+\\}\\})`;

/**
 * A number range (`3–30`), `W × H` dimension or spaced `/` ratio. U+2013, U+00D7
 * and a spaced slash are bidi-neutral, so in an RTL paragraph "3–30", "38 × 25"
 * and "2 / 5" can reverse unless they sit inside an LRI…PDI isolate (CORE-M2/M5).
 * Urdu digits are included because catalogs may use them.
 */
const URDU_RANGE = new RegExp(`${URDU_VALUE}\\s*[–×-]\\s*${URDU_VALUE}`, 'gu');
const URDU_RATIO = new RegExp(`${URDU_VALUE}\\s+/\\s+${URDU_VALUE}`, 'gu');
const URDU_BIDI_PATTERNS = [URDU_RANGE, URDU_RATIO] as const;

function isolated(text: string, start: number, end: number): boolean {
  let depth = 0;
  for (let i = 0; i < start; i += 1) {
    if (text[i] === LRI) depth += 1;
    else if (text[i] === PDI && depth > 0) depth -= 1;
  }
  if (depth === 0) return false;
  for (let i = end; i < text.length; i += 1) {
    if (text[i] === LRI) depth += 1;
    else if (text[i] === PDI) {
      depth -= 1;
      if (depth === 0) return true;
    }
  }
  return false;
}

/** Keys in a `ur` catalog with a numeric range, dimension or spaced `/` ratio outside a U+2066…U+2069 isolate. */
export function unisolatedNumericRanges(value: unknown): string[] {
  const found = new Set<string>();
  for (const [key, text] of flattenKeys(value)) {
    for (const pattern of URDU_BIDI_PATTERNS) {
      for (const match of text.matchAll(pattern)) {
        if (
          !isolated(
            text,
            match.index ?? 0,
            (match.index ?? 0) + match[0].length,
          )
        )
          found.add(key);
      }
    }
  }
  return [...found].sort();
}

const TITLE_CASE_MINOR = new Set([
  'A',
  'An',
  'And',
  'At',
  'By',
  'For',
  'From',
  'In',
  'Of',
  'On',
  'Or',
  'The',
  'To',
  'With',
]);

/**
 * English title-case labels must not capitalize short articles, prepositions or
 * conjunctions mid-phrase ("Run the Till", "Back to Shops", "Page 1 of 4").
 * Sentence-initial words after `.`, `?`, `!` or `:`, the first/last word, and slash
 * compounds such as `Cash In/Out` are left alone.
 */
export function titleCaseMinorWords(value: unknown): string[] {
  const found = new Set<string>();
  for (const [key, text] of flattenKeys(value)) {
    const words = [...text.matchAll(/[A-Za-z]+/gu)];
    for (let index = 1; index < words.length - 1; index += 1) {
      const match = words[index];
      if (match === undefined) continue;
      const word = match[0];
      if (!TITLE_CASE_MINOR.has(word)) continue;
      const start = match.index ?? 0;
      const end = start + word.length;
      const before = text[start - 1] ?? '';
      const after = text[end] ?? '';
      if (before && /[A-Za-z0-9_-]/u.test(before)) continue;
      if (after && /[A-Za-z0-9_-]/u.test(after)) continue;
      let previous = start - 1;
      while (previous >= 0 && /\s/u.test(text[previous] ?? '')) previous -= 1;
      if (previous < 0) continue;
      const prevChar = text[previous] ?? '';
      if (/[.?!:/]/u.test(prevChar)) continue;
      let next = end;
      while (next < text.length && /\s/u.test(text[next] ?? '')) next += 1;
      if ((text[next] ?? '') === '/') continue;
      found.add(key);
      break;
    }
  }
  return [...found].sort();
}

/**
 * Areas are merged into the active language's single `translation` namespace
 * (`areas.tsx`), so a root key and an area key must never flatten to the same path.
 */
export function crossAreaDuplicates(
  catalogs: Readonly<Record<string, unknown>>,
): string[] {
  const errors: string[] = [];
  const owners = new Map<string, string>();
  for (const [area, value] of Object.entries(catalogs)) {
    let flat: Map<string, string>;
    try {
      flat = flattenKeys(value);
    } catch {
      continue; // compareCatalogs already reports the malformed catalog.
    }
    for (const key of flat.keys()) {
      const owner = owners.get(key);
      if (owner === undefined) owners.set(key, area);
      else errors.push(`duplicate key ${key} in ${owner} and ${area}`);
    }
  }
  return errors.sort();
}

/** Returns a sorted list of problems. Empty means the catalogs match. */
export function compareCatalogs(
  catalogs: Readonly<Record<string, unknown>>,
): string[] {
  const errors: string[] = [];
  const flat = new Map<string, Map<string, string>>();
  for (const [locale, value] of Object.entries(catalogs)) {
    try {
      flat.set(locale, flattenKeys(value));
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'invalid catalog';
      errors.push(`${locale}: ${message}`);
    }
  }
  const union = new Set<string>();
  for (const map of flat.values()) {
    for (const key of map.keys()) {
      union.add(key);
    }
  }
  const locales = [...flat.keys()];
  const reference = flat.get('en');
  const placeholders = (text: string) => {
    const matches = [...text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/gu)];
    if (/[{}]/u.test(text.replace(/\{\{\s*[\w.]+\s*\}\}/gu, ''))) {
      return 'malformed-braces';
    }
    return matches
      .map((match) => match[1])
      .sort()
      .join(',');
  };
  for (const key of [...union].sort()) {
    for (const locale of locales) {
      const map = flat.get(locale);
      if (map === undefined || !map.has(key)) {
        errors.push(`${locale} missing ${key}`);
        continue;
      }
      const text = map.get(key) ?? '';
      if (text.trim() === '') {
        errors.push(`${locale} empty ${key}`);
      }
      const got = placeholders(text);
      if (got === 'malformed-braces') {
        errors.push(`${locale} malformed placeholders ${key}`);
        continue;
      }
      if (reference !== undefined && locale !== 'en') {
        const expected = placeholders(reference.get(key) ?? '');
        // The `en` iteration already reports a malformed reference key once.
        if (expected === 'malformed-braces') continue;
        if (got !== expected)
          errors.push(`${locale} placeholders differ ${key}`);
      }
    }
  }
  return errors.sort();
}

export async function checkLocaleFiles(rootDir: string): Promise<string[]> {
  const errors: string[] = [];
  const perLocale = new Map<string, Record<string, unknown>>();
  for (const locale of LOCALE_FILES) perLocale.set(locale, {});
  // The app catalogs and the operator console's own catalogs (D-112) are checked separately.
  for (const [dir, label] of [
    [rootDir, ''],
    [resolve(rootDir, 'admin'), 'admin/'],
    [resolve(rootDir, 'office'), 'office/'],
    [resolve(rootDir, 'public'), 'public/'],
  ] as const) {
    const area = label === '' ? 'root' : label.slice(0, -1);
    const catalogs: Record<string, unknown> = {};
    for (const locale of LOCALE_FILES) {
      const file = resolve(dir, `${locale}.json`);
      const text = await readFile(file, 'utf8');
      for (const duplicate of duplicateJsonKeys(text)) {
        errors.push(`${label}${locale}: duplicate key ${duplicate}`);
      }
      const parsed: unknown = JSON.parse(text);
      catalogs[locale] = parsed;
      const bucket = perLocale.get(locale);
      if (bucket !== undefined) bucket[area] = parsed;
    }
    errors.push(...compareCatalogs(catalogs).map((e) => `${label}${e}`));
    if (catalogs.en !== undefined) {
      errors.push(
        ...titleCaseMinorWords(catalogs.en).map(
          (key) => `${label}en: capitalized function word ${key}`,
        ),
      );
    }
    if (catalogs.ur !== undefined) {
      errors.push(
        ...unisolatedNumericRanges(catalogs.ur).map(
          (key) => `${label}ur: unisolated numeric range ${key}`,
        ),
      );
    }
  }
  for (const locale of LOCALE_FILES) {
    const areas = perLocale.get(locale);
    if (areas === undefined) continue;
    errors.push(...crossAreaDuplicates(areas).map((e) => `${locale}: ${e}`));
  }
  return errors.sort();
}

/**
 * Finds duplicate object keys in raw JSON. `JSON.parse` keeps only the last one, so a
 * duplicated translation silently disappears from the catalog otherwise.
 */
export function duplicateJsonKeys(text: string): string[] {
  const duplicates: string[] = [];
  const stack: Array<Set<string> | null> = [];
  let inString = false;
  let escaped = false;
  let token = '';
  const checkKey = (value: string, end: number): void => {
    let at = end;
    while (at < text.length && /\s/u.test(text[at] ?? '')) at += 1;
    if (text[at] !== ':') return;
    const keys = stack.at(-1);
    if (!keys) return;
    if (keys.has(value)) duplicates.push(value);
    else keys.add(value);
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (inString) {
      if (escaped) {
        escaped = false;
        token += ch;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        checkKey(token, i + 1);
      } else {
        token += ch;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      token = '';
    } else if (ch === '{') {
      stack.push(new Set<string>());
    } else if (ch === '[') {
      stack.push(null);
    } else if (ch === '}' || ch === ']') {
      stack.pop();
    }
  }
  return duplicates;
}

const entry = process.argv[1];
const ranAsCli =
  entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;

if (ranAsCli) {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const errors = await checkLocaleFiles(rootDir);
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exit(1);
  }
}
