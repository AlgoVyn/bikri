import { parsePkPhone } from '@bikri/core';
import type { HeldBill } from '@bikri/db';
import * as Dialog from '@radix-ui/react-dialog';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  type FormEvent,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  buttonPrimary,
  buttonQuiet,
  fieldClass,
} from '../components/classes.ts';
import { Modal } from '../components/Modal.tsx';
import { MoneyInput } from '../components/MoneyInput.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import { PhoneInput } from '../components/PhoneInput.tsx';
import { QtyInput } from '../components/QtyInput.tsx';
import { useToast } from '../components/Toast.tsx';
import { useSubmitGuard } from '../components/useSubmitGuard.ts';
import {
  CART_IDS,
  type CartId,
  cartTotals,
  listHeld,
  type ShopMoney,
} from '../data/cart.ts';
import {
  createCustomer,
  customerContactName,
  DuplicatePhoneError,
  filterCustomers,
  loadCustomerDirectory,
} from '../data/customers.ts';
import { getDb } from '../data/db.ts';
import { ReadOnlyError } from '../data/write.ts';
import { formatTimestamp } from '../lib/date.ts';
import { formatShopMoney } from '../lib/money';
import { cartItemCount } from './itemCount.ts';
import { DiscountToggle, percentToBp } from './LineEditor.tsx';

function Actions({ submit, disabled }: { submit: string; disabled?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap justify-end gap-2">
      <Dialog.Close asChild>
        <button type="button" className={buttonQuiet}>
          {t('common.cancel')}
        </button>
      </Dialog.Close>
      <button type="submit" className={buttonPrimary} disabled={disabled}>
        {submit}
      </button>
    </div>
  );
}

/** F7: description, price (> 0) and qty; no product, no stock movement (screens/05). */
export function QuickSaleDialog({
  open,
  onOpenChange,
  initialName,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialName: string;
  onAdd: (input: { name: string; price: number; qtyMilli: number }) => void;
}) {
  const { t } = useTranslation();
  const nameId = useId();
  const [name, setName] = useState('');
  const [price, setPrice] = useState<number | null>(null);
  const [qty, setQty] = useState<number | null>(1000);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!open) return;
    setName(initialName);
    setPrice(null);
    setQty(1000);
    setError(false);
  }, [open, initialName]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (price === null || price <= 0 || !qty) {
      setError(true);
      return;
    }
    onAdd({
      name: name.trim() || t('sell.quick_default'),
      price,
      qtyMilli: qty,
    });
    onOpenChange(false);
  };
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t('sell.quick_sale')}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div>
          <label htmlFor={nameId} className="mb-1 block text-small">
            {t('sell.quick_description')}
          </label>
          <input
            id={nameId}
            className={fieldClass}
            maxLength={60}
            placeholder={t('sell.quick_default')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <MoneyInput
          label={t('sell.quick_price')}
          value={price}
          onChange={setPrice}
        />
        {error ? (
          <p className="text-small text-danger">
            {t('sell.quick_price_required')}
          </p>
        ) : null}
        <QtyInput
          label={t('ui.qty_label')}
          unit="pc"
          value={qty}
          onChange={setQty}
        />
        <Actions submit={t('sell.add_to_cart')} />
      </form>
    </Modal>
  );
}

/** F3: bill discount in Rs or %. */
export function BillDiscountDialog({
  open,
  onOpenChange,
  current,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: { type: 'amount' | 'percent'; value: number } | null | undefined;
  onSave: (d: { type: 'amount' | 'percent'; value: number } | null) => void;
}) {
  const { t } = useTranslation();
  const pctId = useId();
  const [type, setType] = useState<'amount' | 'percent'>('amount');
  const [amount, setAmount] = useState<number | null>(null);
  const [pct, setPct] = useState('');
  useEffect(() => {
    if (!open) return;
    setType(current?.type ?? 'amount');
    setAmount(current?.type === 'amount' ? current.value : null);
    setPct(current?.type === 'percent' ? String(current.value / 100) : '');
  }, [open, current]);
  const pctBp = percentToBp(pct);
  const invalidPct = type === 'percent' && pct.trim() !== '' && pctBp === null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalidPct) return;
    const value = type === 'amount' ? (amount ?? 0) : (pctBp ?? 0);
    onSave(value > 0 ? { type, value } : null);
    onOpenChange(false);
  };
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('sell.bill_discount')}
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <DiscountToggle type={type} onType={setType} />
        {type === 'amount' ? (
          <MoneyInput
            label={t('sell.discount')}
            value={amount}
            onChange={setAmount}
          />
        ) : (
          <div>
            <label htmlFor={pctId} className="mb-1 block text-small">
              {t('sell.discount_pct')}
            </label>
            <input
              id={pctId}
              dir="ltr"
              inputMode="decimal"
              className={fieldClass}
              value={pct}
              aria-invalid={invalidPct || undefined}
              aria-describedby={invalidPct ? `${pctId}-error` : undefined}
              onChange={(e) => setPct(e.target.value)}
            />
            {invalidPct ? (
              <p id={`${pctId}-error`} className="mt-1 text-small text-danger">
                {t('sell.discount_invalid')}
              </p>
            ) : null}
          </div>
        )}
        <Actions submit={t('sell.apply')} disabled={invalidPct} />
      </form>
    </Modal>
  );
}

