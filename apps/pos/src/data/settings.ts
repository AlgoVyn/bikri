import {
  PERMISSIONS,
  type Permission,
  type PinHash,
  type Role,
} from '@bikri/core';
import type { BikriDb, FileQueueEntry, MasterRow, SyncedRow } from '@bikri/db';
import { csvCell } from '../lib/csv.ts';
import { parseJsonObject } from '../lib/jsonObject.ts';
import { shopTaxLabel } from '../lib/taxLabel.ts';
import { isBusinessDate } from './dates.ts';
import { putFile } from './fileCache.ts';
import { deviceInfo } from './localTenant.ts';
import { LOGO_BITMAP_KEY, LOGO_BITMAP_SOURCE_KEY } from './logoBitmap.ts';
import { type LogoData, SHOP_GOVT_ID_MAX } from './setup.ts';
import { shopTimeZoneValue } from './shopTimeZone.ts';
import { auditLog, writeAction, writeScope } from './write.ts';

const n = (value: unknown): number => Number(value ?? 0);

const sameValue = (a: unknown, b: unknown): boolean =>
  a === b || JSON.stringify(a) === JSON.stringify(b);

export const BUSINESS_TYPES = [
  'grocery',
  'general',
  'pharmacy',
  'clothing',
  'electronics',
  'mobile',
  'bakery',
  'hardware',
  'other',
] as const;

export class SettingsError extends Error {
  readonly code:
    | 'name'
    | 'phone'
    | 'tax'
    | 'prefix'
    | 'role'
    | 'pin'
    | 'last_owner'
    | 'discount';
  constructor(code: SettingsError['code']) {
    super(code);
    this.name = 'SettingsError';
    this.code = code;
  }
}

export type ShopSettings = {
  name: string;
  business_type: string;
  phone: string;
  address: string;
  city: string;
  ntn: string;
  strn: string;
  receipt_header: string;
  receipt_footer: string;
  tax_rate_bp: number;
  tax_mode: 'exclusive' | 'inclusive';
  tax_label: string;
  round_total_to: 1 | 100 | 500 | 1000;
  refund_rounding: 'nearest' | 'down' | 'none';
  receipt_language: 'app' | 'en' | 'ur';
  number_grouping: 'intl' | 'lakh';
  show_payment_details: boolean;
  show_cashier_on_receipt: boolean;
  show_shop_name_on_receipt: boolean;
  show_logo_on_receipt: boolean;
  show_bundle_items: boolean;
  show_you_saved: boolean;
  print_warranty: boolean;
};

export type ShopSettingsPatch = Partial<ShopSettings>;

const BOOLEAN_SHOP_FIELDS: ReadonlySet<string> = new Set([
  'show_payment_details',
  'show_cashier_on_receipt',
  'show_shop_name_on_receipt',
  'show_logo_on_receipt',
  'show_bundle_items',
  'show_you_saved',
  'print_warranty',
]);

const SHOP_FIELDS: (keyof ShopSettings)[] = [
  'name',
  'business_type',
  'phone',
  'address',
  'city',
  'ntn',
  'strn',
  'receipt_header',
  'receipt_footer',
  'tax_rate_bp',
  'tax_mode',
  'tax_label',
  'round_total_to',
  'refund_rounding',
  'receipt_language',
  'number_grouping',
  'show_payment_details',
  'show_cashier_on_receipt',
  'show_shop_name_on_receipt',
  'show_logo_on_receipt',
  'show_bundle_items',
  'show_you_saved',
  'print_warranty',
];

function validationOf(patch: ShopSettingsPatch): void {
  if (patch.name !== undefined && patch.name.trim().length === 0)
    throw new SettingsError('name');
  if (
    patch.phone !== undefined &&
    patch.phone.trim() !== '' &&
    !/^\+?[0-9 -]{7,20}$/u.test(patch.phone.trim())
  )
    throw new SettingsError('phone');
  if (
    patch.tax_rate_bp !== undefined &&
    (!Number.isInteger(patch.tax_rate_bp) ||
      patch.tax_rate_bp < 0 ||
      patch.tax_rate_bp > 5000)
  )
    throw new SettingsError('tax');
}

