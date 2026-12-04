import type { PrintJob } from '@bikri/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonPrimary, buttonQuiet } from '../components/classes.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { CheckIcon, PrinterIcon } from '../components/icons.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { setKv } from '../data/kv.ts';
import {
  cancelPrintJob,
  cancelQueuedPrintJobs,
  latestUnresolvedFailed,
  retryPrintJob,
} from '../data/printJobs.ts';
import { type PrinterKv, printerKind, receiptPaper } from '../data/receipt.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { AreaStrings } from '../i18n/areas.tsx';
import { formatTimestamp } from '../lib/date.ts';
import { useA4PrintAction } from '../print/A4PrintDialog.tsx';
import { a4DocumentPngPages } from '../print/a4Document.ts';
import { testA4Document } from '../print/a4Documents.ts';
import {
  AGENT_URL,
  type AgentHealth,
  agentCompatibleFor,
  agentSetupSupported,
  httpAgentClient,
} from '../print/agent.ts';
import { browserPrintDeps } from '../print/printDeps.ts';
import { errorCode, openDrawer, printTestPage } from '../print/printService.ts';
import { useMediaQuery } from '../shell/useMediaQuery.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { SettingsPageLayout } from './Layout.tsx';
import { PrinterWizard } from './PrinterWizard.tsx';

const selectClass =
  'h-11 rounded-control border border-border-strong bg-surface px-2';

