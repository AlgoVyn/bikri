/** Settings → Sync (screens/17, T-036): status, failed ops, conflicts, Sync now. */

import type { OutboxEntry } from '@bikri/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import {
  buttonDangerQuiet,
  buttonPrimary,
  buttonQuiet,
} from '../components/classes.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import { CloudIcon } from '../components/icons.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { getKv, getRuntimeKv } from '../data/kv.ts';
import { deviceInfo } from '../data/localTenant.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import {
  type RecoveryGroup,
  recoverSales,
  recoveryGroups,
  retryReplacementSale,
} from '../data/saleRecovery.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { auditLog, writeAction, writeScope } from '../data/write.ts';
import { AreaStrings } from '../i18n/areas.tsx';
import { formatTimestamp } from '../lib/date.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { syncNow } from '../sync/engine.ts';
import { readOutboxCounts } from '../sync/outbox.ts';
import {
  DiscardChangedError,
  discardFailed,
  retryFailed,
} from '../sync/push.ts';
import { OwnerSigninRequired, shopRequest } from '../sync/shopApi.ts';
import { useSyncState } from '../sync/state.ts';
import { SettingsPageLayout } from './Layout.tsx';
import { shopErrorMessage, useShopAdmin } from './OwnerSignin.tsx';

export function formatWhen(
  lang: string,
  at: number | null | undefined,
  timeZone = 'Asia/Karachi',
): string {
  if (!at) return '—';
  return formatTimestamp(at, lang, timeZone, 'datetime');
}