function shopValues(row: SyncedRow | undefined): ShopSettings {
  return {
    name: String(row?.name ?? ''),
    business_type: String(row?.business_type ?? 'general'),
    phone: String(row?.phone ?? ''),
    address: String(row?.address ?? ''),
    city: String(row?.city ?? ''),
    ntn: String(row?.ntn ?? ''),
    strn: String(row?.strn ?? ''),
    receipt_header: String(row?.receipt_header ?? ''),
    receipt_footer: String(row?.receipt_footer ?? ''),
    tax_rate_bp: n(row?.tax_rate_bp),
    tax_mode: row?.tax_mode === 'inclusive' ? 'inclusive' : 'exclusive',
    tax_label: row?.tax_label === '' ? '' : shopTaxLabel(row?.tax_label),
    round_total_to: (n(row?.round_total_to) || 100) as 1 | 100 | 500 | 1000,
    refund_rounding:
      row?.refund_rounding === 'down' || row?.refund_rounding === 'none'
        ? row.refund_rounding
        : 'nearest',
    receipt_language:
      row?.receipt_language === 'en' || row?.receipt_language === 'ur'
        ? row.receipt_language
        : 'app',
    number_grouping: row?.number_grouping === 'lakh' ? 'lakh' : 'intl',
    show_payment_details: Number(row?.show_payment_details ?? 1) !== 0,
    show_cashier_on_receipt: Number(row?.show_cashier_on_receipt ?? 1) !== 0,
    show_shop_name_on_receipt:
      Number(row?.show_shop_name_on_receipt ?? 1) !== 0,
    show_logo_on_receipt: Number(row?.show_logo_on_receipt ?? 1) !== 0,
    show_bundle_items: Number(row?.show_bundle_items ?? 1) !== 0,
    show_you_saved: Number(row?.show_you_saved ?? 0) === 1,
    print_warranty: Number(row?.print_warranty ?? 1) === 1,
  };
}

export function shopSettings(row: SyncedRow | undefined): ShopSettings {
  return shopValues(row);
}

/** Validated shop/receipt update with an audit row (screens/17). */
export async function updateShopSettings(
  db: BikriDb,
  patch: ShopSettingsPatch,
  actor: string | null,
  now = Date.now(),
): Promise<MasterRow> {
  validationOf(patch);
  const clean: Record<string, unknown> = {};
  for (const field of SHOP_FIELDS) {
    const value = patch[field];
    if (value === undefined) continue;
    clean[field] = BOOLEAN_SHOP_FIELDS.has(field)
      ? value
        ? 1
        : 0
      : typeof value === 'string'
        ? field === 'ntn' || field === 'strn'
          ? value.trim().slice(0, SHOP_GOVT_ID_MAX)
          : value.trim()
        : value;
  }
  if (clean.tax_rate_bp !== undefined && clean.tax_rate_bp === 0)
    clean.tax_mode = 'exclusive';
  const device = await deviceInfo(db);
  const deviceId = String(device?.id ?? '');
  return writeAction(
    db,
    async (w) => {
      const current = await w.table<MasterRow, string>('shop').get('shop');
      if (!current) throw new SettingsError('name');
      const before = shopValues(current);
      // A save that changes nothing (a form opened and closed, a picker re-selecting
      // the same value) must not append a `shop_change` audit row (SYNC-L9).
      const changed = Object.keys(clean).filter(
        (key) => !sameValue(current[key], clean[key]),
      );
      if (changed.length === 0) return current;
      const updated = await w.update('shop', 'shop', clean);
      const beforeJson = Object.fromEntries(
        changed.map((key) => [key, before[key as keyof ShopSettings]]),
      );
      await auditLog(w, {
        action: 'shop_change',
        entity: 'shop',
        entity_id: 'shop',
        before_json: JSON.stringify(beforeJson),
        after_json: JSON.stringify(
          Object.fromEntries(changed.map((key) => [key, clean[key]])),
        ),
        device_id: deviceId,
        staff_id: actor ?? '',
        created_at: now,
      });
      return updated;
    },
    { now, actor, tables: writeScope('shop', 'audit_log') },
  );
}

export type BranchSettings = {
  name: string;
  bill_prefix: string;
  address: string;
  phone: string;
};

