import { businessDate } from '@bikri/core';
import { Link } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
  buttonQuiet,
  pageClass,
} from '../components/classes.ts';
import { UdhaarIcon } from '../components/icons.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import { SubpageHeader } from '../components/SubpageHeader.tsx';
import {
  customerContactName,
  customerGreetingName,
} from '../data/customers.ts';
import { getDb } from '../data/db.ts';
import { shopTimeZone } from '../data/shopTimeZone.ts';
import {
  type ChaseGroupKey,
  type ChaseRow,
  chaseCsv,
  chaseList,
  refreshPromises,
  reminderLink,
  reminderMessage,
} from '../data/udhaar.ts';
import { downloadText } from '../lib/download.ts';
import {
  ageDaysText,
  balanceTone,
  dateText,
  groupLabel,
  timeText,
} from '../lib/udhaarFormat.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { PromiseDialog } from './PromiseDialog.tsx';
import { ReceivePaymentDialog } from './ReceivePaymentDialog.tsx';

/** Rows rendered per group before the user asks for the rest. */
const CHASE_PAGE = 25;

/** Chase list (screens/12): promises due, then oldest unpaid age groups. */
export function ChaseList() {
  const { t, i18n } = useTranslation();
  const { can, staff } = useCurrentStaff();
  const readOnly = useReadOnly();
  const canEditPromises = can('party.edit');
  const [selected, setSelected] = useState<ChaseRow | null>(null);
  const [dialog, setDialog] = useState<'promise' | 'receive' | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<ChaseGroupKey>>(
    new Set(),
  );

  useEffect(() => {
    if (!canEditPromises || readOnly) return;
    void (async () => {
      const db = getDb();
      const tz = await shopTimeZone(db);
      await refreshPromises(db, {
        today: businessDate(Date.now(), tz),
        actor: staff?.id ?? null,
      });
    })().catch(() => undefined);
  }, [canEditPromises, staff?.id, readOnly]);

  const data = useLiveQuery(async () => {
    const db = getDb();
    const tz = await shopTimeZone(db);
    const today = businessDate(Date.now(), tz);
    const shop = await db.shop.get('shop');
    return {
      ...(await chaseList(db, { today })),
      tz,
      today,
      shopName: String(shop?.name ?? ''),
    };
  }, []);

  const remind = (row: ChaseRow) => {
    if (!data) return;
    const link = reminderLink(
      String(row.customer.customer.phone ?? ''),
      reminderMessage(i18n.language as 'en' | 'ur' | 'roman-ur', {
        name: customerGreetingName(row.customer.customer),
        shop: data.shopName,
        balance: row.customer.balance,
        date: dateText(data.today, i18n.language, data.tz),
      }),
    );
    if (link) window.open(link, '_blank', 'noopener');
  };

  return (
    <div className={pageClass('standard')}>
      <SubpageHeader
        backTo="/udhaar"
        backLabel={t('office.udhaar.back_customers')}
        icon={<UdhaarIcon />}
        title={t('office.udhaar.chase_title')}
        actions={
          can('export.data') && data ? (
            <button
              type="button"
              className={buttonQuiet}
              onClick={() =>
                downloadText(
                  'bikri-chase.csv',
                  chaseCsv(data, (key) => groupLabel(t, key), data.tz),
                )
              }
            >
              {t('office.udhaar.export_csv')}
            </button>
          ) : null
        }
      />

      {data ? (
        <p
          data-testid="chase-total"
          className="rounded-card border border-divider bg-surface p-3 text-small"
        >
          {t('office.udhaar.total_owed')}:{' '}
          <span className="text-title font-semibold">
            <MoneyText paisa={data.total} />
          </span>
        </p>
      ) : null}

      {data && data.groups.length === 0 ? (
        <p className="rounded-card border border-divider bg-surface p-4 text-center text-text-muted">
          {t('office.udhaar.no_chase')}
        </p>
      ) : null}

      {data?.groups.map((group, groupIndex) => {
        const visible = expanded.has(group.key)
          ? group.rows
          : group.rows.slice(0, CHASE_PAGE);
        return (
          <section key={group.key} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-divider pb-1">
              <h2 className="text-title font-semibold">
                {groupLabel(t, group.key)}
              </h2>
              <p className="text-small text-text-muted">
                <MoneyText paisa={group.total} />
              </p>
            </div>
            <ul className="flex flex-col rounded-card border border-divider bg-surface">
              {visible.map((row, rowIndex) => (
                <li
                  key={row.customer.customer.id}
                  className="flex min-h-11 flex-wrap items-center gap-2 border-b border-divider p-2 last:border-0"
                >
                  <Link
                    to="/udhaar/$customerId"
                    params={{ customerId: row.customer.customer.id }}
                    className="flex min-h-11 min-w-0 flex-[2_1_12rem] flex-col justify-center hover:underline"
                  >
                    <span className="block truncate font-medium">
                      {String(row.customer.customer.name)}
                    </span>
                    {customerContactName(row.customer.customer) ? (
                      <span className="block truncate text-small text-text-muted">
                        {customerContactName(row.customer.customer)}
                      </span>
                    ) : null}
                    <span className="block text-small text-text-muted">
                      {ageDaysText(t, row.ageDays)}
                      {row.lastPaymentAt
                        ? ` · ${timeText(row.lastPaymentAt, i18n.language, data.tz)}`
                        : ''}
                    </span>
                  </Link>
                  <span
                    className={`min-w-0 flex-[1_1_7rem] whitespace-nowrap text-start text-small font-semibold max-sm:basis-full max-sm:text-start ${balanceTone(row.customer.balance)}`}
                  >
                    <MoneyText paisa={row.customer.balance} />
                  </span>
                  <span className="grid w-full grid-cols-2 gap-1 sm:w-auto sm:grid-cols-4">
                    <button
                      type="button"
                      className={buttonQuiet}
                      disabled={!String(row.customer.customer.phone ?? '')}
                      onClick={() => remind(row)}
                    >
                      {t('office.udhaar.remind')}
                    </button>
                    {row.customer.customer.phone ? (
                      <a
                        className={buttonQuiet}
                        href={`tel:${String(row.customer.customer.phone)}`}
                      >
                        {t('office.udhaar.call')}
                      </a>
                    ) : null}
                    {can('party.edit') && !readOnly ? (
                      <button
                        type="button"
                        className={buttonQuiet}
                        onClick={() => {
                          setSelected(row);
                          setDialog('promise');
                        }}
                      >
                        {t('office.udhaar.promise')}
                      </button>
                    ) : null}
                    {can('payment.receive') && !readOnly ? (
                      <button
                        type="button"
                        className={
                          groupIndex === 0 && rowIndex === 0
                            ? buttonPrimary
                            : buttonQuiet
                        }
                        onClick={() => {
                          setSelected(row);
                          setDialog('receive');
                        }}
                      >
                        {t('office.udhaar.receive')}
                      </button>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
            {group.rows.length > CHASE_PAGE && !expanded.has(group.key) ? (
              <button
                type="button"
                className={buttonQuiet}
                onClick={() =>
                  setExpanded((current) => new Set([...current, group.key]))
                }
              >
                {t('office.udhaar.show_more')}
              </button>
            ) : null}
          </section>
        );
      })}

      {selected ? (
        <>
          <PromiseDialog
            open={dialog === 'promise'}
            onOpenChange={(open) => setDialog(open ? 'promise' : null)}
            customerId={selected.customer.customer.id}
            customerName={String(selected.customer.customer.name)}
            balance={selected.customer.balance}
          />
          <ReceivePaymentDialog
            open={dialog === 'receive'}
            onOpenChange={(open) => setDialog(open ? 'receive' : null)}
            customerId={selected.customer.customer.id}
            customerName={String(selected.customer.customer.name)}
            balance={selected.customer.balance}
          />
        </>
      ) : null}
    </div>
  );
}
