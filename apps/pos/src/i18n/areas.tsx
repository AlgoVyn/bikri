/** Strings of a lazily loaded feature area (D-112), merged into the active language on demand. */
import { type CatalogArea, loadAreaCatalog } from '@bikri/i18n';
import { type ReactNode, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonPrimary } from '../components/classes.ts';
import {
  activeAreas,
  canonicalLanguage,
  ensureLoadedAreas,
  inFlight,
  languageKeys,
  loaded,
  preloadArea,
} from './areaLoader.ts';

export { ensureLoadedAreas, preloadArea };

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