export async function updateBranchSettings(
  db: BikriDb,
  branchId: string,
  patch: Partial<BranchSettings>,
  actor: string | null,
  now = Date.now(),
): Promise<MasterRow> {
  const device = await deviceInfo(db);
  const deviceId = String(device?.id ?? '');
  return writeAction(
    db,
    async (w) => {
      const before = await w.table<MasterRow, string>('branches').get(branchId);
      if (!before) throw new SettingsError('name');
      // Merge the caller's intended field patch with the live row under the write lock
      // so one field's save cannot carry a stale snapshot of another field (R11).
      const cleaned = {} as Partial<BranchSettings>;
      const changed: (keyof BranchSettings)[] = [];
      for (const key of ['name', 'bill_prefix', 'address', 'phone'] as const) {
        const value = patch[key];
        if (value === undefined) continue;
        const next = value.trim();
        if (key === 'name' && next.length === 0)
          throw new SettingsError('name');
        if (key === 'bill_prefix' && !/^[A-Z]{2,6}$/u.test(next))
          throw new SettingsError('prefix');
        cleaned[key] = next;
        if (!sameValue(before[key], next)) changed.push(key);
      }
      if (changed.length === 0) return before;
      const updated = await w.update('branches', branchId, cleaned);
      await auditLog(w, {
        action: 'branch_change',
        entity: 'branches',
        entity_id: branchId,
        before_json: JSON.stringify(
          Object.fromEntries(changed.map((key) => [key, before[key]])),
        ),
        after_json: JSON.stringify(
          Object.fromEntries(changed.map((key) => [key, cleaned[key]])),
        ),
        device_id: deviceId,
        staff_id: actor ?? '',
        created_at: now,
      });
      return updated;
    },
    { now, actor, tables: writeScope('branches', 'audit_log') },
  );
}

export type StaffListRow = {
  staff: MasterRow;
  isLastOwner: boolean;
};

export async function staffList(db: BikriDb): Promise<StaffListRow[]> {
  const staff = (await db.staff.toArray()).filter((row) => !row.deleted_at);
  const owners = staff.filter(
    (row) => row.role === 'owner' && row.active === 1,
  );
  return staff
    .sort(
      (a, b) =>
        String(a.name).localeCompare(String(b.name)) ||
        String(a.id).localeCompare(String(b.id)),
    )
    .map((row) => ({
      staff: row,
      isLastOwner:
        row.role === 'owner' && row.active === 1 && owners.length <= 1,
    }));
}

export type StaffInput = {
  id?: string;
  name: string;
  role: Role;
  active: boolean;
  maxDiscountBp: number;
  permissions: Record<string, boolean>;
  pin?: PinHash & { pin_length: number };
};

function permissionsJson(input: Record<string, boolean>): string {
  const clean: Record<string, boolean> = {};
  for (const permission of PERMISSIONS) {
    const value = input[permission];
    if (typeof value === 'boolean') clean[permission] = value;
  }
  return JSON.stringify(clean);
}

export async function saveStaff(
  db: BikriDb,
  input: StaffInput,
  actor: string | null,
  now = Date.now(),
): Promise<MasterRow> {
  const name = input.name.trim().slice(0, 40);
  if (name.length === 0) throw new SettingsError('name');
  if (
    !Number.isInteger(input.maxDiscountBp) ||
    input.maxDiscountBp < 0 ||
    input.maxDiscountBp > 10000
  )
    throw new SettingsError('discount');
  if (input.pin && ![4, 5, 6].includes(Number(input.pin.pin_length)))
    throw new SettingsError('pin');
  const device = await deviceInfo(db);
  const deviceId = String(device?.id ?? '');
  return writeAction(
    db,
    async (w) => {
      const staff = w.table<MasterRow, string>('staff');
      const before = input.id ? await staff.get(input.id) : undefined;
      // Repeat the last-owner guard inside the transaction: two rapid demotions can
      // both pass an optimistic read and leave the shop without an owner.
      const owners = (await staff.toArray()).filter(
        (row) => !row.deleted_at && row.role === 'owner' && row.active === 1,
      );
      const wasOwner =
        before?.role === 'owner' && before.active === 1 && !before.deleted_at;
      const willBeOwner = input.role === 'owner' && input.active;
      if (wasOwner && !willBeOwner && owners.length <= 1)
        throw new SettingsError('last_owner');
      const fields: Record<string, unknown> = {
        name,
        role: input.role,
        active: input.active ? 1 : 0,
        max_discount_bp: input.maxDiscountBp,
        permissions_json: permissionsJson(input.permissions),
      };
      if (input.pin) {
        fields.pin_hash = input.pin.pin_hash;
        fields.pin_salt = input.pin.pin_salt;
        fields.pin_iterations = input.pin.pin_iterations;
        fields.pin_length = input.pin.pin_length;
        fields.must_change_pin = 0;
      }
      let row: MasterRow;
      if (before) row = await w.update('staff', before.id, fields);
      else {
        if (!input.pin) throw new SettingsError('pin');
        row = await w.create('staff', {
          ...fields,
          pin_hash: input.pin.pin_hash,
          pin_salt: input.pin.pin_salt,
          pin_iterations: input.pin.pin_iterations,
          pin_length: input.pin.pin_length,
          must_change_pin: 0,
          color: 'c1',
        });
      }
      if (w.opCount > 0)
        await auditLog(w, {
          action: 'staff_change',
          entity: 'staff',
          entity_id: row.id,
          before_json: before
            ? JSON.stringify({
                name: before.name,
                role: before.role,
                active: before.active,
                max_discount_bp: before.max_discount_bp,
                permissions_json: before.permissions_json,
              })
            : null,
          after_json: JSON.stringify({
            name,
            role: input.role,
            active: input.active ? 1 : 0,
            max_discount_bp: input.maxDiscountBp,
            permissions_json: permissionsJson(input.permissions),
            pin_changed: Boolean(input.pin),
          }),
          device_id: deviceId,
          staff_id: actor ?? '',
          created_at: now,
        });
      return row;
    },
    { now, actor, tables: writeScope('staff', 'audit_log') },
  );
}

