import {
  businessDate,
  computeDayClose,
  newId,
  normaliseNumericText,
} from '@bikri/core';
import { useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import {
  buttonPrimary,
  buttonQuiet,
  buttonQuietSoft,
  pageClass,
} from '../components/classes.ts';
import { ClockIcon } from '../components/icons.tsx';
import { MoneyInput } from '../components/MoneyInput.tsx';
import { MoneyText, useDisplayMoney } from '../components/MoneyText.tsx';
import { PageHeader } from '../components/PageHeader.tsx';
import { PageLoading } from '../components/PageLoading';
import { useToast } from '../components/Toast.tsx';
import { ledgerContext } from '../data/catalog.ts';
import {
  closeDay,
  dayCloseCsv,
  dayCloseData,
  queueDayClosePrint,
} from '../data/dayClose.ts';
import { getDb } from '../data/db.ts';
import { deviceInfo } from '../data/localTenant.ts';
import { type PrinterKv, printerKind } from '../data/printerConfig.ts';
import { shopTimeZone } from '../data/shopTimeZone.ts';
import { ReadOnlyError } from '../data/write.ts';
import { formatBusinessDate, formatTimestamp } from '../lib/date.ts';
import { downloadBlob, downloadText } from '../lib/download.ts';
import { useA4PrintAction } from '../print/A4PrintDialog.tsx';
import { useThermalPrintAction } from '../print/ThermalPrintDialog.tsx';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useReadOnly } from '../state/readOnly.ts';

const COMMEMORATIVE = 75;

/** A denomination count is a whole non-negative number, never a decimal. */
export function denominationCount(raw: string): number {
  const digits = normaliseNumericText(raw).replace(/\D/gu, '');
  return digits === '' ? 0 : Math.min(1_000_000, Number.parseInt(digits, 10));
}

