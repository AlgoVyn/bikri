import { formatMoney, type NumberGrouping } from '@bikri/core';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { maskMoney } from '../lib/money.ts';
import { useMoneyGrouping } from './MoneyGrouping.tsx';
import { usePrivacyActive } from './privacy.tsx';

/**
 * Money with a deliberate hierarchy (docs/08 §2): the rupee mark and paisa are secondary,
 * the integer amount carries the weight of its surrounding label. Text content stays
 * exactly `formatMoney(...)` so copy, export and screen readers are unchanged.
 *
 * In privacy mode the amount is replaced by a fixed-width mask before rendering, so the
 * real value never reaches the DOM.
 */
function HiddenMoney({ paisa }: { paisa: number }) {
  const { t } = useTranslation();
  return (
    <bdi dir="ltr" className="whitespace-nowrap tabular-nums">
      <span className="sr-only">{t('privacy.hidden')}</span>
      <span aria-hidden="true">{maskMoney(paisa)}</span>
    </bdi>
  );
}

// Tabular digits occupy about two thirds of an em. Include the smaller
// currency mark (0.7em), separators, sign and 0.75em paisa while keeping a 12 px
// floor so large amounts never drop below the UI data minimum.
function fittedSize(
  whole: string,
  fraction: string,
  negative: boolean,
): string {
  const commas = whole.match(/,/gu)?.length ?? 0;
  const wholeDigits = whole.length - commas;
  const em =
    1.25 +
    (negative ? 0.65 : 0) +
    wholeDigits * 0.65 +
    commas * 0.3 +
    (fraction ? 0.25 + (fraction.length - 1) * 0.49 : 0);
  return `min(1em, max(12px, ${(100 / em).toFixed(2)}cqi))`;
}

export function MoneyText({
  paisa,
  grouping,
  fit = false,
}: {
  paisa: number;
  /** Explicit override (admin/export surfaces outside a shop); otherwise the shop setting. */
  grouping?: NumberGrouping;
  /** Cap the type size against a fixed-width @container parent. */
  fit?: boolean;
}) {
  const shopGrouping = useMoneyGrouping();
  const privacy = usePrivacyActive();
  // Every rendered price used to subscribe to i18n just for the hidden label.
  if (privacy) return <HiddenMoney paisa={paisa} />;
  const text = formatMoney(paisa, grouping ?? shopGrouping);
  const match = /^(−)?Rs (.+)$/u.exec(text);
  if (!match) {
    return (
      <bdi dir="ltr" className="whitespace-nowrap tabular-nums">
        {text}
      </bdi>
    );
  }
  const [, minus, body] = match;
  const dot = body?.lastIndexOf('.') ?? -1;
  const whole = (dot > 0 ? body?.slice(0, dot) : body) ?? '';
  const fraction = dot > 0 ? (body?.slice(dot) ?? '') : '';
  const prefix = (
    <>
      {minus}
      <span className="align-baseline text-[0.7em] font-normal">Rs</span>
    </>
  );
  return (
    <bdi
      dir="ltr"
      className={
        fit ? 'tabular-nums wrap-anywhere' : 'whitespace-nowrap tabular-nums'
      }
      style={
        fit && body
          ? { fontSize: fittedSize(whole, fraction, Boolean(minus)) }
          : undefined
      }
    >
      {fit ? <span className="whitespace-nowrap">{prefix}</span> : prefix}{' '}
      {whole}
      {fraction ? (
        <span className="align-baseline text-[0.75em] font-normal">
          {fraction}
        </span>
      ) : null}
    </bdi>
  );
}

/**
 * Display-only money formatter for translated sentences and toasts. Keeps the raw
 * `formatShopMoney` for print, PDF/CSV, labels and reminder messages.
 */
export function useDisplayMoney(): (paisa: number) => string {
  const grouping = useMoneyGrouping();
  const privacy = usePrivacyActive();
  return useMemo(
    () => (paisa: number) =>
      privacy ? maskMoney(paisa) : formatMoney(paisa, grouping),
    [grouping, privacy],
  );
}
