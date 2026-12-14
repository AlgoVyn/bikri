import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';

/** Bills | Quotations tabs shared by the Sales and Quotations lists (screens/10, 21). */
export function SalesTabs({
  active,
  billCount,
  quotationCount,
  showQuotations = true,
}: {
  active: 'bills' | 'quotations';
  billCount?: number;
  quotationCount?: number;
  showQuotations?: boolean;
}) {
  const { t } = useTranslation();
  const base =
    'inline-flex min-h-11 flex-1 items-center justify-center rounded-md px-4 text-small font-medium transition-colors md:flex-none lg:any-pointer-fine:min-h-9 lg:any-pointer-coarse:min-h-11';
  return (
    <div
      role="tablist"
      aria-label={t('office.quotations.tabs_label')}
      className="flex w-full gap-1 rounded-control border border-border bg-surface-2 p-1 md:inline-flex md:w-auto"
    >
      <Link
        to="/sales"
        role="tab"
        aria-selected={active === 'bills'}
        className={`${base} ${
          active === 'bills'
            ? 'bg-surface text-text shadow-card'
            : 'text-text-muted hover:text-text'
        }`}
      >
        {t('office.quotations.tab_bills')}
        {billCount !== undefined ? ` (${billCount})` : ''}
      </Link>
      {showQuotations ? (
        <Link
          to="/quotations"
          search={{ quote: undefined }}
          role="tab"
          aria-selected={active === 'quotations'}
          className={`${base} ${
            active === 'quotations'
              ? 'bg-surface text-text shadow-card'
              : 'text-text-muted hover:text-text'
          }`}
        >
          {t('office.quotations.tab_quotations')}
          {quotationCount !== undefined ? ` (${quotationCount})` : ''}
        </Link>
      ) : null}
    </div>
  );
}
