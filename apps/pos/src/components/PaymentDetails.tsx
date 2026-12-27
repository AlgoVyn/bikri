import { useLiveQuery } from 'dexie-react-hooks';
import { useTranslation } from 'react-i18next';
import { getDb } from '../data/db.ts';
import { shopTimeZone } from '../data/shopTimeZone.ts';
import { formatBusinessDate } from '../lib/date.ts';
import { paymentLabelKey } from '../lib/i18nKeys.ts';
import { isLatinName } from '../lib/productFormat.ts';
import { buttonQuiet } from './classes.ts';
import { DialogFooter } from './DialogFooter.tsx';
import { Modal } from './Modal.tsx';
import { MoneyText } from './MoneyText.tsx';
import { PageLoading } from './PageLoading';

/** Secondary ledger line: payment reference and note when the payment has either. */
export function PaymentEntryMeta({
  reference,
  note,
}: {
  reference: string;
  note: string;
}) {
  const { t } = useTranslation();
  if (!reference && !note) return null;
  return (
    <span className="block text-caption leading-snug text-text-muted">
      {reference ? (
        <span className="block break-words">
          {t('office.payments.reference')}:{' '}
          <bdi dir="ltr" className="break-all font-mono">
            {reference}
          </bdi>
        </span>
      ) : null}
      {note ? (
        <span className="block break-words">
          {t('office.payments.note')}:{' '}
          <bdi dir="auto" className={isLatinName(note) ? '' : 'font-urdu'}>
            {note}
          </bdi>
        </span>
      ) : null}
    </span>
  );
}

/** Read-only details of a customer receipt or supplier payment. */
export function PaymentDetailDialog({
  open,
  onOpenChange,
  paymentId,
  partyName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  paymentId: string | null;
  partyName: string;
}) {
  const { t, i18n } = useTranslation();
  const data = useLiveQuery(async () => {
    if (!open || !paymentId) return null;
    const db = getDb();
    const payment = await db.payments.get(paymentId);
    if (!payment) return null;
    const [tz, staff, device, branch] = await Promise.all([
      shopTimeZone(db),
      payment.staff_id
        ? db.staff.get(String(payment.staff_id))
        : Promise.resolve(undefined),
      payment.device_id
        ? db.devices.get(String(payment.device_id))
        : Promise.resolve(undefined),
      payment.branch_id
        ? db.branches.get(String(payment.branch_id))
        : Promise.resolve(undefined),
    ]);
    return {
      payment,
      tz,
      staffName: String(staff?.name ?? '—'),
      deviceName: String(device?.name ?? '—'),
      branchName: String(branch?.name ?? '—'),
    };
  }, [open, paymentId]);
  const payment = data?.payment;
  const description = payment
    ? t(
        payment.direction === 'in'
          ? 'office.payments.received_from'
          : 'office.payments.paid_to',
        { name: partyName },
      )
    : partyName;
  const reference = String(payment?.reference ?? '');
  const note = String(payment?.note ?? '');
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('office.payments.details_title')}
      description={description}
      sheet
    >
      {data === undefined ? (
        <PageLoading compact />
      ) : !data || !payment ? (
        <p className="py-4 text-center text-small text-text-muted">
          {t('office.payments.not_found')}
        </p>
      ) : (
        <dl className="grid gap-3 rounded-card bg-surface-2 p-3 text-small sm:grid-cols-2">
          <div>
            <dt className="text-text-muted">{t('office.payments.amount')}</dt>
            <dd className="mt-1 font-semibold">
              <MoneyText paisa={Number(payment.amount)} />
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">{t('office.payments.method')}</dt>
            <dd className="mt-1">
              {t(paymentLabelKey(String(payment.method)))}
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">{t('office.payments.date')}</dt>
            <dd className="mt-1">
              {formatBusinessDate(
                String(payment.business_date),
                i18n.language,
                data.tz,
              )}
            </dd>
          </div>
          <div>
            <dt className="text-text-muted">{t('office.payments.cashier')}</dt>
            <dd className="mt-1">{data.staffName}</dd>
          </div>
          <div>
            <dt className="text-text-muted">{t('office.payments.device')}</dt>
            <dd className="mt-1">{data.deviceName}</dd>
          </div>
          <div>
            <dt className="text-text-muted">{t('office.payments.branch')}</dt>
            <dd className="mt-1">{data.branchName}</dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-text-muted">
              {t('office.payments.reference')}
            </dt>
            <dd className="mt-1 break-words">
              {reference ? (
                <bdi dir="ltr" className="break-all font-mono">
                  {reference}
                </bdi>
              ) : (
                '—'
              )}
            </dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="text-text-muted">{t('office.payments.note')}</dt>
            <dd className="mt-1 break-words">
              {note ? (
                <bdi
                  dir="auto"
                  className={isLatinName(note) ? '' : 'font-urdu'}
                >
                  {note}
                </bdi>
              ) : (
                '—'
              )}
            </dd>
          </div>
        </dl>
      )}
      <DialogFooter>
        <button
          type="button"
          className={buttonQuiet}
          onClick={() => onOpenChange(false)}
        >
          {t('common.close')}
        </button>
      </DialogFooter>
    </Modal>
  );
}
