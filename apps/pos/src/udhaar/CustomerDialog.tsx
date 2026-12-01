import type { MasterRow } from '@bikri/db';
import { Link } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import {
  buttonDangerQuiet,
  buttonPrimary,
  buttonQuiet,
} from '../components/classes.ts';
import { DialogFooter } from '../components/DialogFooter.tsx';
import { Modal } from '../components/Modal.tsx';
import { MoneyInput } from '../components/MoneyInput.tsx';
import { PhoneInput } from '../components/PhoneInput.tsx';
import { useToast } from '../components/Toast.tsx';
import { useSubmitGuard } from '../components/useSubmitGuard.ts';
import { ledgerContext } from '../data/catalog.ts';
import {
  CustomerBalanceError,
  createCustomerAccount,
  customerBalance,
  DuplicatePhoneError,
  deleteCustomer,
  updateCustomer,
} from '../data/customers.ts';
import { getDb } from '../data/db.ts';
import { ReadOnlyError } from '../data/write.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';

type Duplicate = { id: string; name: string };

/** New / edit customer (screens/12). */
export function CustomerDialog({
  open,
  onOpenChange,
  customer,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customer?: MasterRow | null;
  onSaved?: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const { staff, role, can } = useCurrentStaff();
  const editing = customer ?? null;
  const [name, setName] = useState('');
  const [contactName, setContactName] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [note, setNote] = useState('');
  const [limit, setLimit] = useState<number | null>(null);
  const [hard, setHard] = useState(false);
  const [opening, setOpening] = useState<number | null>(null);
  const [duplicate, setDuplicate] = useState<Duplicate | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState(false);
  /** A typed phone that cannot be parsed blocks Save instead of erasing it (UI-M6). */
  const [phoneValid, setPhoneValid] = useState(true);
  const guard = useSubmitGuard();
  const removeGuard = useSubmitGuard();
  const balance = useLiveQuery(
    () => (editing ? customerBalance(getDb(), editing.id) : 0),
    [editing?.id],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the dialog opens or another customer is selected; a live row update must not wipe typed input.
  useEffect(() => {
    if (!open) return;
    setName(editing ? String(editing.name) : '');
    setContactName(editing ? String(editing.contact_name ?? '') : '');
    setPhone(editing ? String(editing.phone ?? '') : '');
    setAddress(editing ? String(editing.address ?? '') : '');
    setNote(editing ? String(editing.note ?? '') : '');
    setLimit(
      editing &&
        editing.credit_limit !== null &&
        editing.credit_limit !== undefined
        ? Number(editing.credit_limit)
        : null,
    );
    setHard(Number(editing?.hard_limit ?? 0) === 1);
    setOpening(null);
    setDuplicate(null);
    setPending(false);
  }, [open, editing?.id]);

  const save = async () => {
    if (name.trim() === '' || !phoneValid || pending || !guard.lock()) return;
    setPending(true);
    setDuplicate(null);
    try {
      const db = getDb();
      const ctx = await ledgerContext(db, staff?.id ?? '');
      const fields = {
        name,
        contact_name: contactName,
        phone,
        address,
        note,
        // 05 §6: cashiers may create a customer but never set or change a credit limit.
        ...(role === 'cashier'
          ? editing
            ? {
                credit_limit:
                  editing.credit_limit == null
                    ? null
                    : Number(editing.credit_limit),
                hard_limit: Number(editing.hard_limit ?? 0) === 1,
              }
            : {}
          : {
              credit_limit: limit ?? null,
              // Only an owner may change the hard limit; a manager's edit preserves it.
              hard_limit:
                role === 'owner'
                  ? hard
                  : Number(editing?.hard_limit ?? 0) === 1,
            }),
      };
      if (editing) await updateCustomer(db, editing.id, fields, ctx);
      else
        await createCustomerAccount(
          db,
          { ...fields, opening: opening ?? 0 },
          ctx,
          staff?.id ?? null,
        );
      toast.push(
        editing
          ? t('office.udhaar.customer_saved')
          : t('office.udhaar.customer_added'),
      );
      onSaved?.();
      onOpenChange(false);
    } catch (err) {
      if (err instanceof ReadOnlyError)
        toast.push(t('tenant.readOnly.blocked'), 'error');
      else if (err instanceof DuplicatePhoneError)
        setDuplicate({ id: err.ownerId, name: err.ownerName });
      else toast.push(t('errors.generic'), 'error');
    } finally {
      guard.unlock();
      setPending(false);
    }
  };

  const remove = async () => {
    if (!editing || !removeGuard.lock()) return;
    try {
      const db = getDb();
      await deleteCustomer(db, editing.id, staff?.id ?? null);
      toast.push(t('office.udhaar.customer_deleted'));
      onOpenChange(false);
    } catch (err) {
      toast.push(
        err instanceof CustomerBalanceError
          ? t('office.udhaar.delete_balance')
          : t('errors.generic'),
        'error',
      );
    } finally {
      removeGuard.unlock();
    }
  };

  const canDelete = editing !== null && can('party.delete') && balance === 0;

  return (
    <>
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        title={
          editing
            ? t('office.udhaar.edit_customer')
            : t('office.udhaar.new_customer')
        }
        sheet
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-small sm:col-span-2">
            {t('office.udhaar.name')}
            <input
              className="h-11 rounded-control border border-border-strong bg-surface px-3"
              value={name}
              maxLength={60}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-small sm:col-span-2">
            {t('office.udhaar.contact_name')}
            <input
              className="h-11 rounded-control border border-border-strong bg-surface px-3"
              value={contactName}
              maxLength={60}
              onChange={(e) => setContactName(e.target.value)}
            />
          </label>
          <PhoneInput
            label={t('office.udhaar.phone')}
            value={phone}
            onChange={(next) => setPhone(next ?? '')}
            onValidityChange={setPhoneValid}
          />
          <label className="flex flex-col gap-1 text-small">
            {t('office.udhaar.address')}
            <input
              className="h-11 rounded-control border border-border-strong bg-surface px-3"
              value={address}
              maxLength={120}
              onChange={(e) => setAddress(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-small sm:col-span-2">
            {t('office.udhaar.note')}
            <input
              className="h-11 rounded-control border border-border-strong bg-surface px-3"
              value={note}
              maxLength={200}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          {role !== 'cashier' ? (
            <MoneyInput
              label={t('office.udhaar.credit_limit')}
              value={limit}
              onChange={setLimit}
            />
          ) : null}
          {role === 'owner' ? (
            <label className="flex min-h-11 items-center gap-2 self-end text-small">
              <input
                type="checkbox"
                checked={hard}
                onChange={(e) => setHard(e.target.checked)}
              />
              {t('office.udhaar.hard_limit')}
            </label>
          ) : null}
          {!editing ? (
            <MoneyInput
              label={t('office.udhaar.opening_balance')}
              value={opening}
              onChange={setOpening}
            />
          ) : null}
        </div>
        <p className="text-small text-text-muted">
          {t('office.udhaar.credit_hint')}
        </p>
        {duplicate ? (
          <p
            role="alert"
            className="rounded-control bg-warning-subtle p-2 text-small text-warning-subtle-ink"
          >
            {t('office.udhaar.duplicate_phone', { name: duplicate.name })}{' '}
            <Link
              to="/udhaar/$customerId"
              params={{ customerId: duplicate.id }}
              className="underline"
            >
              {t('office.udhaar.open_existing')}
            </Link>
          </p>
        ) : null}
        <DialogFooter>
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            {canDelete ? (
              <button
                type="button"
                className={buttonDangerQuiet}
                onClick={() => setConfirmDelete(true)}
              >
                {t('office.udhaar.delete')}
              </button>
            ) : (
              <span />
            )}
            <span className="flex gap-2">
              <button
                type="button"
                className={`${buttonQuiet} max-md:flex-1`}
                onClick={() => onOpenChange(false)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className={`${buttonPrimary} max-md:flex-1`}
                disabled={name.trim() === '' || !phoneValid || pending}
                onClick={() => void save()}
              >
                {t('office.udhaar.save')}
              </button>
            </span>
          </div>
        </DialogFooter>
      </Modal>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('office.udhaar.delete_title', { name: editing?.name ?? '' })}
        body={t('office.udhaar.delete_body')}
        confirmLabel={t('office.udhaar.delete')}
        onConfirm={() => void remove()}
      />
    </>
  );
}