/** Whole-bill remark; optional, so it opens from the totals block instead of taking space. */
export function RemarksDialog({
  open,
  onOpenChange,
  current,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: string;
  onSave: (note: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [note, setNote] = useState('');
  useEffect(() => {
    if (open) setNote(current);
  }, [open, current]);
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t('sell.remarks')}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          onSave(note.trim());
          onOpenChange(false);
        }}
      >
        <div>
          <label htmlFor={id} className="mb-1 block text-small">
            {t('sell.remarks')}
          </label>
          <input
            id={id}
            className={fieldClass}
            maxLength={120}
            placeholder={t('sell.remarks_hint')}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
        <p className="text-small text-text-muted">
          {t('sell.remarks_popup_hint')}
        </p>
        <Actions submit={t('sell.apply')} />
      </form>
    </Modal>
  );
}

/** Ctrl+H / F4: label (default customer name or "Held 10:42"). */
export function HoldDialog({
  open,
  onOpenChange,
  defaultLabel,
  onHold,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultLabel: string;
  onHold: (label: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [label, setLabel] = useState('');
  useEffect(() => {
    if (open) setLabel(defaultLabel);
  }, [open, defaultLabel]);
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t('sell.hold_title')}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          onHold(label.trim() || defaultLabel);
          onOpenChange(false);
        }}
      >
        <div>
          <label htmlFor={id} className="mb-1 block text-small">
            {t('sell.hold_label')}
          </label>
          <input
            id={id}
            className={fieldClass}
            maxLength={40}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
        <Actions submit={t('sell.hold')} />
      </form>
    </Modal>
  );
}

export function timeOf(
  at: number,
  lang: string,
  timeZone = 'Asia/Karachi',
): string {
  return formatTimestamp(at, lang, timeZone, 'time');
}