export type AuditFilters = {
  from: string;
  to: string;
  action?: string;
  staffId?: string;
  deviceId?: string;
};

export type AuditRow = {
  row: SyncedRow;
  staffName: string;
  deviceName: string;
  summary: string;
};

const ACTION_LABELS: Record<string, string> = {};
for (const action of [
  'shop_change',
  'staff_change',
  'branch_change',
  'bundle_change',
  'price_change',
  'cost_change',
  'track_stock_change',
  'credit_limit_change',
  'override',
  'void',
  'reissue',
  'refund',
  'sale_backdated',
  'sale_recovered',
  'discount_over_limit',
  'product_delete',
  'party_delete',
  'stock_count',
  'supplier_return',
  'backup_restore',
  'drawer_open',
  'device_change',
  'device_enrol_code',
  'device_revoke',
  'ops_import',
  'pin_reset',
  'day_close_difference',
  'sync_ops_discarded',
  'sync_conflict_ack',
  'cache_rebuilt',
  'owner_signin',
  'owner_export',
  'owner_export_restart',
  'operator_export',
  'operator_file_gc',
  'operator_import',
  'tenant_restore',
  'tenant_purge',
  'tenant_change',
  'shop_created',
  'tenant_status_change',
  'owner_email_change',
  'support_access_start',
  'support_access_end',
]) {
  ACTION_LABELS[action] = action;
}

export const AUDIT_ACTIONS = Object.keys(ACTION_LABELS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Ids and foreign keys are noise in the Activity summary, never a change to show. */
function isHiddenKey(key: string): boolean {
  return key === 'id' || key.endsWith('_id');
}

function trimmedQty(qtyMilli: unknown): string {
  const milli = Number(qtyMilli);
  if (!Number.isFinite(milli)) return '1';
  const qty = milli / 1000;
  return Number.isInteger(qty) ? String(qty) : String(Number(qty.toFixed(3)));
}

function isBundleItem(
  value: unknown,
): value is { component_product_id: unknown; qty_milli?: unknown } {
  return isPlainObject(value) && 'component_product_id' in value;
}

function countItems(count: number): string {
  return count === 1 ? '1 item' : `${count} items`;
}

function formatItems(
  items: readonly unknown[],
  names?: ReadonlyMap<string, string>,
): string {
  if (!names || !items.every(isBundleItem)) return countItems(items.length);
  const parts = items.map((item) => {
    const name = names.get(String(item.component_product_id));
    return name ? `${name} ×${trimmedQty(item.qty_milli)}` : null;
  });
  if (parts.some((part) => part === null)) return countItems(items.length);
  const shown = parts.slice(0, 3) as string[];
  const hidden = parts.length - shown.length;
  return `${shown.join(', ')}${hidden > 0 ? ` +${hidden}` : ''}`;
}

function formatObject(
  value: Record<string, unknown>,
  names?: ReadonlyMap<string, string>,
): string {
  return Object.entries(value)
    .filter(([key]) => !isHiddenKey(key))
    .map(([key, entry]) => `${key}: ${formatValue(entry, names)}`)
    .join(', ');
}

function formatValue(
  value: unknown,
  names?: ReadonlyMap<string, string>,
): string {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) return formatItems(value, names);
  if (isPlainObject(value)) return formatObject(value, names);
  return String(value);
}

