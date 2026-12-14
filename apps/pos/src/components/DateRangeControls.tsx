import { type ReactNode, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBusinessDate } from '../lib/date.ts';
import { buttonQuiet } from './classes.ts';
import { DateField } from './DateField.tsx';
import { CalendarIcon, ChevronRightIcon } from './icons.tsx';

export type RangePreset<Id extends string = string> = { id: Id; key: string };

/**
 * Range chips plus the custom from/to fields shared by sales, quotations,
 * reports and expenses. Callers keep their own invalid/long-range messages.
 */
export function DateRangeControls<Id extends string>({
  presets,
  preset,
  onPreset,
  custom,
  onCustom,
  fromLabel,
  toLabel,
  fromMin,
  fromMax,
  toMin,
  toMax,
  showCustom = preset === 'custom',
  trailing,
  compactOnPhone = false,
  compactToggle = false,
  mobileRowEnd,
  summaryBelowOnPhone = false,
  mobileExtras,
  hasExtraFilter = false,
  summaryRange,
}: {
  presets: readonly RangePreset<Id>[];
  preset: Id;
  onPreset: (preset: Id) => void;
  custom: { from: string; to: string };
  onCustom: (custom: { from: string; to: string }) => void;
  fromLabel: string;
  toLabel: string;
  fromMin?: string;
  fromMax?: string;
  toMin?: string;
  toMax?: string;
  showCustom?: boolean;
  trailing?: ReactNode;
  compactOnPhone?: boolean;
  /** Use a shorter `[📅 <preset> ▾]` toggle on phones so actions fit beside it on one row. */
  compactToggle?: boolean;
  /** Compact phone actions placed at the end of the mobile toggle row. */
  mobileRowEnd?: ReactNode;
  /** Render the active custom range summary below the first mobile row instead of beside it. */
  summaryBelowOnPhone?: boolean;
  mobileExtras?: ReactNode;
  /** Highlight the mobile disclosure toggle when a secondary filter inside it is active. */
  hasExtraFilter?: boolean;
  /** Effective business dates; null when the custom input is invalid. */
  summaryRange?: { from: string; to: string } | null;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const filtersId = useId();
  const active = presets.find((item) => item.id === preset);
  // Sales and Quotations read the saved ISO dates even when their phone
  // controls are collapsed. Keep those exact business dates visible.
  const formatDate = (value: string) =>
    formatBusinessDate(value, i18n.language, 'UTC');
  const visibleRange = summaryRange === undefined ? custom : summaryRange;
  const activeLabel = active ? t(active.key) : '';
  const toggleAriaLabel = t('common.date_filter', { range: activeLabel });
  const rangeSummary =
    compactOnPhone &&
    summaryRange &&
    visibleRange?.from &&
    visibleRange.to &&
    !trailing ? (
      <span
        data-testid={preset === 'custom' ? 'active-custom-range' : undefined}
        className="text-small text-text-muted"
      >
        {formatDate(visibleRange.from)}
        {visibleRange.to !== visibleRange.from
          ? ` – ${formatDate(visibleRange.to)}`
          : ''}
      </span>
    ) : null;

  return (
    <div
      className={
        compactOnPhone
          ? 'flex flex-wrap items-center justify-between gap-2 md:flex-nowrap md:items-start'
          : 'flex flex-col gap-2'
      }
    >
      {compactOnPhone ? (
        <div className="md:hidden">
          <button
            type="button"
            className={`${buttonQuiet} gap-1.5 whitespace-nowrap ${compactToggle ? 'px-3' : ''}`}
            aria-label={compactToggle ? toggleAriaLabel : undefined}
            aria-controls={filtersId}
            aria-expanded={expanded}
            data-testid="date-range-toggle"
            onClick={() => setExpanded((value) => !value)}
          >
            {compactToggle ? (
              <CalendarIcon className="size-4 shrink-0 text-text-muted" />
            ) : null}
            <span>{compactToggle ? activeLabel : toggleAriaLabel}</span>
            {hasExtraFilter ? (
              <span
                aria-hidden="true"
                className="size-2 rounded-full bg-primary"
              />
            ) : null}
            <ChevronRightIcon
              className={`size-4 text-text-muted transition-transform duration-150 ${expanded ? '-rotate-90' : 'rotate-90'}`}
            />
          </button>
        </div>
      ) : null}
      {compactOnPhone && trailing ? (
        <div className="min-w-0 text-end md:order-2 md:shrink-0 md:pt-3 md:text-start">
          {trailing}
        </div>
      ) : compactOnPhone && mobileRowEnd ? (
        <div className="flex min-w-0 items-center justify-end gap-2 md:hidden">
          {!summaryBelowOnPhone && rangeSummary ? (
            <div className="min-w-0 truncate text-end">{rangeSummary}</div>
          ) : null}
          <div className="shrink-0">{mobileRowEnd}</div>
        </div>
      ) : !summaryBelowOnPhone && rangeSummary ? (
        <div className="min-w-0 text-end md:hidden">{rangeSummary}</div>
      ) : null}
      {compactOnPhone &&
      summaryBelowOnPhone &&
      !expanded &&
      preset === 'custom' &&
      rangeSummary ? (
        <div className="w-full md:hidden">{rangeSummary}</div>
      ) : null}
      <div
        id={filtersId}
        className={
          compactOnPhone && !expanded
            ? 'hidden w-full flex-col gap-2 md:flex md:w-auto md:flex-1'
            : compactOnPhone
              ? 'flex w-full flex-col gap-3 max-md:rounded-card max-md:border max-md:border-divider max-md:bg-surface max-md:p-3 max-md:shadow-card md:w-auto md:flex-1 md:gap-2'
              : 'flex w-full flex-col gap-2'
        }
      >
        <div className="flex flex-col gap-2 xl:flex-row xl:items-center xl:justify-between">
          {/* Wrap instead of scrolling on phones so every preset stays visible. */}
          <div className="flex flex-wrap items-center gap-1">
            {presets.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={preset === item.id}
                className={`${buttonQuiet} px-3 aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink`}
                onClick={() => onPreset(item.id)}
              >
                {t(item.key)}
              </button>
            ))}
          </div>
          {!compactOnPhone ? trailing : null}
        </div>
        {showCustom ? (
          <div className="grid grid-cols-2 gap-2 md:flex md:flex-wrap md:items-end">
            <DateField
              className="w-full md:w-[9.5rem]"
              label={t(fromLabel)}
              value={custom.from}
              min={fromMin}
              max={fromMax}
              onChange={(value) => onCustom({ ...custom, from: value })}
            />
            <DateField
              className="w-full md:w-[9.5rem]"
              label={t(toLabel)}
              value={custom.to}
              min={toMin}
              max={toMax}
              onChange={(value) => onCustom({ ...custom, to: value })}
            />
          </div>
        ) : null}
        {mobileExtras ? (
          <div className="border-t border-divider pt-3 md:hidden">
            {mobileExtras}
          </div>
        ) : null}
      </div>
    </div>
  );
}