/** F6: held bills on this device; resume into the active tab or an empty one. */
export function HeldBillsDialog({
  timeZone = 'Asia/Karachi',
  open,
  onOpenChange,
  money,
  activeEmpty,
  emptyTabs,
  onResume,
  onDelete,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  money: ShopMoney;
  activeEmpty: boolean;
  emptyTabs: CartId[];
  onResume: (held: HeldBill, into: CartId | null) => void;
  onDelete: (held: HeldBill) => void;
  timeZone?: string;
}) {
  const { t, i18n } = useTranslation();
  const held =
    useLiveQuery(() => (open ? listHeld(getDb()) : []), [open]) ?? [];
  const staff =
    useLiveQuery(async () => {
      if (!open) return new Map<string, string>();
      return new Map(
        (await getDb().staff.toArray()).map((s) => [s.id, String(s.name)]),
      );
    }, [open]) ?? new Map<string, string>();
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('sell.held_title')}
      wide
    >
      {held.length === 0 ? (
        <p className="text-text-muted">{t('sell.held_empty')}</p>
      ) : null}
      <ul className="flex flex-col gap-2" aria-label={t('sell.held_title')}>
        {held.map((h) => (
          <li
            key={h.id}
            className="flex flex-col gap-2 rounded-card border border-divider p-2"
            data-testid="held-bill"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium">{h.label}</span>
              <MoneyText paisa={cartTotals({ ...h, id: 'c1' }, money).total} />
            </div>
            <p className="text-small text-text-muted">
              <bdi dir="ltr">{timeOf(h.held_at, i18n.language, timeZone)}</bdi>{' '}
              · {t('sell.items', { count: cartItemCount(h.lines) })} ·{' '}
              {staff?.get(h.held_by) ?? ''}
            </p>
            <div className="flex flex-wrap gap-2">
              {activeEmpty ? (
                <button
                  type="button"
                  className={buttonPrimary}
                  onClick={() => onResume(h, null)}
                >
                  {t('sell.resume')}
                </button>
              ) : (
                emptyTabs.map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    className={buttonQuiet}
                    onClick={() => onResume(h, tab)}
                  >
                    {t('sell.resume_into', { n: CART_IDS.indexOf(tab) + 1 })}
                  </button>
                ))
              )}
              {!activeEmpty && emptyTabs.length === 0 ? (
                <span className="text-small text-text-muted">
                  {t('sell.no_free_cart')}
                </span>
              ) : null}
              {confirm === h.id ? (
                <button
                  type="button"
                  className={`${buttonQuiet} text-danger`}
                  onClick={() => {
                    setConfirm(null);
                    onDelete(h);
                  }}
                >
                  {t('sell.delete_confirm')}
                </button>
              ) : (
                <button
                  type="button"
                  className={buttonQuiet}
                  onClick={() => setConfirm(h.id)}
                >
                  {t('sell.delete_held')}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

/** Change customer: search by name/phone, walk-in, or + New customer. */
export function CustomerDialog({
  open,
  onOpenChange,
  onPick,
  actor,
  canCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (id: string | null) => void;
  actor: string | null;
  canCreate: boolean;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const searchId = useId();
  const nameId = useId();
  const contactId = useId();
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [contactName, setContactName] = useState('');
  const [phone, setPhone] = useState<string | null>(null);
  const [phoneValid, setPhoneValid] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const guard = useSubmitGuard();
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setCreating(false);
    setName('');
    setContactName('');
    setPhone(null);
    setPhoneValid(true);
    setError(null);
  }, [open]);
  // Load the directory only while the picker is open. Mounting it closed made
  // every Sell screen read all customers and balances (D-231).
  const directory = useLiveQuery(
    () => (open ? loadCustomerDirectory(getDb()) : undefined),
    [open],
  );
  const hits = useMemo(
    () => (directory ? filterCustomers(directory, deferredQuery) : []),
    [directory, deferredQuery],
  );
  const pick = (id: string | null) => {
    onPick(id);
    onOpenChange(false);
  };
  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError(t('sell.customer_name_required'));
      return;
    }
    if (!phoneValid) {
      setError(t('errors.phone_invalid'));
      return;
    }
    if (!guard.lock()) return;
    setSaving(true);
    try {
      const c = await createCustomer(
        getDb(),
        { name, contact_name: contactName, phone },
        actor,
      );
      toast.push(t('sell.customer_added', { name: String(c.name) }));
      pick(c.id);
    } catch (err) {
      setError(
        err instanceof ReadOnlyError
          ? t('tenant.readOnly.blocked')
          : err instanceof DuplicatePhoneError
            ? t('sell.phone_taken', { name: err.ownerName })
            : t('errors.generic'),
      );
    } finally {
      guard.unlock();
      setSaving(false);
    }
  };
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('sell.customer_title')}
    >
      {creating ? (
        <form className="flex flex-col gap-3" onSubmit={(e) => void create(e)}>
          <div>
            <label htmlFor={nameId} className="mb-1 block text-small">
              {t('sell.customer_name')}
            </label>
            <input
              id={nameId}
              className={fieldClass}
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor={contactId} className="mb-1 block text-small">
              {t('sell.contact_name')}
            </label>
            <input
              id={contactId}
              className={fieldClass}
              maxLength={60}
              value={contactName}
              onChange={(e) => setContactName(e.target.value)}
            />
          </div>
          <PhoneInput
            label={t('ui.phone_label')}
            value={phone ?? ''}
            onChange={setPhone}
            onValidityChange={setPhoneValid}
          />
          {error ? <p className="text-small text-danger">{error}</p> : null}
          <Actions
            submit={t('sell.customer_save')}
            disabled={saving || !phoneValid}
          />
        </form>
      ) : (
        <>
          <div>
            <label htmlFor={searchId} className="mb-1 block text-small">
              {t('sell.customer_search')}
            </label>
            <input
              id={searchId}
              type="search"
              className={fieldClass}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <ul
            className="flex max-h-72 flex-col gap-1 overflow-y-auto"
            aria-label={t('sell.customer_title')}
          >
            <li>
              <button
                type="button"
                className="min-h-11 w-full rounded-control px-2 text-start hover:bg-surface-2"
                onClick={() => pick(null)}
              >
                {t('sell.walk_in')}
              </button>
            </li>
            {open && directory === undefined ? (
              <li
                className="px-2 py-3 text-small text-text-muted"
                role="status"
              >
                {t('common.loading')}
              </li>
            ) : null}
            {hits.map((h) => (
              <li key={h.customer.id}>
                <button
                  type="button"
                  className="flex min-h-11 w-full items-center justify-between gap-2 rounded-control px-2 text-start hover:bg-surface-2"
                  onClick={() => pick(h.customer.id)}
                >
                  <span>
                    {String(h.customer.name)}
                    {customerContactName(h.customer) ? (
                      <span className="ms-2 text-small text-text-muted">
                        {customerContactName(h.customer)}
                      </span>
                    ) : null}
                    {h.customer.phone ? (
                      <bdi
                        dir="ltr"
                        className="ms-2 text-small text-text-muted"
                      >
                        {parsePkPhone(String(h.customer.phone), 'any')
                          ?.display ?? String(h.customer.phone)}
                      </bdi>
                    ) : null}
                  </span>
                  {h.balance > 0 ? (
                    <span className="text-small text-warning">
                      {t('sell.owes', { amount: formatShopMoney(h.balance) })}
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
          {canCreate ? (
            <button
              type="button"
              className={buttonQuiet}
              onClick={() => {
                setCreating(true);
                setName(/\d/u.test(query) ? '' : query);
              }}
            >
              {t('sell.new_customer')}
            </button>
          ) : null}
        </>
      )}
    </Modal>
  );
}