/** Short human summary of the before/after JSON (screens/17 Activity). */
export function auditSummary(
  row: SyncedRow,
  names?: ReadonlyMap<string, string>,
): string {
  const before = parseJsonObject(row.before_json);
  const after = parseJsonObject(row.after_json);
  if (after) {
    const keys = Object.keys(after).filter((key) => !isHiddenKey(key));
    const parts = keys
      .filter((key) => !before || before[key] !== after[key])
      .slice(0, 4)
      .map(
        (key) =>
          `${key}: ${formatValue(before?.[key], names)} → ${formatValue(after[key], names)}`,
      );
    if (parts.length > 0) return parts.join(' · ').slice(0, 240);
  }
  if (before) return formatObject(before, names).slice(0, 240);
  return '';
}

/** Component product ids referenced by a bundle_change row's recipe snapshots. */
function bundleComponentIds(row: SyncedRow): string[] {
  if (row.action !== 'bundle_change') return [];
  const ids: string[] = [];
  for (const json of [row.before_json, row.after_json]) {
    const items = parseJsonObject(json)?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (isBundleItem(item)) ids.push(String(item.component_product_id));
    }
  }
  return ids;
}

function zoneOffsetMs(at: number, timeZone: string): number {
  const name =
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    })
      .formatToParts(new Date(at))
      .find((part) => part.type === 'timeZoneName')?.value ?? 'GMT+00:00';
  const match = /GMT([+-])(\d{2}):(\d{2})/u.exec(name);
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3])) * 60_000;
}

function rangeEpochs(
  filters: AuditFilters,
  timeZone: string,
): { start: number; end: number } {
  // A cleared date picker emits ""; Date.parse("T12:00:00Z") is NaN and the
  // time-zone offset formatter would throw. Return an empty range instead.
  if (!isBusinessDate(filters.from) || !isBusinessDate(filters.to)) {
    return { start: 0, end: 0 };
  }
  const from = Date.parse(`${filters.from}T12:00:00Z`);
  const to = Date.parse(`${filters.to}T12:00:00Z`);
  // The shop's local day boundaries, not a fixed +05:00 (screens/17 Activity).
  const start =
    Date.parse(`${filters.from}T00:00:00Z`) - zoneOffsetMs(from, timeZone);
  const end =
    Date.parse(`${filters.to}T23:59:59.999Z`) - zoneOffsetMs(to, timeZone);
  return { start, end };
}

export async function loadAuditRows(
  db: BikriDb,
  from: string,
  to: string,
): Promise<AuditRow[]> {
  const shop = await db.shop.get('shop');
  const timeZone = shopTimeZoneValue(shop);
  const { start, end } = rangeEpochs({ from, to }, timeZone);
  const rows = await db.audit_log
    .where('created_at')
    .between(start, end, true, true)
    .toArray();
  const staff = await db.staff.bulkGet([
    ...new Set(rows.map((row) => String(row.staff_id))),
  ]);
  const devices = await db.devices.bulkGet([
    ...new Set(rows.map((row) => String(row.device_id))),
  ]);
  const staffMap = new Map(
    staff
      .filter((row): row is MasterRow => row !== undefined)
      .map((row) => [row.id, row]),
  );
  const deviceMap = new Map(
    devices
      .filter((row): row is SyncedRow => row !== undefined)
      .map((row) => [row.id, row]),
  );
  const nameIds = new Set<string>();
  for (const row of rows) {
    for (const id of bundleComponentIds(row)) nameIds.add(id);
    if (
      row.action === 'bundle_change' &&
      row.entity === 'product' &&
      row.entity_id
    ) {
      nameIds.add(String(row.entity_id));
    }
  }
  const products =
    nameIds.size > 0 ? await db.products.bulkGet([...nameIds]) : [];
  const names = new Map(
    products
      .filter((row): row is MasterRow => row !== undefined)
      .map((row) => [String(row.id), String(row.name_en ?? row.name ?? '')]),
  );
  const localDevice = await deviceInfo(db);
  return rows
    .sort((a, b) => n(b.created_at) - n(a.created_at))
    .map((row) => ({
      row,
      staffName: String(staffMap.get(String(row.staff_id))?.name ?? ''),
      deviceName: String(
        deviceMap.get(String(row.device_id))?.name ??
          deviceMap.get(String(row.device_id))?.code ??
          (String(row.device_id) === String(localDevice?.id ?? '')
            ? localDevice?.name
            : '') ??
          '',
      ),
      summary: auditSummary(row, names),
    }));
}

