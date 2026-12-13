import { type ReactNode, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBusinessDate } from '../lib/date.ts';
import { buttonQuiet } from './classes.ts';
import { DateField } from './DateField.tsx';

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
  mobileExtras,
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
  mobileExtras?: ReactNode;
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
  const customSummary =
    compactOnPhone &&
    preset === 'custom' &&
    visibleRange?.from &&
    visibleRange.to &&
    !trailing ? (
      <span
        data-testid="active-custom-range"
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
          ? 'grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-2 md:flex md:flex-row md:items-start'
          : 'flex flex-col gap-2'
      }
    >
      {compactOnPhone ? (
        <div className="md:hidden">
          <button
            type="button"
            className={buttonQuiet}
            aria-controls={filtersId}
            aria-expanded={expanded}
            data-testid="date-range-toggle"
            onClick={() => setExpanded((value) => !value)}
          >
            {t('common.date_filter', { range: active ? t(active.key) : '' })}
          </button>
        </div>
      ) : null}
      {compactOnPhone && trailing ? (
        <div className="col-start-2 row-start-1 min-w-0 md:order-2 md:shrink-0 md:pt-3">
          {trailing}
        </div>
      ) : !expanded && customSummary ? (
        <div className="col-start-2 row-start-1 min-w-0 md:hidden">
          {customSummary}
        </div>
      ) : null}
      <div
        id={filtersId}
        className={
          compactOnPhone && !expanded
            ? 'col-span-2 hidden flex-1 flex-col gap-2 md:flex'
            : 'col-span-2 flex flex-1 flex-col gap-2'
        }
      >
        {mobileExtras ? (
          <div className="flex flex-wrap gap-2 md:hidden">{mobileExtras}</div>
        ) : null}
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
          <div className="flex flex-wrap items-end gap-2">
            <DateField
              className="w-[9.5rem]"
              label={t(fromLabel)}
              value={custom.from}
              min={fromMin}
              max={fromMax}
              onChange={(value) => onCustom({ ...custom, from: value })}
            />
            <DateField
              className="w-[9.5rem]"
              label={t(toLabel)}
              value={custom.to}
              min={toMin}
              max={toMax}
              onChange={(value) => onCustom({ ...custom, to: value })}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