function SyncPageContent() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const timeZone = useShopTimeZone();
  const db = getDb();
  const { staff, role } = useCurrentStaff();
  const staffId = staff ? String(staff.id) : null;
  const { run, dialog } = useShopAdmin(db, staffId);
  const sync = useSyncState(
    useShallow((state) => ({
      phase: state.phase,
      lastSyncAt: state.lastSyncAt,
      quotaUntil: state.quotaUntil,
      error: state.error,
    })),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rebuildBusy, setRebuildBusy] = useState(false);
  const [rebuildOpen, setRebuildOpen] = useState(false);
  const [replacement, setReplacement] = useState<OutboxEntry | null>(null);
  const [review, setReview] = useState<RecoveryGroup[] | null>(null);
  const [storage, setStorage] = useState<{
    usage: number;
    persisted: boolean;
  } | null>(null);
  const [discardTarget, setDiscardTarget] = useState<OutboxEntry[] | null>(
    null,
  );
  const [fileRemoveTarget, setFileRemoveTarget] = useState<number | null>(null);
  const data = useLiveQuery(
    () =>
      safeDbQuery(async () => {
        const activeDb = getDb();
        const [
          outboxCounts,
          failed,
          conflicts,
          device,
          lastSync,
          status,
          token,
          pullErrors,
          failedFiles,
        ] = await Promise.all([
          readOutboxCounts(activeDb),
          activeDb.outbox.where('status').equals('failed').toArray(),
          activeDb.sync_conflicts
            .where('resolution')
            .equals('needs_owner')
            .toArray(),
          deviceInfo(activeDb),
          getRuntimeKv<number | null>(activeDb, 'last_sync_at', null),
          getKv<{ status: string } | null>(activeDb, 'tenant_status', null),
          getKv<string | null>(activeDb, 'device_token', null),
          getKv<{ tbl: string; id: string; message: string; at: number }[]>(
            activeDb,
            'pull_errors',
            [],
          ),
          activeDb.file_queue.where('status').equals('failed').toArray(),
        ]);
        return {
          pending: outboxCounts.pending + outboxCounts.sending,
          failed,
          conflicts,
          device,
          lastSync,
          readOnly: status?.status === 'read_only',
          enrolled: Boolean(token),
          pullErrors,
          failedFiles,
        };
      }, undefined),
    [db],
  );

  useEffect(() => {
    void (async () => {
      try {
        const est = await navigator.storage?.estimate?.();
        const persisted = (await navigator.storage?.persisted?.()) ?? false;
        setStorage({ usage: est?.usage ?? 0, persisted });
      } catch {
        // StorageManager can be missing or reject in private webviews.
        setStorage({ usage: 0, persisted: false });
      }
    })();
  }, []);

  const readOnly = useReadOnly();
  if (!data) return null;
  const owner = role === 'owner';
  const eligible =
    owner && !readOnly && data.enrolled && data.device
      ? recoveryGroups(data.failed, data.device.id)
      : [];

  const openDiscard = async (entry: OutboxEntry) => {
    try {
      // The dialog reviews the whole transaction membership, not just the clicked row.
      const rows = await db.outbox.where('tx_id').equals(entry.tx_id).toArray();
      const current = rows.find((row) => row.op_id === entry.op_id);
      if (current === undefined || current.status !== 'failed') {
        setError(t('syncpage.discard_changed'));
        return;
      }
      setDiscardTarget(rows);
    } catch {
      setError(t('errors.generic'));
    }
  };

  const discard = async (entries: OutboxEntry[]) => {
    let removed: OutboxEntry[];
    try {
      // Pass the reviewed entries themselves: discardFailed compares their op ids,
      // statuses and membership under the write lock, so a Retry-then-fail while the
      // dialog is open cannot make it delete a new document.
      removed = await discardFailed(db, entries);
    } catch (err) {
      setError(
        err instanceof DiscardChangedError
          ? t('syncpage.discard_changed')
          : t('errors.generic'),
      );
      return;
    }
    if (removed.length === 0) {
      setError(t('syncpage.discard_changed'));
      return;
    }
    // A read-only/support till cannot push, so a synced audit row would sit in the
    // outbox forever and block Leave Shop. The discard itself is local-only.
    if (!readOnly)
      await writeAction(
        db,
        (w) =>
          auditLog(w, {
            action: 'sync_ops_discarded',
            entity: 'outbox',
            entity_id: removed[0]?.op_id ?? data.device?.id ?? 'outbox',
            before_json: JSON.stringify(
              removed.map((e) => ({
                op_id: e.op_id,
                tbl: e.tbl,
                row_id: e.row_id,
                error: e.last_error,
              })),
            ),
            after_json: null,
            device_id: data.device?.id ?? null,
            staff_id: staffId,
            created_at: w.now,
          }),
        {
          actor: staffId,
          tables: writeScope('audit_log'),
        },
      ).catch(() => setError(t('errors.generic')));
  };

  const acknowledge = (id: string) =>
    run(async () => {
      if (!staffId) return;
      await shopRequest(
        db,
        staffId,
        `/conflicts/${encodeURIComponent(id)}/acknowledge`,
        { method: 'POST', json: {} },
      );
      await syncNow();
    }).catch((e) => {
      if (!(e instanceof OwnerSigninRequired)) setError(shopErrorMessage(t, e));
    });

  return (
    <SettingsPageLayout title={t('syncpage.title')} icon={<CloudIcon />}>
      <div className="flex flex-col gap-4" data-testid="sync-page">
        {!data.enrolled ? (
          <p className="text-text-muted">{t('syncpage.not_enrolled')}</p>
        ) : null}
        {data.pullErrors.length > 0 ? (
          <div
            role="status"
            className="rounded-control bg-warning-subtle p-3 text-small text-warning-subtle-ink"
          >
            <p>
              {t('syncpage.pull_errors', { count: data.pullErrors.length })}
            </p>
            <ul className="mt-1 list-inside list-disc">
              {data.pullErrors.slice(-3).map((row) => (
                <li key={`${row.at}-${row.tbl}-${row.id}`}>
                  {row.tbl} · {row.id} · {row.message}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-card border border-divider bg-surface p-4">
          <dt className="text-text-muted">{t('syncpage.last_sync')}</dt>
          <dd>
            {formatWhen(
              i18n.language,
              sync.lastSyncAt ?? data.lastSync,
              timeZone,
            )}
          </dd>
          <dt className="text-text-muted">{t('syncpage.waiting')}</dt>
          <dd data-testid="sync-pending">{data.pending}</dd>
          <dt className="text-text-muted">{t('syncpage.device')}</dt>
          <dd>
            {data.device ? `${data.device.name} · ${data.device.code}` : '—'}
          </dd>
          <dt className="text-text-muted">{t('syncpage.storage')}</dt>
          <dd>
            {storage
              ? t('syncpage.storage_value', {
                  mb: (storage.usage / 1_048_576).toFixed(1),
                  persisted: storage.persisted
                    ? t('syncpage.persisted_yes')
                    : t('syncpage.persisted_no'),
                })
              : '—'}
          </dd>
        </dl>
        {sync.phase === 'quota' && sync.quotaUntil ? (
          <p
            role="status"
            className="rounded-control bg-warning-subtle p-3 text-warning-subtle-ink"
          >
            {t('syncpage.quota', {
              time: formatWhen(i18n.language, sync.quotaUntil, timeZone),
            })}
          </p>
        ) : null}
        {data.readOnly && data.pending > 0 ? (
          <p
            role="status"
            className="rounded-control bg-warning-subtle p-3 text-warning-subtle-ink"
          >
            {t('syncpage.read_only_waiting')}
          </p>
        ) : null}
        {sync.phase === 'offline' ? (
          <p
            role="status"
            className="rounded-control bg-warning-subtle p-3 text-small text-warning-subtle-ink"
          >
            {t('shell.sync_detail_offline', { count: data.pending })}
          </p>
        ) : null}
        {sync.phase === 'error' && sync.error ? (
          <p role="alert" className="text-danger">
            {t('syncpage.problem', { message: sync.error })}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-danger">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={buttonPrimary}
            disabled={busy || rebuildBusy || !data.enrolled}
            onClick={() => {
              setBusy(true);
              void syncNow()
                .catch(() => setError(t('errors.generic')))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? t('shell.sync_syncing') : t('syncpage.sync_now')}
          </button>
          {owner ? (
            <button
              type="button"
              className={buttonQuiet}
              data-testid="rebuild-local-data"
              disabled={busy || rebuildBusy}
              onClick={() => setRebuildOpen(true)}
            >
              {t('syncpage.rebuild_local_data')}
            </button>
          ) : null}
        </div>

        {data.failed.length > 0 ? (
          <section className="flex flex-col gap-2">
            <h2 className="text-title font-semibold">
              {t('syncpage.failed_title', { count: data.failed.length })}
            </h2>
            {eligible.length > 0 ? (
              <button
                type="button"
                className={buttonQuiet}
                disabled={busy || rebuildBusy}
                onClick={() => setReview(eligible)}
              >
                {t('syncpage.recover')}
              </button>
            ) : null}
            <ul className="flex flex-col divide-y divide-divider rounded-card border border-divider bg-surface">
              {data.failed.map((e) => (
                <li
                  key={e.seq}
                  className="flex flex-wrap items-center justify-between gap-2 p-3"
                  data-testid="failed-op"
                >
                  <span>
                    {e.tbl} · {e.kind} ·{' '}
                    <span className="text-danger">{e.last_error ?? '—'}</span>
                  </span>
                  <span className="flex gap-2">
                    {e.last_error === 'SALE_VOID_CONFLICT' ? (
                      owner && !readOnly && e.tbl === 'sales' ? (
                        <button
                          type="button"
                          className={buttonQuiet}
                          onClick={() => setReplacement(e)}
                        >
                          {t('syncpage.retry_replacement')}
                        </button>
                      ) : null
                    ) : (
                      <button
                        type="button"
                        className={buttonQuiet}
                        onClick={() => {
                          const seq = e.seq;
                          if (typeof seq === 'number')
                            void retryFailed(db, [seq]).catch(() =>
                              setError(t('errors.generic')),
                            );
                        }}
                      >
                        {t('syncpage.retry')}
                      </button>
                    )}
                    {owner ? (
                      <button
                        type="button"
                        className={buttonDangerQuiet}
                        onClick={() => void openDiscard(e)}
                      >
                        {t('syncpage.discard')}
                      </button>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {data.failedFiles.length > 0 ? (
          <section className="flex flex-col gap-2" data-testid="failed-files">
            <h2 className="text-title font-semibold">
              {t('syncpage.files_title', {
                count: data.failedFiles.length,
              })}
            </h2>
            <p className="text-small text-text-muted">
              {t('syncpage.files_hint')}
            </p>
            <ul className="flex flex-col divide-y divide-divider rounded-card border border-divider bg-surface">
              {data.failedFiles.map((e) => (
                <li
                  key={e.id}
                  className="flex flex-wrap items-center justify-between gap-2 p-3"
                >
                  <span>
                    {t(`syncpage.file_kind_${e.kind}`)} · {e.target_id}
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className={buttonQuiet}
                      onClick={() => {
                        if (e.id === undefined) return;
                        void db.file_queue
                          .update(e.id, {
                            status: 'pending',
                            // Legacy entries queued before the permission check did
                            // not carry a staff id; retry as the unlocked profile.
                            staff_id: staffId ?? e.staff_id ?? null,
                          })
                          .then(() => syncNow())
                          .catch(() => setError(t('errors.generic')));
                      }}
                    >
                      {t('syncpage.file_retry')}
                    </button>
                    {owner ? (
                      <button
                        type="button"
                        className={buttonQuiet}
                        onClick={() =>
                          e.id === undefined
                            ? undefined
                            : setFileRemoveTarget(e.id)
                        }
                      >
                        {t('syncpage.file_remove')}
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section className="overflow-hidden rounded-card border border-divider bg-surface">
          <h2 className="border-b border-divider px-4 py-3 text-title font-semibold">
            {t('syncpage.conflicts_title')}
          </h2>
          {data.conflicts.length === 0 ? (
            <EmptyState
              variant="plain"
              icon={<CloudIcon />}
              message={t('syncpage.no_conflicts')}
            />
          ) : (
            <ul className="flex flex-col divide-y divide-divider">
              {data.conflicts.map((c) => (
                <li
                  key={String(c.id)}
                  className="flex flex-wrap items-center justify-between gap-2 p-3"
                  data-testid="conflict"
                >
                  <span>
                    {t(`syncpage.conflict_${String(c.kind)}`, {
                      defaultValue: String(c.kind),
                    })}{' '}
                    · {String(c.tbl)} ·{' '}
                    {formatWhen(i18n.language, Number(c.at), timeZone)}
                  </span>
                  {owner && data.device?.is_admin && !readOnly ? (
                    <button
                      type="button"
                      className={buttonQuiet}
                      onClick={() => void acknowledge(String(c.id))}
                    >
                      {t('syncpage.acknowledge')}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
        {dialog}
      </div>
      <ConfirmDialog
        open={replacement !== null && owner && !readOnly}
        onOpenChange={(open) => {
          if (!open) setReplacement(null);
        }}
        title={t('syncpage.retry_replacement')}
        body={t('syncpage.retry_replacement_body', {
          invoice: replacement ? discardLabel(replacement) : '',
        })}
        confirmLabel={t('syncpage.retry_replacement')}
        onConfirm={() => {
          if (!replacement || !owner || !staffId || readOnly) return;
          setBusy(true);
          setError(null);
          void retryReplacementSale(
            db,
            staffId,
            replacement,
            t('syncpage.retry_replacement_reason'),
          )
            .then(() => syncNow())
            .catch(() => setError(t('errors.generic')))
            .finally(() => setBusy(false));
        }}
      />
      <ConfirmDialog
        open={review !== null && owner && !readOnly}
        onOpenChange={(open) => {
          if (!open) setReview(null);
        }}
        title={t('syncpage.recover')}
        body={t('syncpage.recover_body', {
          sales: review?.filter((g) => g.header.tbl === 'sales').length ?? 0,
          closes:
            review?.filter((g) => g.header.tbl === 'day_closes').length ?? 0,
          invoices: review
            ?.filter((g) => g.header.tbl === 'sales')
            .map(({ header }) =>
              [discardLabel(header), header.row?.business_date]
                .filter(Boolean)
                .join(' · '),
            )
            .join(', '),
        })}
        confirmLabel={t('syncpage.recover_confirm')}
        onConfirm={() => {
          if (!review || !owner || !staffId || readOnly) return;
          setBusy(true);
          setError(null);
          void recoverSales(db, staffId, review)
            .then(() => syncNow())
            .catch(() => setError(t('errors.generic')))
            .finally(() => setBusy(false));
        }}
      />
      <ConfirmDialog
        open={fileRemoveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setFileRemoveTarget(null);
        }}
        title={t('syncpage.file_remove_title')}
        body={t('syncpage.file_remove_body')}
        confirmLabel={t('syncpage.file_remove')}
        onConfirm={() => {
          if (fileRemoveTarget !== null)
            void db.file_queue
              .delete(fileRemoveTarget)
              .catch(() => setError(t('errors.generic')));
          setFileRemoveTarget(null);
        }}
      />
      <ConfirmDialog
        open={rebuildOpen}
        onOpenChange={setRebuildOpen}
        title={t('syncpage.rebuild_title')}
        body={t('syncpage.rebuild_body')}
        confirmLabel={t('syncpage.rebuild_local_data')}
        onConfirm={() => {
          setRebuildOpen(false);
          setRebuildBusy(true);
          void (async () => {
            try {
              await syncNow();
              const { rebuildLocalData } = await import(
                '../data/cacheMaintenance.ts'
              );
              await rebuildLocalData(db, {
                deviceId: data.device?.id ?? null,
                staffId,
              });
              toast.push(t('syncpage.rebuild_done'), 'info');
            } catch {
              setError(t('errors.generic'));
            } finally {
              setRebuildBusy(false);
            }
          })();
        }}
      />
      <ConfirmDialog
        open={discardTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDiscardTarget(null);
        }}
        title={t('syncpage.discard_title')}
        body={t('syncpage.discard_body', {
          what: discardLabel(discardTarget ?? []),
        })}
        confirmLabel={t('syncpage.discard_confirm')}
        onConfirm={() => {
          if (discardTarget !== null) void discard(discardTarget);
          setDiscardTarget(null);
        }}
      />
    </SettingsPageLayout>
  );
}

/** The invoice (for ledger rows) or the table/kind for a failed outbox row. */
function discardLabel(entries: OutboxEntry[] | OutboxEntry): string {
  const list = Array.isArray(entries) ? entries : [entries];
  const entry =
    list.find((row) => {
      const invoice = row.row?.invoice_no;
      return typeof invoice === 'string' && invoice !== '';
    }) ?? list[0];
  if (!entry) return '';
  const invoice = entry.row?.invoice_no;
  if (typeof invoice === 'string' && invoice !== '') return invoice;
  return `${entry.tbl} · ${entry.kind}`;
}

export function SyncPage() {
  return (
    <AreaStrings area="office">
      <SyncPageContent />
    </AreaStrings>
  );
}
