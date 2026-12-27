import { businessDate, newId } from '@bikri/core';
import type { BikriDb, MasterRow, PartyBalance } from '@bikri/db';
import type { Table } from 'dexie';
import type { TableSource } from './caches.ts';
import { deviceInfo } from './localTenant.ts';
import type { LedgerContext } from './products.ts';
import { auditLog, writeAction, writeScope } from './write.ts';

export type CustomerHit = { customer: MasterRow; balance: number };

const CUSTOMER_COLLATOR = new Intl.Collator(undefined, {
  sensitivity: 'base',
});

export type CustomerInput = {
  name: string;
  /** Person to call; empty for a private customer or a company with no named contact. */
  contact_name?: string | null;
  phone?: string | null;
  address?: string;
  note?: string;
  credit_limit?: number | null;
  hard_limit?: boolean;
};

/** The optional person to call, or '' when none is recorded. */
export function customerContactName(customer: MasterRow): string {
  return String(customer.contact_name ?? '').trim();
}

/** Address the contact person if present, otherwise the account/company name. */
export function customerGreetingName(customer: MasterRow): string {
  return customerContactName(customer) || String(customer.name ?? '');
}

export class DuplicatePhoneError extends Error {
  readonly ownerName: string;
  readonly ownerId: string;
  constructor(ownerName: string, ownerId: string) {
    super(`Phone already belongs to ${ownerName}`);
    this.name = 'DuplicatePhoneError';
    this.ownerName = ownerName;
    this.ownerId = ownerId;
  }
}

export class CustomerBalanceError extends Error {
  constructor() {
    super('Customer has a balance');
    this.name = 'CustomerBalanceError';
  }
}

/** Balance the customer owes the shop (> 0), from the party_balances cache. */
export async function customerBalance(
  db: BikriDb,
  id: string,
): Promise<number> {
  const row = await db.party_balances.get(['customer', id]);
  return row?.balance ?? 0;
}

export type CustomerDirectory = {
  customers: MasterRow[];
  balances: Map<string, PartyBalance>;
  /** Lowercased name and phone digits, built once per load rather than per keystroke. */
  search: Map<string, { name: string; digits: string }>;
};

/** Every live customer and their cached balance, loaded once for a picker. */
export async function loadCustomerDirectory(
  db: BikriDb,
): Promise<CustomerDirectory> {
  const [customers, balances] = await Promise.all([
    db.customers.toArray(),
    db.party_balances
      .where('[party_type+party_id]')
      .between(['customer', ''], ['customer', '\uffff'])
      .toArray(),
  ]);
  const live = customers.filter((customer) => !customer.deleted_at);
  return {
    customers: live,
    balances: new Map(balances.map((balance) => [balance.party_id, balance])),
    search: new Map(
      live.map((customer) => [
        customer.id,
        {
          name: [customer.name, customer.contact_name]
            .filter((value) => typeof value === 'string' && value.trim() !== '')
            .join(' ')
            .toLowerCase(),
          digits: String(customer.phone ?? '').replace(/\D/gu, ''),
        },
      ]),
    ),
  };
}

/** Name words or phone digits (leading 0 ignored), most recently active first. */
export function filterCustomers(
  directory: CustomerDirectory,
  query: string,
  limit = 20,
): CustomerHit[] {
  const q = query.trim().toLowerCase();
  const words = q === '' ? [] : q.split(/\s+/u);
  const digits = q.replace(/\D/gu, '').replace(/^0+/u, '');
  const hits: CustomerHit[] = [];
  for (const customer of directory.customers) {
    const cached = directory.search.get(customer.id);
    const name = cached?.name ?? '';
    const phone = cached?.digits ?? '';
    const byName = q !== '' && words.every((w) => name.includes(w));
    const byPhone = digits.length >= 3 && phone.includes(digits);
    if (q === '' || byName || byPhone)
      hits.push({
        customer,
        balance: directory.balances.get(customer.id)?.balance ?? 0,
      });
  }
  hits.sort(
    (a, b) =>
      (directory.balances.get(b.customer.id)?.last_activity_at ?? 0) -
        (directory.balances.get(a.customer.id)?.last_activity_at ?? 0) ||
      CUSTOMER_COLLATOR.compare(
        String(a.customer.name),
        String(b.customer.name),
      ),
  );
  return hits.slice(0, limit);
}

/** Convenience wrapper for callers that do not already hold the directory. */
export async function findCustomers(
  db: BikriDb,
  query: string,
  limit = 20,
): Promise<CustomerHit[]> {
  return filterCustomers(await loadCustomerDirectory(db), query, limit);
}

async function assertPhoneFree(
  src: TableSource,
  phone: string,
  excludeId?: string,
): Promise<void> {
  if (!phone) return;
  const same = (
    await (src.table('customers') as Table<MasterRow, string>)
      .where('phone')
      .equals(phone)
      .toArray()
  ).find((c) => !c.deleted_at && c.id !== excludeId);
  if (same) throw new DuplicatePhoneError(String(same.name), same.id);
}

