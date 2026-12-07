/** Cycle-free area catalog cache shared by `i18n.ts` and `areas.tsx` (`L2`). */
import {
  type CatalogArea,
  type LocaleCode,
  loadAreaCatalog,
} from '@bikri/i18n';
import i18n from 'i18next';

export const loaded = new Set<string>();
/** Several components can mount the same area at once; download its catalog once. */
export const inFlight = new Map<string, Promise<Record<string, unknown>>>();
/** Areas currently mounted by a page; a language switch preloads them before changing. */
export const activeAreas = new Map<CatalogArea, number>();

export function canonicalLanguage(language: string): LocaleCode {
  if (language === 'ur') return 'ur';
  if (language === 'roman-ur' || language === 'roman-UR') return 'roman-ur';
  return 'en';
}

/** i18next canonicalises `roman-ur` to `roman-UR`; keep both keys so lookups work. */
export function languageKeys(locale: LocaleCode): string[] {
  return locale === 'roman-ur' ? ['roman-ur', 'roman-UR'] : [locale];
}

export async function loadArea(
  area: CatalogArea,
  lang: LocaleCode,
): Promise<void> {
  const id = `${area}:${lang}`;
  if (loaded.has(id)) return;
  let pending = inFlight.get(id);
  if (pending === undefined) {
    pending = loadAreaCatalog(area, lang);
    inFlight.set(id, pending);
  }
  try {
    const bundle = await pending;
    for (const key of languageKeys(lang)) {
      i18n.addResourceBundle(key, 'translation', bundle, true, false);
    }
    loaded.add(id);
  } finally {
    if (inFlight.get(id) === pending) inFlight.delete(id);
  }
}

/** Loads one area and registers its strings (used for idle warm-up). */
export async function preloadArea(
  area: CatalogArea,
  locale: LocaleCode,
): Promise<void> {
  await loadArea(area, canonicalLanguage(locale));
}

/** Loads every area a mounted page uses before the language changes. */
export async function ensureLoadedAreas(locale: LocaleCode): Promise<void> {
  if (activeAreas.size === 0) return;
  const lang = canonicalLanguage(locale);
  // One failed area must not reject before the others (including the cached office
  // chunk) finish; each area shows its own retry state.
  await Promise.allSettled(
    [...activeAreas.keys()].map((area) => loadArea(area, lang)),
  );
}
