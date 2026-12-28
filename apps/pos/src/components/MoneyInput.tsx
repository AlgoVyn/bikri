import { normaliseNumericText, parseMoneyToPaisa } from '@bikri/core';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const TRUE_MINUS = '\u2212';
const GROUP = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

function formatEditable(paisa: number, grouped: boolean): string {
  const negative = paisa < 0;
  const absolute = Math.abs(paisa);
  const whole = Math.trunc(absolute / 100);
  const fraction = absolute % 100;
  const body =
    fraction === 0
      ? grouped
        ? GROUP.format(whole)
        : String(whole)
      : `${grouped ? GROUP.format(whole) : String(whole)}.${String(fraction).padStart(2, '0')}`;
  return negative ? `-${body}` : body;
}

export function filterMoneyDraft(raw: string, allowNegative: boolean): string {
  let text = normaliseNumericText(raw).toLowerCase();
  text = text
    .replaceAll(TRUE_MINUS, '-')
    .replaceAll(',', '')
    .replaceAll(' ', '');
  text = text.replaceAll('rs', '');
  let out = '';
  let seenDot = false;
  let decimals = 0;
  for (const char of text) {
    if (char === '-' && allowNegative && out === '') {
      out = '-';
      continue;
    }
    if (char >= '0' && char <= '9') {
      if (seenDot) {
        if (decimals >= 2) {
          continue;
        }
        decimals += 1;
      }
      out += char;
      continue;
    }
    if (char === '.' && !seenDot) {
      seenDot = true;
      out += '.';
    }
  }
  return out;
}

export function MoneyInput({
  id,
  label,
  value,
  onChange,
  allowNegative = false,
  large = false,
  name,
  trailing,
  leading,
  placeholder,
  compact = false,
  disabled = false,
}: {
  id?: string;
  label: string;
  value: number | null;
  onChange: (paisa: number | null) => void;
  allowNegative?: boolean;
  /** Taller, larger field for the amount that matters (e.g. cash received). */
  large?: boolean;
  name?: string;
  /** Small control beside the label (e.g. a hint). */
  trailing?: ReactNode;
  /** Full-height control at the start of the field (e.g. the Rs/% switch); replaces the Rs prefix. */
  leading?: ReactNode;
  placeholder?: string;
  /** 48 px field whose label is for assistive tech only (dense cart rows). */
  compact?: boolean;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const autoId = useId();
  const inputId = id ?? autoId;
  const errorId = `${inputId}-error`;
  const [draft, setDraft] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const lastEmitted = useRef(value);
  const justFocused = useRef(false);
  useEffect(() => {
    if (value === lastEmitted.current) return;
    // The parent changed the amount externally; drop an old/invalid draft.
    lastEmitted.current = value;
    setDraft(null);
  }, [value]);
  const shown = draft ?? (value === null ? '' : formatEditable(value, true));
  const parsed =
    shown.trim() === '' ? null : parseMoneyToPaisa(shown, { allowNegative });
  const invalid = touched && shown.trim() !== '' && parsed === null;

  return (
    <div>
      <div
        className={
          compact ? 'sr-only' : 'mb-1 flex items-center justify-between gap-1'
        }
      >
        <label htmlFor={inputId} className="block text-small text-text">
          {label}
        </label>
        {trailing}
      </div>
      <div
        dir="ltr"
        className={`flex items-stretch rounded-control border border-border-strong bg-surface focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20 ${large ? 'h-14' : compact ? 'h-12' : 'h-11'}`}
      >
        {leading ?? (
          <bdi
            className={`flex shrink-0 items-center font-sans tabular-nums text-text-muted ${compact ? 'ps-2 text-small' : 'ps-3'}`}
          >
            Rs
          </bdi>
        )}
        <input
          id={inputId}
          dir="ltr"
          name={name}
          inputMode="decimal"
          autoComplete="off"
          placeholder={placeholder}
          className={`bikri-focus-wrapper min-w-0 flex-1 bg-transparent font-sans tabular-nums text-text outline-none placeholder:text-text-muted disabled:cursor-not-allowed disabled:text-text-muted ${compact ? 'text-small' : large ? 'text-title' : 'text-body'} ${leading ? (compact ? 'px-1' : 'px-3') : compact ? 'ps-1 pe-2' : 'ps-2 pe-3'}`}
          value={shown}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          onFocus={(event) => {
            justFocused.current = true;
            event.currentTarget.select();
          }}
          onMouseUp={(event) => {
            // Suppress only the mouseup that immediately follows focus/select;
            // later clicks must be able to place the caret.
            if (!justFocused.current) return;
            justFocused.current = false;
            event.preventDefault();
          }}
          onBlur={() => {
            setTouched(true);
            const empty = shown.trim() === '';
            const valid =
              empty || parseMoneyToPaisa(shown, { allowNegative }) !== null;
            if (valid) {
              setDraft(null);
            }
          }}
          onChange={(event) => {
            const next = filterMoneyDraft(event.target.value, allowNegative);
            const parsedNext =
              next.trim() === ''
                ? null
                : parseMoneyToPaisa(next, { allowNegative });
            lastEmitted.current = parsedNext;
            setDraft(next);
            onChange(parsedNext);
          }}
        />
      </div>
      {invalid ? (
        <p id={errorId} className="mt-1 text-small text-danger">
          {t('errors.money_invalid')}
        </p>
      ) : null}
    </div>
  );
}