function clean(input: CustomerInput) {
  const name = input.name.trim().slice(0, 60);
  if (!name) throw new RangeError('name is required');
  const limit = input.credit_limit ?? null;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0))
    throw new RangeError('credit limit must be a non-negative amount');
  return {
    name,
    contact_name: (input.contact_name ?? '').trim().slice(0, 60),
    phone: input.phone ?? '',
    address: (input.address ?? '').trim().slice(0, 120),
    note: (input.note ?? '').trim().slice(0, 200),
    credit_limit: limit,
    hard_limit: input.hard_limit ? 1 : 0,
  };
}

/** New customer (cashiers may create, `party.edit`); the shop's default credit limit applies. */
export async function createCustomer(
  db: BikriDb,
  input: CustomerInput,
  actor: string | null,
  now = Date.now(),
): Promise<MasterRow> {
  const fields = clean({
    ...input,
    credit_limit:
      input.credit_limit === undefined
        ? await defaultLimit(db)
        : input.credit_limit,
  });
  await assertPhoneFree(db, fields.phone);
  return writeAction(db, (w) => w.create('customers', fields), {
    now,
    actor,
    tables: writeScope('customers'),
  });
}

async function defaultLimit(db: BikriDb): Promise<number | null> {
  const shop = await db.shop.get('shop');
  const limit = shop?.default_credit_limit;
  return typeof limit === 'number' ? limit : null;
}

/** New customer with an optional opening balance (screens/12 new customer). */
export async function createCustomerAccount(
  db: BikriDb,
  input: CustomerInput & { opening?: number },
  ctx: LedgerContext,
  actor: string | null,
  now = Date.now(),
): Promise<MasterRow> {
  const opening = input.opening ?? 0;
  if (!Number.isSafeInteger(opening) || opening < 0)
    throw new RangeError('opening balance must be a non-negative amount');
  const fields = clean({
    ...input,
    credit_limit:
      input.credit_limit === undefined
        ? await defaultLimit(db)
        : input.credit_limit,
  });
  await assertPhoneFree(db, fields.phone);
  return writeAction(
    db,
    async (w) => {
      const row = await w.create('customers', fields);
      if (opening > 0) {
        await w.insert('ledger_entries', {
          id: newId(now),
          party_type: 'customer',
          party_id: row.id,
          amount: opening,
          source_type: 'opening',
          source_id: null,
          note: '',
          branch_id: ctx.branch_id,
          device_id: ctx.device_id,
          staff_id: ctx.staff_id,
          business_date: businessDate(now, ctx.timeZone),
          created_at: now,
        });
      }
      return row;
    },
    {
      now,
      actor,
      tables: writeScope('customers', 'ledger_entries', 'party_balances'),
    },
  );
}

/** Edits a customer; a changed credit limit writes `credit_limit_change` (screens/12). */
export async function updateCustomer(
  db: BikriDb,
  id: string,
  input: CustomerInput,
  ctx: LedgerContext,
  now = Date.now(),
): Promise<MasterRow> {
  const current = await db.customers.get(id);
  if (!current || current.deleted_at)
    throw new RangeError('customer not found');
  const fields = clean({
    ...input,
    credit_limit: input.credit_limit ?? null,
  });
  await assertPhoneFree(db, fields.phone, id);
  return writeAction(
    db,
    async (w) => {
      const before = (await w.table('customers').get(id)) as
        | MasterRow
        | undefined;
      if (!before || before.deleted_at)
        throw new RangeError('customer not found');
      await assertPhoneFree(w, fields.phone, id);
      const row = await w.update('customers', id, fields);
      if (
        Number(before.credit_limit ?? -1) !== Number(fields.credit_limit ?? -1)
      ) {
        await auditLog(w, {
          action: 'credit_limit_change',
          entity: 'customers',
          entity_id: id,
          before_json: JSON.stringify({
            credit_limit: before.credit_limit ?? null,
          }),
          after_json: JSON.stringify({ credit_limit: fields.credit_limit }),
          device_id: ctx.device_id,
          staff_id: ctx.staff_id,
          created_at: now,
        });
      }
      return row;
    },
    {
      now,
      actor: ctx.staff_id,
      tables: writeScope('customers', 'audit_log'),
    },
  );
}

/** Soft-deletes a settled customer (`party.delete`, screens/12). */
export async function deleteCustomer(
  db: BikriDb,
  id: string,
  actor: string | null,
  now = Date.now(),
): Promise<void> {
  if ((await customerBalance(db, id)) !== 0) throw new CustomerBalanceError();
  const device = await deviceInfo(db);
  await writeAction(
    db,
    async (w) => {
      const balance = (await w.table('party_balances').get(['customer', id])) as
        | { balance?: number }
        | undefined;
      if (Number(balance?.balance ?? 0) !== 0) throw new CustomerBalanceError();
      const before = await w.table<MasterRow, string>('customers').get(id);
      await w.remove('customers', id);
      if (before?.deleted_at == null)
        await auditLog(w, {
          action: 'party_delete',
          entity: 'customers',
          entity_id: id,
          before_json: before
            ? JSON.stringify({ name: before.name, phone: before.phone ?? '' })
            : null,
          after_json: null,
          device_id: device?.id ?? '',
          staff_id: actor ?? '',
          created_at: now,
        });
    },
    {
      now,
      actor,
      tables: writeScope('customers', 'audit_log', 'party_balances'),
    },
  );
}