function Toggle({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex min-h-11 items-center justify-between gap-3">
      <span>{label}</span>
      <input
        type="checkbox"
        role="switch"
        aria-checked={checked}
        className="size-5"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}

function timeOf(ms: number, lang: string, timeZone = 'Asia/Karachi'): string {
  return formatTimestamp(ms, lang, timeZone, 'datetime');
}

/** Settings → Printer (screens/17, this device only). */
function PrinterPageContent() {
  const { t, i18n } = useTranslation();
  const timeZone = useShopTimeZone();
  const toast = useToast();
  const { staff, role, can, support } = useCurrentStaff();
  const readOnly = useReadOnly();
  const desktop = useMediaQuery('(min-width: 768px)') && agentSetupSupported();
  const printer = useLiveQuery(
    async () =>
      ((await getDb().kv.get('printer'))?.value ?? null) as PrinterKv | null,
    [],
  );
  const printJobs =
    useLiveQuery(
      () =>
        getDb()
          .print_jobs.orderBy('created_at')
          .reverse()
          .limit(50)
          .toArray() as Promise<PrintJob[]>,
      [],
    ) ?? [];
  const [invoices, setInvoices] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (printJobs.length === 0) return;
    let alive = true;
    const db = getDb();
    const saleJobs = printJobs.filter(
      (job): job is typeof job & { sale_id: string } =>
        typeof job.sale_id === 'string' && job.sale_id !== '',
    );
    void db.sales
      .bulkGet(saleJobs.map((job) => job.sale_id))
      .then((sales) => {
        if (!alive) return;
        const next = new Map<string, string>();
        saleJobs.forEach((job, index) => {
          const sale = sales[index];
          if (sale) next.set(job.id, String(sale.invoice_no));
        });
        setInvoices(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [printJobs]);
  const jobs = useMemo(
    () =>
      printJobs.map((job) => ({
        job,
        invoice: invoices.get(job.id) ?? null,
      })),
    [printJobs, invoices],
  );
  const queued = jobs.filter(({ job }) => job.status === 'queued').length;
  const [wizard, setWizard] = useState(false);
  // Cashiers' settings.device covers display and language only (05 §6).
  const canUse = can('settings.device');
  const editable = canUse && role !== 'cashier';
  const deps = browserPrintDeps();
  const [agentHealth, setAgentHealth] = useState<AgentHealth | null>(null);

  useEffect(() => {
    // Keep the agent health even while the A4 transport is switched to system:
    // the "print via agent" toggle must be able to switch it back on.
    if (!printer?.agent) {
      setAgentHealth(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const health = await (deps.agent ?? httpAgentClient).health(
          printer.agent?.url ?? AGENT_URL,
        );
        if (!cancelled) setAgentHealth(health);
      } catch {
        if (!cancelled) setAgentHealth(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [deps.agent, printer?.agent?.url, printer?.agent]);

  const a4 = useA4PrintAction({
    onError: (message) => toast.push(message, 'error'),
    build: async () => {
      const doc = await testA4Document(getDb());
      return a4DocumentPngPages(doc);
    },
  });
  const update = (p: Partial<PrinterKv>) =>
    void setKv(getDb(), 'printer', { ...printer, ...p }).catch(() =>
      toast.push(t('errors.generic'), 'error'),
    );

  const run = async (what: 'test' | 'drawer') => {
    try {
      if (what === 'drawer' && readOnly) {
        toast.push(t('tenant.readOnly.blocked'), 'error');
        return;
      }
      if (what === 'test')
        await printTestPage(getDb(), printer ?? {}, deps, {
          // Test print is available to cashiers, but a drawer kick is not.
          drawer:
            can('drawer.open') &&
            !readOnly &&
            !support &&
            printer?.drawer !== false,
        });
      else await openDrawer(getDb(), deps, staff?.id ?? null);
      toast.push(
        t(what === 'test' ? 'printer.test_sent' : 'printer.drawer_opened'),
        'info',
      );
    } catch (err) {
      toast.push(t(`print.err_${errorCode(err)}`), 'error');
    }
  };

  if (printer === undefined) return null;
  const kind = printerKind(printer);
  const switchKind = (next: 'thermal' | 'a4') => {
    if (next === kind) return;
    const currentAgent = printer?.agent;
    if (next === 'a4') {
      const thermalTransport =
        kind === 'thermal' ? printer?.transport : printer?.thermal_transport;
      const thermalAgent =
        kind === 'thermal' &&
        printer?.transport === 'agent' &&
        printer.agent !== undefined
          ? {
              printerName: printer.agent.printerName,
              mode: printer.agent.mode,
            }
          : printer?.thermal_agent;
      const a4Agent =
        kind === 'a4' &&
        printer?.transport === 'agent' &&
        printer.agent !== undefined
          ? {
              printerName: printer.agent.printerName,
              mode: printer.agent.mode,
            }
          : printer?.a4_agent;
      // Only reuse the A4 queue when the current agent build advertises A4
      // support; otherwise fall back to the OS dialog and keep the queue saved.
      const useAgent =
        a4Agent !== undefined &&
        agentHealth !== null &&
        agentCompatibleFor('a4', agentHealth) &&
        currentAgent !== undefined;
      update({
        kind: 'a4',
        transport: useAgent ? 'agent' : 'system',
        ...(thermalTransport ? { thermal_transport: thermalTransport } : {}),
        thermal_agent: thermalAgent,
        ...(a4Agent ? { a4_agent: a4Agent } : {}),
        ...(useAgent && a4Agent && currentAgent
          ? { agent: { ...currentAgent, ...a4Agent } }
          : {}),
      });
      return;
    }
    const a4Agent =
      kind === 'a4' &&
      printer?.transport === 'agent' &&
      printer.agent !== undefined
        ? {
            printerName: printer.agent.printerName,
            mode: printer.agent.mode,
          }
        : printer?.a4_agent;
    update({
      kind: 'thermal',
      // No saved thermal transport means there was no thermal printer before the
      // A4 switch; leave it unset so the shell does not report a ready printer.
      transport: printer?.thermal_transport,
      ...(a4Agent ? { a4_agent: a4Agent } : {}),
      ...(printer?.thermal_agent && printer.agent
        ? {
            agent: {
              ...printer.agent,
              ...printer.thermal_agent,
            },
          }
        : {}),
    });
  };
  const lastFailed = latestUnresolvedFailed(jobs.map((entry) => entry.job));
  const where =
    printer?.transport === 'usb'
      ? (printer.usb?.name ?? 'USB')
      : printer?.transport === 'serial'
        ? t('printer.transport_serial')
        : printer?.transport === 'agent'
          ? (printer.agent?.printerName ?? t('printer.transport_agent'))
          : t('printer.transport_system');

  const paper = receiptPaper(printer);
  return (
    <SettingsPageLayout title={t('printer.title')} icon={<PrinterIcon />}>
      {editable ? (
        <section
          className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-4"
          aria-labelledby="printer-kind"
        >
          <h2 id="printer-kind" className="text-title font-semibold">
            {t('printer.kind')}
          </h2>
          <div className="grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              aria-pressed={kind === 'thermal'}
              disabled={Boolean(wizard)}
              className={`flex min-h-14 flex-col items-start gap-1 rounded-card border p-3 text-start transition-colors disabled:opacity-60 ${
                kind === 'thermal'
                  ? 'border-primary bg-primary-subtle text-primary-subtle-ink'
                  : 'border-border bg-surface hover:bg-surface-2'
              }`}
              onClick={() => switchKind('thermal')}
            >
              <span className="flex w-full items-center justify-between gap-2 font-medium">
                {t('printer.kind_thermal')}
                {kind === 'thermal' ? (
                  <CheckIcon aria-hidden="true" className="size-4 shrink-0" />
                ) : null}
              </span>
              <span
                className={`text-small ${
                  kind === 'thermal'
                    ? 'text-primary-subtle-ink'
                    : 'text-text-muted'
                }`}
              >
                {t('printer.kind_thermal_hint')}
              </span>
            </button>
            <button
              type="button"
              aria-pressed={kind === 'a4'}
              disabled={Boolean(wizard)}
              className={`flex min-h-14 flex-col items-start gap-1 rounded-card border p-3 text-start transition-colors disabled:opacity-60 ${
                kind === 'a4'
                  ? 'border-primary bg-primary-subtle text-primary-subtle-ink'
                  : 'border-border bg-surface hover:bg-surface-2'
              }`}
              onClick={() => switchKind('a4')}
            >
              <span className="flex w-full items-center justify-between gap-2 font-medium">
                {t('printer.kind_a4')}
                {kind === 'a4' ? (
                  <CheckIcon aria-hidden="true" className="size-4 shrink-0" />
                ) : null}
              </span>
              <span
                className={`text-small ${
                  kind === 'a4' ? 'text-primary-subtle-ink' : 'text-text-muted'
                }`}
              >
                {t('printer.kind_a4_hint')}
              </span>
            </button>
          </div>
          <p className="text-small text-text-muted">
            {t('printer.a4_switch_hint')}
          </p>
        </section>
      ) : null}
      <section
        className="flex flex-col gap-2 rounded-card border border-divider bg-surface p-4"
        aria-labelledby="printer-status"
      >
        <h2 id="printer-status" className="text-title font-semibold">
          {t('printer.status')}
        </h2>
        <p data-testid="printer-summary">
          {kind === 'a4'
            ? printer?.transport === 'agent' && printer.agent
              ? t('printer.a4_summary_agent', {
                  where: printer.agent.printerName,
                })
              : t('printer.a4_summary')
            : printer?.transport
              ? paper.paperMm !== paper.printMm
                ? t('printer.summary_narrow', {
                    where,
                    paper: paper.paperMm,
                    print: paper.printWidthMm,
                    chars: paper.charsPerLine,
                  })
                : t('printer.summary', {
                    where,
                    mm: paper.paperMm,
                    chars: paper.charsPerLine,
                  })
              : t('printer.none')}
        </p>
        {kind !== 'a4' && lastFailed ? (
          <p className="text-small text-danger">
            {t('printer.last_error', {
              reason: t(`print.err_${lastFailed.error ?? 'FAILED'}`),
            })}
          </p>
        ) : null}
        {printer?.transport === 'agent' ? (
          <p className="text-small text-text-muted" data-testid="agent-status">
            {agentHealth
              ? agentCompatibleFor(
                  kind === 'a4' ? 'a4' : 'thermal',
                  agentHealth,
                )
                ? `${t('printer.agent_running')} · ${t(
                    'printer.agent_version',
                    { version: agentHealth.version },
                  )}`
                : t('printer.agent_outdated')
              : t('printer.agent_stopped')}
          </p>
        ) : null}
        <p className="text-small text-text-muted">{t('printer.never_loses')}</p>
        {wizard ? null : editable ? (
          <div className="flex flex-wrap gap-2">
            {kind === 'a4' ? (
              <button
                type="button"
                className={buttonPrimary}
                onClick={() => void a4.start()}
              >
                {t('printer.a4_test')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={buttonPrimary}
                  onClick={() => setWizard(true)}
                >
                  {t('printer.setup')}
                </button>
                {printer?.transport ? (
                  <button
                    type="button"
                    className={buttonQuiet}
                    onClick={() => void run('test')}
                  >
                    {t('printer.test_print')}
                  </button>
                ) : null}
                {printer?.transport &&
                can('drawer.open') &&
                !readOnly &&
                printer.transport !== 'system' &&
                !(
                  printer.transport === 'agent' && printer.agent?.mode !== 'raw'
                ) ? (
                  <button
                    type="button"
                    className={buttonQuiet}
                    onClick={() => void run('drawer')}
                  >
                    {t('printer.open_drawer')}
                  </button>
                ) : null}
              </>
            )}
          </div>
        ) : (
          <p className="text-small text-text-muted">{t('printer.ask_owner')}</p>
        )}
        {!editable && canUse && printer?.transport ? (
          <button
            type="button"
            className={`${buttonQuiet} self-start`}
            onClick={() => void (kind === 'a4' ? a4.start() : run('test'))}
          >
            {kind === 'a4' ? t('printer.a4_test') : t('printer.test_print')}
          </button>
        ) : null}
        <details className="text-small">
          <summary className="cursor-pointer text-primary">
            {t('printer.which')}
          </summary>
          <p className="mt-1">{t('printer.which_body')}</p>
        </details>
      </section>

      {wizard ? (
        <PrinterWizard
          current={printer}
          a4={kind === 'a4'}
          onDone={() => setWizard(false)}
        />
      ) : null}

      {printer?.transport && editable && !wizard ? (
        kind === 'a4' ? (
          <section
            className="flex flex-col gap-1 rounded-card border border-divider bg-surface p-4"
            aria-labelledby="printer-options"
          >
            <h2 id="printer-options" className="text-title font-semibold">
              {t('printer.a4_options')}
            </h2>
            <Toggle
              label={t('printer.a4_amount_words')}
              checked={printer.a4?.amount_words !== false}
              onChange={(v) =>
                update({ a4: { ...printer.a4, amount_words: v } })
              }
            />
            <Toggle
              label={t('printer.print_logo')}
              checked={printer.print_logo !== false}
              onChange={(v) => update({ print_logo: v })}
            />
            {printer.agent?.mode === 'driver' ? (
              <Toggle
                label={t('printer.a4_via_agent')}
                checked={printer.transport === 'agent'}
                disabled={
                  printer.transport !== 'agent' &&
                  (!printer.a4_agent || !agentCompatibleFor('a4', agentHealth))
                }
                onChange={(v) => {
                  if (!v) {
                    update({ transport: 'system' });
                    return;
                  }
                  if (printer.transport === 'agent') return;
                  if (printer.a4_agent && printer.agent)
                    update({
                      transport: 'agent',
                      agent: { ...printer.agent, ...printer.a4_agent },
                    });
                }}
              />
            ) : null}
            {desktop ? (
              <button
                type="button"
                className={`${buttonQuiet} mt-2 self-start`}
                onClick={() => setWizard(true)}
              >
                {t('printer.a4_agent_setup')}
              </button>
            ) : (
              <p className="text-small text-text-muted">
                {t('printer.a4_agent_desktop_only')}
              </p>
            )}
            <p className="text-small text-text-muted">{t('printer.a4_note')}</p>
          </section>
        ) : (
          <section
            className="flex flex-col gap-1 rounded-card border border-divider bg-surface p-4"
            aria-labelledby="printer-options"
          >
            <h2 id="printer-options" className="text-title font-semibold">
              {t('printer.options')}
            </h2>
            <Toggle
              label={t('printer.auto_print')}
              checked={printer.auto_print !== false}
              onChange={(v) => update({ auto_print: v })}
            />
            <Toggle
              label={t('printer.print_logo')}
              checked={printer.print_logo !== false}
              onChange={(v) => update({ print_logo: v })}
            />
            <Toggle
              label={t('printer.print_day_close')}
              checked={printer.print_day_close !== false}
              onChange={(v) => update({ print_day_close: v })}
            />
            <Toggle
              label={t('printer.print_qr')}
              checked={printer.qr === true}
              onChange={(v) => update({ qr: v })}
            />
            <Toggle
              label={t('printer.drawer_cash')}
              checked={printer.drawer !== false}
              onChange={(v) => update({ drawer: v })}
            />
            <label className="flex min-h-11 items-center justify-between gap-3">
              <span>{t('printer.copies')}</span>
              <select
                className={selectClass}
                value={printer.copies ?? 1}
                onChange={(e) => update({ copies: Number(e.target.value) })}
              >
                {[1, 2, 3].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-h-11 items-center justify-between gap-3">
              <span>{t('printer.drawer_pin')}</span>
              <select
                className={selectClass}
                value={printer.drawer_pin ?? 2}
                onChange={(e) =>
                  update({ drawer_pin: Number(e.target.value) as 2 | 5 })
                }
              >
                <option value={2}>2</option>
                <option value={5}>5</option>
              </select>
            </label>
            <label className="flex min-h-11 items-center justify-between gap-3">
              <span>{t('printer.cut')}</span>
              <select
                className={selectClass}
                value={printer.cut ?? 'partial'}
                onChange={(e) =>
                  update({ cut: e.target.value as PrinterKv['cut'] })
                }
              >
                {(['partial', 'full', 'none'] as const).map((c) => (
                  <option key={c} value={c}>
                    {t(`printer.cut_${c}`)}
                  </option>
                ))}
              </select>
            </label>
          </section>
        )
      ) : null}

      {kind === 'thermal' ? (
        <section
          className="overflow-hidden rounded-card border border-divider bg-surface"
          aria-labelledby="recent-prints"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-divider px-4 py-3">
            <h2 id="recent-prints" className="text-title font-semibold">
              {t('printer.recent')}
            </h2>
            {queued > 0 ? (
              <button
                type="button"
                className={buttonQuiet}
                onClick={() => {
                  void cancelQueuedPrintJobs(getDb())
                    .then((count) =>
                      toast.push(
                        t('printer.cancelled_many', { count }),
                        'info',
                      ),
                    )
                    .catch(() => toast.push(t('errors.generic'), 'error'));
                }}
              >
                {t('printer.cancel_waiting', { count: queued })}
              </button>
            ) : null}
          </div>
          {jobs.length === 0 ? (
            <EmptyState
              variant="plain"
              icon={<PrinterIcon />}
              message={t('printer.recent_empty')}
            />
          ) : null}
          {jobs.length > 0 ? (
            <ul className="flex flex-col divide-y divide-divider">
              {jobs.map(({ job, invoice }) => (
                <li
                  key={job.id}
                  data-testid="print-job"
                  className="flex flex-wrap items-center gap-2 p-3"
                >
                  <span className="flex-1">
                    {invoice
                      ? t('printer.job_bill', { invoice })
                      : t(`printer.kind_${job.kind}`)}
                    {job.reprint ? ` · ${t('printer.reprint')}` : ''}
                    <span className="block text-small text-text-muted">
                      {timeOf(job.created_at, i18n.language, timeZone)}
                    </span>
                  </span>
                  <span
                    className={
                      job.status === 'failed'
                        ? 'text-danger'
                        : 'text-text-muted'
                    }
                  >
                    {job.status === 'failed'
                      ? t(`print.err_${job.error ?? 'FAILED'}`)
                      : t(`printer.status_${job.status}`)}
                  </span>
                  {job.status === 'failed' ? (
                    <button
                      type="button"
                      className={buttonQuiet}
                      onClick={() =>
                        void retryPrintJob(getDb(), job.id).catch(() =>
                          toast.push(t('errors.generic'), 'error'),
                        )
                      }
                    >
                      {t('done.retry')}
                    </button>
                  ) : null}
                  {job.status === 'queued' ? (
                    <button
                      type="button"
                      className={buttonQuiet}
                      onClick={() => {
                        void cancelPrintJob(getDb(), job.id)
                          .then((cancelled) => {
                            if (cancelled)
                              toast.push(t('printer.cancelled'), 'info');
                          })
                          .catch(() =>
                            toast.push(t('errors.generic'), 'error'),
                          );
                      }}
                    >
                      {t('printer.cancel')}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : (
        <p className="text-small text-text-muted">
          {t('printer.a4_recent_note')}
        </p>
      )}
      {a4.dialog}
    </SettingsPageLayout>
  );
}

export function PrinterPage() {
  return (
    <AreaStrings area="office">
      <PrinterPageContent />
    </AreaStrings>
  );
}