/** Pure action/staff/device filter for an already loaded audit range. */
export function filterAuditRows(
  rows: readonly AuditRow[],
  filters: AuditFilters,
): AuditRow[] {
  return rows.filter(
    (entry) =>
      (!filters.action || entry.row.action === filters.action) &&
      (!filters.staffId || entry.row.staff_id === filters.staffId) &&
      (!filters.deviceId || entry.row.device_id === filters.deviceId),
  );
}

export async function auditList(
  db: BikriDb,
  filters: AuditFilters,
): Promise<AuditRow[]> {
  return filterAuditRows(
    await loadAuditRows(db, filters.from, filters.to),
    filters,
  );
}

export function auditCsv(rows: readonly AuditRow[], timeZone: string): string {
  const time = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const header = ['time', 'staff', 'device', 'action', 'entity', 'summary'];
  return `${[header.join(',')]
    .concat(
      rows.map((entry) =>
        [
          time.format(n(entry.row.created_at)).replace(', ', ' '),
          entry.staffName || String(entry.row.staff_id ?? ''),
          entry.deviceName || String(entry.row.device_id ?? ''),
          String(entry.row.action),
          String(entry.row.entity),
          entry.summary,
        ]
          .map(csvCell)
          .join(','),
      ),
    )
    .join('\r\n')}\r\n`;
}

export type { Permission };

/** Replace or remove the shop logo and queue the PNG for R2 (screens/17). */
export async function updateShopLogo(
  db: BikriDb,
  logo: LogoData | null,
  actor: string | null,
  now = Date.now(),
): Promise<void> {
  const device = await deviceInfo(db);
  const deviceId = String(device?.id ?? '');
  const logoKey = logo ? `shop/logo-${logo.sha256}.png` : null;
  await writeAction(
    db,
    async (w) => {
      const current = await w.table<MasterRow, string>('shop').get('shop');
      if (!current) throw new SettingsError('name');
      const keyChanged =
        String(current.logo_key ?? '') !== String(logoKey ?? '');
      if (keyChanged) await w.update('shop', 'shop', { logo_key: logoKey });
      if (logo) {
        // A restored/synced shop can carry `logo_key` without the local bitmap;
        // re-selecting the same image on this till must still restore it. Also
        // re-queue the upload when no pending copy exists: the shop row can sync
        // before the PNG upload finishes/fails, leaving other tills unable to fetch it.
        const queue = w.table<FileQueueEntry, number>('file_queue');
        const existing = await queue.toArray();
        if (
          !existing.some(
            (entry) =>
              entry.kind === 'logo' &&
              entry.sha256 === logo.sha256 &&
              (entry.status === 'pending' || entry.status === 'uploading'),
          )
        )
          await queue.add({
            kind: 'logo',
            target_id: 'shop',
            blob: logo.png,
            sha256: logo.sha256,
            staff_id: actor,
            status: 'pending',
            created_at: now,
          });
        const kv = w.table<{ key: string; value: unknown }, string>('kv');
        await kv.bulkPut([
          { key: LOGO_BITMAP_KEY, value: logo.bitmap },
          { key: LOGO_BITMAP_SOURCE_KEY, value: logoKey },
        ]);
      } else {
        const kv = w.table<{ key: string; value: unknown }, string>('kv');
        await kv.bulkDelete([LOGO_BITMAP_KEY, LOGO_BITMAP_SOURCE_KEY]);
      }
      if (keyChanged)
        await auditLog(w, {
          action: 'shop_change',
          entity: 'shop',
          entity_id: 'shop',
          before_json: JSON.stringify({ logo_key: current.logo_key ?? null }),
          after_json: JSON.stringify({ logo_key: logoKey }),
          device_id: deviceId,
          staff_id: actor ?? '',
          created_at: now,
        });
    },
    { now, actor, tables: writeScope('shop', 'file_queue', 'audit_log') },
  );
  if (logo && logoKey) {
    await putFile(db.tenantId, logoKey, logo.png).catch(() => undefined);
  }
}
