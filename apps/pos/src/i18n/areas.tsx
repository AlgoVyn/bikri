/** Strings of a lazily loaded feature area (D-112), merged into the active language on demand. */
import {
  type CatalogArea,
  type LocaleCode,
  loadAreaCatalog,
} from '@bikri/i18n';
import { type ReactNode, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonPrimary } from '../components/classes.ts';
import { i18n, languageKeys } from './i18n.ts';

const loaded = new Set<string>();
/** Several components can mount the same area at once; download its catalog once. */
const inFlight = new Map<string, Promise<Record<string, unknown>>>();
/** Areas currently mounted by a page; a language switch preloads them before changing. */
const activeAreas = new Map<CatalogArea, number>();

function canonicalLanguage(language: string): LocaleCode {
  if (language === 'ur') return 'ur';
  if (language === 'roman-ur' || language === 'roman-UR') return 'roman-ur';
  return 'en';
}

async function loadArea(area: CatalogArea, lang: LocaleCode): Promise<void> {
  const id = `${area}:${lang}`;
  if (loaded.has(id)) return;
  let pending = inFlight.get(id);
  if (pending === undefined) {
    pending = loadAreaCatalog(area, lang);
    inFlight.set(id, pending);
  }
  try {
    const bundle = await pending;
    for (const key of languageKeys(lang))
      i18n.addResourceBundle(key, 'translation', bundle, true, false);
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
  const lang = canonicalLanguage(locale);
  // One failed area must not reject before the others (including the cached office
  // chunk) finish; each area shows its own retry state.
  await Promise.allSettled(
    [...activeAreas.keys()].map((area) => loadArea(area, lang)),
  );
}

type AreaStringsStatus = {
  ready: boolean;
  failed: boolean;
  retry: () => void;
};

export function useAreaStringsStatus(area: CatalogArea): AreaStringsStatus {
  const { i18n: translation } = useTranslation();
  const lang = canonicalLanguage(translation.language);
  const id = `${area}:${lang}`;
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<{ ready: boolean; failed: boolean }>(
    () => ({ ready: loaded.has(id), failed: false }),
  );
  useEffect(() => {
    // The retry counter only exists to re-run this effect after a failed chunk load.
    void attempt;
    activeAreas.set(area, (activeAreas.get(area) ?? 0) + 1);
    let alive = true;
    const cleanup = () => {
      alive = false;
      const count = (activeAreas.get(area) ?? 1) - 1;
      if (count <= 0) activeAreas.delete(area);
      else activeAreas.set(area, count);
    };
    if (loaded.has(id)) {
      setStatus({ ready: true, failed: false });
      return cleanup;
    }
    setStatus({ ready: false, failed: false });
    let pending = inFlight.get(id);
    if (pending === undefined) {
      pending = loadAreaCatalog(area, lang);
      inFlight.set(id, pending);
    }
    void pending
      .then((bundle) => {
        for (const key of languageKeys(lang))
          translation.addResourceBundle(
            key,
            'translation',
            bundle,
            true,
            false,
          );
        loaded.add(id);
        if (alive) setStatus({ ready: true, failed: false });
      })
      .catch(() => {
        if (alive) setStatus({ ready: false, failed: true });
      })
      .finally(() => {
        if (inFlight.get(id) === pending) inFlight.delete(id);
      });
    return cleanup;
  }, [area, lang, id, translation, attempt]);
  return {
    ready: status.ready,
    failed: status.failed,
    retry: () => setAttempt((value) => value + 1),
  };
}

export function useAreaStrings(area: CatalogArea): boolean {
  return useAreaStringsStatus(area).ready;
}

/**
 * Like `useAreaStringsStatus`, but remembers that the area loaded once. A later
 * language-switch failure keeps the mounted tree instead of unmounting it and lets
 * the caller show a retry alert beside the stale strings.
 */
export function useAreaStringsEverReady(
  area: CatalogArea,
): AreaStringsStatus & {
  everReady: boolean;
} {
  const status = useAreaStringsStatus(area);
  const [everReady, setEverReady] = useState(status.ready);
  useEffect(() => {
    if (status.ready) setEverReady(true);
  }, [status.ready]);
  return { ...status, everReady };
}

/** Renders `children` once the area's strings are in; keeps them mounted on a switch. */
export function AreaStrings({
  area,
  children,
}: {
  area: CatalogArea;
  children: ReactNode;
}) {
  const { ready, failed, retry, everReady } = useAreaStringsEverReady(area);
  const { t } = useTranslation();
  if (!ready && !everReady) {
    if (failed)
      return (
        <div role="alert" className="p-4 text-small text-text-muted">
          <p>{t('errors.generic')}</p>
          <button type="button" className={buttonPrimary} onClick={retry}>
            {t('common.retry')}
          </button>
        </div>
      );
    return <p className="sr-only">{t('common.loading')}</p>;
  }
  return (
    <>
      {failed ? (
        <div role="alert" className="p-2 text-small text-text-muted">
          <span>{t('errors.generic')}</span>{' '}
          <button type="button" className={buttonPrimary} onClick={retry}>
            {t('common.retry')}
          </button>
        </div>
      ) : null}
      {children}
    </>
  );
}
