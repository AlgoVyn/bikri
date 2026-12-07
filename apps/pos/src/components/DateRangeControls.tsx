import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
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
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2">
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
        {trailing}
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
  );
}