export function DayClosePage() {
  const { t, i18n } = useTranslation();
  const money = useDisplayMoney();
  const toast = useToast();
  const navigate = useNavigate();
  const { staff, can } = useCurrentStaff();
  const readOnly = useReadOnly();
  const [notes, setNotes] = useState<Record<number, number>>({});
  const [show75, setShow75] = useState(false);
  const [mode, setMode] = useState<'notes' | 'total'>('notes');
  const [emptyConfirmed, setEmptyConfirmed] = useState(false);
  const [totalInput, setTotalInput] = useState<number | null>(null);
  const [opening, setOpening] = useState(0);
  const [note, setNote] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [closed, setClosed] = useState<Awaited<
    ReturnType<typeof closeDay>
  > | null>(null);
  const [confirmAgain, setConfirmAgain] = useState(false);
  const [confirmMultiDay, setConfirmMultiDay] = useState(false);
  const [pending, setPending] = useState(false);
  const periodStartRef = useRef<number | null>(null);
  const exportBusyRef = useRef(false);
  const closingRef = useRef(false);
  const dayCloseIdRef = useRef<string | null>(null);
  const printer =
    useLiveQuery(
      async () =>
        ((await getDb().kv.get('printer'))?.value ?? null) as PrinterKv | null,
      [],
    ) ?? null;
  const a4 = useA4PrintAction({
    title: t('ui.a4_z_title'),
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      if (!closed) return null;
      const [{ dayCloseA4Document }, { a4DocumentPngPages }] =
        await Promise.all([
          import('../print/a4Documents.ts'),
          import('../print/a4Document.ts'),
        ]);
      const doc = await dayCloseA4Document(getDb(), String(closed.id));
      return doc ? a4DocumentPngPages(doc) : null;
    },
  });
  const thermal = useThermalPrintAction({
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      if (!closed) return null;
      const { dayClosePreviewPng } = await import('../print/receiptFiles.ts');
      return dayClosePreviewPng(getDb(), String(closed.id));
    },
    onPrint: async () => {
      if (!closed) return;
      await queueDayClosePrint(getDb(), String(closed.id));
      toast.push(t('office.dayclose.print_queued'));
    },
  });

  const data = useLiveQuery(async () => {
    const db = getDb();
    const device = await deviceInfo(db);
    if (!device) return null;
    const tz = await shopTimeZone(db);
    return {
      ...(await dayCloseData(db, device.id)),
      deviceName: String(device.name ?? device.code ?? ''),
      tz,
      today: businessDate(Date.now(), tz),
    };
  }, []);

  useEffect(() => {
    if (data?.firstClose) setOpening(data.openingCash);
  }, [data?.firstClose, data?.openingCash]);
  useEffect(() => {
    if (data && periodStartRef.current === null)
      periodStartRef.current = data.periodStart;
  }, [data]);

  if (!can('dayclose.create'))
    return (
      <p className="p-6 text-center text-text-muted">
        {t('office.dayclose.no_permission')}
      </p>
    );
  if (data === null)
    return (
      <p className="p-6 text-center text-text-muted">
        {t('office.dayclose.no_device')}
      </p>
    );
  if (!data) return <PageLoading compact />;

  const notesTotal = Object.entries(notes).reduce(
    (sum, [value, count]) => sum + Number(value) * count * 100,
    0,
  );
  const counted = mode === 'notes' ? notesTotal : (totalInput ?? 0);
  const hasCount =
    mode === 'notes' ? notesTotal > 0 || emptyConfirmed : totalInput !== null;
  const result = computeDayClose({
    ...data.components,
    opening_cash: data.firstClose ? opening : data.components.opening_cash,
    counted_cash: counted,
  });
  const blind = !can('dayclose.view_expected') && !revealed;
  const resetForm = () => {
    setNotes({});
    setTotalInput(null);
    setNote('');
    setRevealed(false);
    setMode('notes');
    setEmptyConfirmed(false);
    setOpening(data?.firstClose ? data.openingCash : 0);
    periodStartRef.current = null;
    dayCloseIdRef.current = null;
    closingRef.current = false;
    setConfirmAgain(false);
    setConfirmMultiDay(false);
  };
  const varianceNeedsNote =
    hasCount && !blind && Math.abs(result.difference) >= 10_000;
  const noteNeeded = varianceNeedsNote && note.trim() === '';
  const differenceText =
    result.difference === 0
      ? t('office.dayclose.correct')
      : `${result.difference < 0 ? t('office.dayclose.short') : t('office.dayclose.over')} ${money(Math.abs(result.difference))}`;
  const differenceClass =
    result.difference === 0
      ? 'text-success'
      : result.difference < 0
        ? 'text-danger'
        : 'text-warning';
  const period = (at: number) =>
    formatTimestamp(at, i18n.language, data.tz, 'weekdayTime');
  const periodFrom = formatBusinessDate(
    data.periodStartDate,
    i18n.language,
    data.tz,
    'date',
  );
  const periodTo = formatBusinessDate(
    data.periodEndDate,
    i18n.language,
    data.tz,
    'date',
  );
  const multiDay = data.dayCount > 1;
  const postClose = data.postCloseDates.length > 0;
  const showPeriod = multiDay || postClose;
  const postCloseText = data.postCloseDates
    .map((date) =>
      formatBusinessDate(date, i18n.language, data.tz, 'dateShort'),
    )
    .join(', ');
  const activityFrom = data.activityFromDate
    ? formatBusinessDate(
        data.activityFromDate,
        i18n.language,
        data.tz,
        'dateShort',
      )
    : '';
  const activityTo = data.activityToDate
    ? formatBusinessDate(
        data.activityToDate,
        i18n.language,
        data.tz,
        'dateShort',
      )
    : '';

  const close = async (
    confirm: { recent?: boolean; multiDay?: boolean } = {},
  ) => {
    // A synchronous lock: two clicks can land before React re-renders `pending`.
    if (
      closingRef.current ||
      pending ||
      !hasCount ||
      noteNeeded ||
      blind ||
      readOnly
    )
      return;
    if (data.recentClose && confirm.recent !== true) {
      setConfirmAgain(true);
      return;
    }
    if (multiDay && confirm.multiDay !== true) {
      setConfirmMultiDay(true);
      return;
    }
    closingRef.current = true;
    setPending(true);
    const dayCloseId = dayCloseIdRef.current ?? newId();
    dayCloseIdRef.current = dayCloseId;
    try {
      const db = getDb();
      const ctx = await ledgerContext(db, staff?.id ?? '');
      const row = await closeDay(
        db,
        {
          dayCloseId,
          countedCash: counted,
          denominations: mode === 'notes' ? notes : null,
          note,
          openingCash: data.firstClose ? opening : undefined,
          expectedPeriodStart: periodStartRef.current ?? undefined,
        },
        ctx,
      );
      setClosed(row);
      toast.push(t('office.dayclose.closed'));
      void import('../sync/engine.ts')
        .then((m) => m.syncNow())
        .catch(() => undefined);
    } catch (err) {
      toast.push(
        err instanceof ReadOnlyError
          ? t('tenant.readOnly.blocked')
          : t('errors.generic'),
        'error',
      );
    } finally {
      closingRef.current = false;
      setPending(false);
      setConfirmAgain(false);
    }
  };

  const printZ = async () => {
    if (!closed) return;
    if (printerKind(printer) === 'a4') {
      await a4.start();
      return;
    }
    await thermal.start();
  };
  const exportCsv = async () => {
    if (!closed || exportBusyRef.current) return;
    exportBusyRef.current = true;
    try {
      const { loadDayCloseReceipt } = await import(
        '../data/dayCloseReceipt.ts'
      );
      const receipt = await loadDayCloseReceipt(getDb(), String(closed.id));
      if (!receipt) return;
      downloadText(
        `day-close-${String(closed.business_date)}.csv`,
        dayCloseCsv(receipt, String(closed.business_date), data.tz),
      );
    } catch {
      toast.push(t('errors.generic'), 'error');
    } finally {
      exportBusyRef.current = false;
    }
  };
  const exportPdf = async () => {
    if (!closed || exportBusyRef.current) return;
    exportBusyRef.current = true;
    try {
      const [{ dayCloseA4Document }, { a4DocumentPdf }] = await Promise.all([
        import('../print/a4Documents.ts'),
        import('../print/a4Document.ts'),
      ]);
      const doc = await dayCloseA4Document(getDb(), String(closed.id));
      if (!doc) return;
      downloadBlob(
        `day-close-${String(closed.business_date)}.pdf`,
        await a4DocumentPdf(doc),
      );
    } catch {
      toast.push(t('errors.generic'), 'error');
    } finally {
      exportBusyRef.current = false;
    }
  };

  if (closed) {
    return (
      <div className={pageClass('standard')}>
        <h1 className="text-h1 font-semibold">{t('office.dayclose.title')}</h1>
        <div className="rounded-card border border-divider bg-surface p-4">
          <div className="flex items-start justify-between gap-3">
            <p className="text-title font-semibold" data-testid="day-closed">
              {t('office.dayclose.closed')}
            </p>
            {Number(closed.difference) === 0 ? (
              <span className="inline-flex -rotate-3 items-center rounded-control border-2 border-success px-2 py-0.5 text-small font-semibold uppercase tracking-wide text-success">
                {t('office.dayclose.balanced')}
              </span>
            ) : null}
          </div>
          <dl className="mt-2 grid grid-cols-2 gap-2 text-small sm:grid-cols-3">
            <Metric
              label={t('office.dayclose.expected')}
              value={<MoneyText paisa={Number(closed.expected_cash)} />}
            />
            <Metric
              label={t('office.dayclose.counted')}
              value={<MoneyText paisa={Number(closed.counted_cash)} />}
            />
            <Metric
              label={t('office.dayclose.difference')}
              value={
                <span
                  className={
                    Number(closed.difference) === 0
                      ? 'text-success'
                      : Number(closed.difference) < 0
                        ? 'text-danger'
                        : 'text-warning'
                  }
                >
                  {Number(closed.difference) === 0
                    ? t('office.dayclose.correct')
                    : `${Number(closed.difference) < 0 ? t('office.dayclose.short') : t('office.dayclose.over')} ${money(Math.abs(Number(closed.difference)))}`}
                </span>
              }
            />
          </dl>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={buttonPrimary}
            onClick={() => void printZ()}
          >
            {t('office.dayclose.print_z')}
          </button>
          {can('export.data') ? (
            <>
              <button
                type="button"
                className={buttonQuiet}
                onClick={() => void exportCsv()}
              >
                {t('ui.export_csv')}
              </button>
              <button
                type="button"
                className={buttonQuiet}
                onClick={() => void exportPdf()}
              >
                {t('ui.export_pdf')}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className={buttonQuiet}
            onClick={() => {
              resetForm();
              setClosed(null);
            }}
          >
            {t('office.dayclose.new_close')}
          </button>
          <button
            type="button"
            className={buttonQuiet}
            onClick={() => void navigate({ to: '/' })}
          >
            {t('common.go_home')}
          </button>
        </div>
        {a4.dialog}
        {thermal.dialog}
      </div>
    );
  }

  return (
    <div className={pageClass('standard')}>
      <PageHeader
        icon={<ClockIcon />}
        title={t('office.dayclose.title')}
        hideTitleOnPhone
        subtitleOnPhone
        subtitle={`${data.deviceName} · ${t('office.dayclose.period')} ${
          data.firstClose
            ? t('office.dayclose.since_start')
            : period(data.periodStart)
        } – ${period(data.periodEnd)}`}
      />

      {showPeriod ? (
        <section
          aria-labelledby="day-close-open-period-heading"
          data-testid={
            multiDay ? 'day-close-multi-day' : 'day-close-post-close-section'
          }
          className="flex flex-col gap-2 rounded-card border border-warning bg-warning-subtle p-3 text-warning-subtle-ink"
        >
          <div>
            <h2
              id="day-close-open-period-heading"
              className="text-title font-semibold"
            >
              {multiDay
                ? t('office.dayclose.open_period_title')
                : t('office.dayclose.post_close_title')}
            </h2>
            {multiDay ? (
              <>
                <p
                  data-testid="day-close-covers"
                  className="mt-1 text-small font-medium"
                >
                  {t('office.dayclose.covers', {
                    from: periodFrom,
                    to: periodTo,
                    count: data.dayCount,
                  })}
                </p>
                <p className="mt-1 text-small">
                  {t('office.dayclose.covers_hint')}
                </p>
              </>
            ) : null}
            {postClose ? (
              <>
                <p
                  data-testid="day-close-post-close"
                  className="mt-1 text-small font-medium"
                >
                  {t('office.dayclose.post_close', { dates: postCloseText })}
                </p>
                <p className="mt-1 text-small">
                  {t('office.dayclose.post_close_hint')}
                </p>
              </>
            ) : null}
            {activityFrom && activityTo ? (
              <p
                data-testid="day-close-activity-range"
                className="mt-1 text-small"
              >
                {t('office.dayclose.activity_range', {
                  from: activityFrom,
                  to: activityTo,
                })}
              </p>
            ) : null}
          </div>
          {data.days.length > 0 && !blind ? (
            <div className="flex flex-col gap-1">
              <p className="text-small font-medium">
                {t('office.dayclose.daily_breakdown')}
              </p>
              <p className="text-small">
                {t('office.dayclose.daily_breakdown_hint')}
              </p>
              <div className="overflow-x-auto">
                <table
                  data-testid="day-close-day-breakdown"
                  className="w-full text-small"
                >
                  <thead>
                    <tr className="border-b border-warning/30">
                      <th
                        scope="col"
                        className="py-1 pe-2 text-start font-medium"
                      >
                        {t('office.dayclose.date')}
                      </th>
                      <th
                        scope="col"
                        className="py-1 pe-2 text-end font-medium"
                      >
                        {t('office.dayclose.bills')}
                      </th>
                      <th
                        scope="col"
                        className="py-1 pe-2 text-end font-medium"
                      >
                        {t('office.dayclose.sales')}
                      </th>
                      <th scope="col" className="py-1 text-end font-medium">
                        {t('office.dayclose.cash_sales')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.days.map((day) => (
                      <tr
                        key={day.date}
                        className="border-b border-warning/20 last:border-0"
                      >
                        <td className="py-1 pe-2 whitespace-nowrap">
                          {formatBusinessDate(
                            day.date,
                            i18n.language,
                            data.tz,
                            'dateShort',
                          )}
                        </td>
                        <td className="py-1 pe-2 text-end tabular-nums">
                          {day.bills}
                        </td>
                        <td className="py-1 pe-2 text-end tabular-nums">
                          <MoneyText paisa={day.sales} />
                        </td>
                        <td className="py-1 text-end tabular-nums">
                          <MoneyText paisa={day.cashSales} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-title font-semibold">
            {t('office.dayclose.count_cash')}
          </h2>
          <div className="ms-auto flex gap-1">
            <button
              type="button"
              aria-pressed={mode === 'notes'}
              className={`${buttonQuiet} px-3 aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink`}
              onClick={() => {
                setMode('notes');
                setRevealed(false);
              }}
            >
              {t('office.dayclose.notes_mode')}
            </button>
            <button
              type="button"
              aria-pressed={mode === 'total'}
              className={`${buttonQuiet} px-3 aria-pressed:bg-primary-subtle aria-pressed:text-primary-subtle-ink`}
              onClick={() => {
                setMode('total');
                setRevealed(false);
              }}
            >
              {t('office.dayclose.total_mode')}
            </button>
          </div>
        </div>
        {mode === 'notes' ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              {[
                [5000, 1000, 500, 100, ...(show75 ? [COMMEMORATIVE] : []), 50],
                [20, 10, 5, 2, 1],
              ].map((values, index) => (
                <section
                  key={values.join('-')}
                  aria-label={`${t('office.dayclose.count_cash')} ${values[0]}–${values.at(-1)}`}
                  className={
                    index === 0 ? '' : 'sm:border-s sm:border-divider sm:ps-3'
                  }
                >
                  <div className="grid grid-cols-[3.5rem_5rem_6rem] gap-2 text-small text-text-muted">
                    <span className="text-end">
                      {t(
                        index === 0
                          ? 'office.dayclose.column_note'
                          : 'office.dayclose.column_coin',
                      )}
                    </span>
                    <span className="pe-2 text-end">
                      {t('office.dayclose.column_count')}
                    </span>
                    <span className="text-end">
                      {t('office.dayclose.column_amount')}
                    </span>
                  </div>
                  <ul className="mt-2 flex flex-col gap-1">
                    {values.map((value) => (
                      <li key={value}>
                        <label className="grid grid-cols-[3.5rem_5rem_6rem] items-center gap-2 text-small">
                          <span className="text-end">{value}</span>
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            className="h-11 w-20 min-w-0 rounded-control border border-border-strong bg-surface px-2 text-end"
                            value={notes[value] ?? ''}
                            onChange={(e) => {
                              setEmptyConfirmed(false);
                              setRevealed(false);
                              const count = denominationCount(e.target.value);
                              setNotes((current) => ({
                                ...current,
                                [value]: count,
                              }));
                            }}
                          />
                          <span className="text-end text-text-muted">
                            <MoneyText
                              paisa={value * 100 * (notes[value] ?? 0)}
                            />
                          </span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
            <button
              type="button"
              className="min-h-11 self-start text-small underline"
              onClick={() => setShow75((show) => !show)}
            >
              {show75
                ? t('office.dayclose.hide_75')
                : t('office.dayclose.show_75')}
            </button>
          </>
        ) : (
          <MoneyInput
            label={t('office.dayclose.total_counted')}
            value={totalInput}
            onChange={(value) => {
              setTotalInput(value);
              setRevealed(false);
            }}
          />
        )}
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-divider pt-2">
          <span className="text-small">{t('office.dayclose.counted')}</span>
          <span className="text-figure font-semibold">
            {hasCount ? <MoneyText paisa={counted} /> : '—'}
          </span>
        </div>
        {data.firstClose ? (
          <div className="border-t border-divider pt-2">
            <MoneyInput
              label={t('office.dayclose.opening_float')}
              value={opening}
              onChange={(value) => setOpening(value ?? 0)}
            />
          </div>
        ) : null}
      </section>

      {blind ? (
        <button
          type="button"
          className={buttonPrimary}
          disabled={!hasCount}
          onClick={() => setRevealed(true)}
        >
          {t('office.dayclose.next')}
        </button>
      ) : (
        <section className="mt-2 flex flex-col gap-1 rounded-card border border-divider bg-surface p-3 pb-4 text-small">
          <h2 className="text-title font-semibold">
            {t('office.dayclose.check')}
          </h2>
          <Line
            label={t('office.dayclose.opening_cash')}
            value={data.firstClose ? opening : data.openingCash}
          />
          <Line
            label={`+ ${t('office.dayclose.cash_sales')}`}
            value={data.components.cash_sales}
          />
          <Line
            label={`+ ${t('office.dayclose.udhaar_in')}`}
            value={data.components.udhaar_cash_in}
          />
          <Line
            label={`+ ${t('office.dayclose.pay_ins')}`}
            value={data.components.pay_ins}
          />
          <Line
            label={`+ ${t('office.dayclose.supplier_in')}`}
            value={data.components.supplier_cash_in}
          />
          <Line
            label={`- ${t('office.dayclose.cash_refunds')}`}
            value={data.components.cash_refunds}
          />
          <Line
            label={`- ${t('office.dayclose.cash_expenses')}`}
            value={data.components.cash_expenses}
          />
          <Line
            label={`- ${t('office.dayclose.supplier_out')}`}
            value={data.components.supplier_cash_out}
          />
          <Line
            label={`- ${t('office.dayclose.pay_outs')}`}
            value={data.components.pay_outs}
          />
          <div className="flex justify-between border-t border-divider pt-1 font-semibold">
            <span>{t('office.dayclose.expected')}</span>
            <MoneyText paisa={result.expected_cash} />
          </div>
          <div className="flex justify-between">
            <span>{t('office.dayclose.counted')}</span>
            {hasCount ? <MoneyText paisa={counted} /> : <span>—</span>}
          </div>
          {hasCount ? (
            <div className="flex justify-between font-semibold">
              <span>{t('office.dayclose.difference')}</span>
              <span className={differenceClass}>{differenceText}</span>
            </div>
          ) : null}
        </section>
      )}

      <section className="grid grid-cols-2 gap-2 text-small sm:grid-cols-4">
        <Metric
          label={t('office.dayclose.card')}
          value={<MoneyText paisa={data.components.cardTotal} />}
        />
        <Metric
          label={t('office.dayclose.bank')}
          value={<MoneyText paisa={data.components.bankTotal} />}
        />
        <Metric
          label={t('office.dayclose.udhaar_given')}
          value={<MoneyText paisa={data.components.udhaarGiven} />}
        />
        <Metric
          label={t('office.dayclose.bills')}
          value={String(data.components.bills)}
        />
        <Metric
          label={t('office.dayclose.refunds')}
          value={String(data.components.refunds)}
        />
      </section>

      {!varianceNeedsNote ? (
        <label className="flex flex-col gap-1 text-small">
          {t('office.dayclose.note')}
          <input
            className="h-11 rounded-control border border-border-strong bg-surface px-3"
            maxLength={200}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
      ) : null}
      {data.recentClose ? (
        <p className="text-small text-warning">{t('office.dayclose.recent')}</p>
      ) : null}

      <div className="sticky bottom-0 z-20 -mx-4 mt-2 border-t border-divider bg-surface px-4 py-3 shadow-topbar max-lg:bottom-tabbar xl:-mx-6 xl:px-6">
        {varianceNeedsNote ? (
          <label className="mb-2 flex flex-col gap-1 text-small">
            {t('office.dayclose.note')}
            <input
              className="h-11 rounded-control border border-border-strong bg-surface px-3"
              maxLength={200}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            {noteNeeded ? (
              <span className="text-danger">
                {t('office.dayclose.note_required')}
              </span>
            ) : null}
          </label>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="text-small text-text-muted">
            {hasCount && !blind ? (
              <p className="flex flex-wrap gap-x-3">
                <span>
                  {t('office.dayclose.counted')}: <MoneyText paisa={counted} />
                </span>
                <span>
                  {t('office.dayclose.expected')}:{' '}
                  <MoneyText paisa={result.expected_cash} />
                </span>
              </p>
            ) : null}
            <p
              data-testid="day-close-difference"
              className={
                hasCount && !blind
                  ? `font-semibold ${differenceClass}`
                  : 'font-medium'
              }
            >
              {!hasCount
                ? t('office.dayclose.not_counted')
                : blind
                  ? t('office.dayclose.count_first')
                  : differenceText}
            </p>
          </div>
          <div className="ms-auto flex flex-wrap gap-2">
            {!hasCount && mode === 'notes' ? (
              <button
                type="button"
                className={buttonQuietSoft}
                onClick={() => setEmptyConfirmed(true)}
              >
                {t('office.dayclose.confirm_empty')}
              </button>
            ) : null}
            <button
              type="button"
              className={`${buttonPrimary} min-h-12`}
              disabled={pending || !hasCount || noteNeeded || blind || readOnly}
              onClick={() => void close()}
            >
              {t('office.dayclose.close')}
            </button>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmAgain}
        onOpenChange={setConfirmAgain}
        title={t('office.dayclose.close_again_title')}
        body={t('office.dayclose.close_again_body')}
        confirmLabel={t('office.dayclose.close_again')}
        onConfirm={() => void close({ recent: true })}
      />
      {multiDay ? (
        <ConfirmDialog
          open={confirmMultiDay}
          onOpenChange={setConfirmMultiDay}
          title={t('office.dayclose.multi_day_title', {
            count: data.dayCount,
          })}
          body={t('office.dayclose.multi_day_body', {
            from: periodFrom,
            to: periodTo,
            count: data.dayCount,
          })}
          confirmLabel={t('office.dayclose.multi_day_confirm', {
            count: data.dayCount,
          })}
          // Opening this dialog means any recent-close confirmation already passed.
          onConfirm={() => void close({ recent: true, multiDay: true })}
        />
      ) : null}
    </div>
  );
}

function Line({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex justify-between">
      <span>{label}</span>
      <MoneyText paisa={value} />
    </div>
  );
}

function Metric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <p className="text-text-muted">{label}</p>
      <p className="font-medium">{value}</p>
    </div>
  );
}
