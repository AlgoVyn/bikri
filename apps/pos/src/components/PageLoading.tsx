import { useTranslation } from 'react-i18next';
import { pageClass } from './classes.ts';

/** A calm branded skeleton used while a route or a local query is loading. */
export function PageLoading({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  return (
    <div
      className={
        compact ? 'flex flex-col gap-3 p-4' : pageClass('standard', 'gap-4')
      }
      aria-busy="true"
      aria-label={t('common.loading')}
      role="status"
    >
      <div className="h-8 w-40 motion-safe:animate-pulse rounded-control bg-divider" />
      <div className="h-24 motion-safe:animate-pulse rounded-card bg-divider" />
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="h-20 motion-safe:animate-pulse rounded-card bg-divider" />
        <div className="h-20 motion-safe:animate-pulse rounded-card bg-divider" />
      </div>
    </div>
  );
}
