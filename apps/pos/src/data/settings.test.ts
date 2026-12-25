import { hashPin } from '@bikri/core';
import type { SyncedRow } from '@bikri/db';
import { LOCALE_CODES, loadAreaCatalog } from '@bikri/i18n';
import { afterEach, describe, expect, it } from 'vitest';
import { previewBlocks } from '../print/ReceiptPreview.tsx';
import { addProduct, cartTotals, emptyCart, shopMoney } from './cart.ts';
import { receiptShop } from './receipt.ts';
import {
  AUDIT_ACTIONS,
  auditCsv,
  auditList,
  auditSummary,
  loadAuditRows,
  SettingsError,
  saveStaff,
  shopSettings,
  staffList,
  updateBranchSettings,
  updateShopLogo,
  updateShopSettings,
} from './settings.ts';
import { dropTestDbs } from './testDb.ts';
import { addShop, NOW, readyDb } from './testShop.ts';

afterEach(dropTestDbs);

const TZ = 'Asia/Karachi';
const TODAY = '2026-10-27';

async function setup(prefix = 'settings') {
  const db = await readyDb(prefix);
  await addShop(db, { name: 'Bikri Mobile', timezone: TZ });
  return db;
}

describe('activity date filters (screens/17)', () => {
  it('returns no rows for a cleared or impossible date instead of throwing', async () => {
    const db = await setup();
    await expect(loadAuditRows(db, '', '')).resolves.toEqual([]);
    await expect(
      loadAuditRows(db, '2026-02-31', '2026-03-01'),
    ).resolves.toEqual([]);
  });
});

describe('shop and staff settings (screens/17)', () => {
  it('keeps a cleared tax label blank so the preview uses the Urdu receipt fallback after reopening', async () => {
    const db = await setup();
    await updateShopSettings(
      db,
      { tax_rate_bp: 1700, receipt_language: 'ur', tax_label: 'GST' },
      'st-1',
      NOW + 1,
    );
    await updateShopSettings(db, { tax_label: '' }, 'st-1', NOW + 2);
    const form = shopSettings(await db.shop.get('shop'));
    expect(form.tax_label).toBe('');
    const { shop } = await receiptShop(db);
    expect(shop.taxLabel).toBe('سیلز ٹیکس');
    const blocks = previewBlocks({
      ...form,
      header: form.receipt_header,
      footer: form.receipt_footer,
      inclusive: form.tax_mode === 'inclusive',
    });
    expect(blocks).toContainEqual(
      expect.objectContaining({ t: 'pair', left: `${shop.taxLabel} 17%` }),
    );
  });

  it('AC 1/8: saves receipt tax and the next inclusive bill uses it; old rows stay', async () => {
    const db = await setup();
    await db.sales.add({
      id: 'old-sale',
      total: 100000,
      business_date: TODAY,
      created_at: NOW,
      status: 'paid',
    });
    await updateShopSettings(
      db,
      { tax_rate_bp: 1700, tax_mode: 'inclusive' },
      'st-1',
      NOW + 1,
    );
    const shop = await db.shop.get('shop');
    expect(shop).toMatchObject({ tax_rate_bp: 1700, tax_mode: 'inclusive' });
    const audits = await auditList(db, {
      from: TODAY,
      to: TODAY,
      action: 'shop_change',
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.summary).toContain('tax_rate_bp');
    const product = {
      id: 'p1',
      name_en: 'Phone',
      name_ur: '',
      price: 1170000,
      avg_cost: 0,
      track_stock: 0,
      unit: 'pc',
      sku: 'P-1',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null,
      rev: 1,
    };
    const cart = addProduct(emptyCart('c1'), product as never, 1000, 'avg');
    const totals = cartTotals(cart, shopMoney(shop));
    expect(totals).toMatchObject({ total: 1170000, tax: 170000 });
    expect((await db.sales.get('old-sale'))?.total).toBe(100000);
  });

  it('validates shop fields and forces tax_mode off when tax is 0', async () => {
    const db = await setup('validation');
    await addShop(db, { tax_rate_bp: 1700, tax_mode: 'inclusive' });
    await expect(
      updateShopSettings(db, { name: '  ' }, 'st-1', NOW),
    ).rejects.toMatchObject({ code: 'name' });
    await expect(
      updateShopSettings(db, { tax_rate_bp: 5001 }, 'st-1', NOW),
    ).rejects.toMatchObject({ code: 'tax' });
    await expect(
      updateBranchSettings(
        db,
        'br-1',
        { name: 'Main', bill_prefix: 'a', address: '', phone: '' },
        'st-1',
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'prefix' });
    await updateShopSettings(
      db,
      { tax_rate_bp: 0, tax_mode: 'inclusive' },
      'st-1',
      NOW + 1,
    );
    expect((await db.shop.get('shop'))?.tax_mode).toBe('exclusive');
    expect(
      (
        await db.audit_log
          .where('created_at')
          .between(NOW, NOW + 10)
          .toArray()
      ).filter((row) => row.action === 'shop_change'),
    ).toHaveLength(1);
  });

  it('writes no shop_change audit row when nothing changed (SYNC-L9)', async () => {
    const db = await setup('no-change');
    const before = await db.shop.get('shop');
    const saved = await updateShopSettings(
      db,
      {
        name: 'Bikri Mobile',
        phone: '+923001234567',
        address: 'Main Bazaar',
        tax_rate_bp: 0,
        tax_mode: 'exclusive',
      },
      'st-1',
      NOW,
    );
    expect(saved.updated_at).toBe(before?.updated_at);
    expect(await db.audit_log.count()).toBe(0);
    expect(await db.outbox.count()).toBe(0);
    // One real change still audits only the fields that changed.
    await updateShopSettings(
      db,
      { name: 'Bikri Mobile', round_total_to: 500 },
      'st-1',
      NOW + 1,
    );
    const rows = await db.audit_log.toArray();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(String(rows[0]?.after_json))).toEqual({
      round_total_to: 500,
    });
  });

  it('AC 3: cannot remove the last active owner; can add a cashier with a PIN', async () => {
    const db = await setup('staff');
    await expect(
      saveStaff(
        db,
        {
          id: 'st-1',
          name: 'Adnan',
          role: 'manager',
          active: false,
          maxDiscountBp: 500,
          permissions: {},
        },
        'st-1',
        NOW,
      ),
    ).rejects.toBeInstanceOf(SettingsError);
    const pin = await hashPin('2580', 1000);
    const cashier = await saveStaff(
      db,
      {
        name: 'Sana',
        role: 'cashier',
        active: true,
        maxDiscountBp: 0,
        permissions: { 'refund.create': true },
        pin: { ...pin, pin_length: 4 },
      },
      'st-1',
      NOW + 1,
    );
    expect(cashier).toMatchObject({
      name: 'Sana',
      role: 'cashier',
      active: 1,
      permissions_json: JSON.stringify({ 'refund.create': true }),
    });
    const list = await staffList(db);
    expect(list.map((row) => [row.staff.name, row.isLastOwner])).toEqual([
      ['Adnan', true],
      ['Sana', false],
    ]);
    const audits = await auditList(db, {
      from: TODAY,
      to: TODAY,
      action: 'staff_change',
    });
    expect(audits[0]?.summary).toContain('name');
    expect(auditCsv(audits, TZ).split('\r\n')[0]).toBe(
      'time,staff,device,action,entity,summary',
    );
  });

  it('caps NTN/STRN at 30 characters on the settings write path', async () => {
    const db = await setup();
    await updateShopSettings(
      db,
      { ntn: '9'.repeat(45), strn: '8'.repeat(45) },
      'st-1',
      NOW,
    );
    const shop = await db.shop.get('shop');
    expect(shop?.ntn).toBe('9'.repeat(30));
    expect(shop?.strn).toBe('8'.repeat(30));
  });
});

describe('settings helpers', () => {
  it('fills shop defaults and maps every stored receipt flag', () => {
    expect(shopSettings(undefined)).toMatchObject({
      tax_mode: 'exclusive',
      receipt_language: 'app',
      number_grouping: 'intl',
      refund_rounding: 'nearest',
      show_payment_details: true,
      show_cashier_on_receipt: true,
      show_shop_name_on_receipt: true,
      show_logo_on_receipt: true,
      show_bundle_items: true,
      show_you_saved: false,
      print_warranty: true,
    });
    expect(
      shopSettings({
        id: 'shop',
        tax_mode: 'inclusive',
        receipt_language: 'ur',
        number_grouping: 'lakh',
        refund_rounding: 'down',
        round_total_to: 500,
        show_payment_details: 0,
        show_cashier_on_receipt: 0,
        show_shop_name_on_receipt: 0,
        show_logo_on_receipt: 0,
        show_bundle_items: 0,
        show_you_saved: 1,
        print_warranty: 1,
      } as SyncedRow),
    ).toMatchObject({
      tax_mode: 'inclusive',
      receipt_language: 'ur',
      number_grouping: 'lakh',
      refund_rounding: 'down',
      round_total_to: 500,
      show_payment_details: false,
      show_cashier_on_receipt: false,
      show_shop_name_on_receipt: false,
      show_logo_on_receipt: false,
      show_bundle_items: false,
      show_you_saved: true,
      print_warranty: true,
    });
  });

  it('saves show_bundle_items as a 0/1 shop flag and audits the change', async () => {
    const db = await setup('bundle-setting');
    expect(shopSettings(await db.shop.get('shop')).show_bundle_items).toBe(
      true,
    );
    await updateShopSettings(db, { show_bundle_items: false }, 'st-1', NOW);
    expect((await db.shop.get('shop'))?.show_bundle_items).toBe(0);
    expect(shopSettings(await db.shop.get('shop')).show_bundle_items).toBe(
      false,
    );
    const audits = await db.audit_log
      .where('created_at')
      .between(NOW, NOW + 10)
      .toArray();
    expect(audits.map((row) => row.action)).toContain('shop_change');
    await updateShopSettings(db, { show_bundle_items: true }, 'st-1', NOW + 1);
    expect((await db.shop.get('shop'))?.show_bundle_items).toBe(1);
  });

  it('rejects a missing shop/branch, saves a valid branch and replaces or removes the logo', async () => {
    const bare = await readyDb('bare');
    await expect(
      updateShopSettings(bare, { name: 'No shop' }, 'st-1', NOW),
    ).rejects.toMatchObject({ code: 'name' });
    const db = await setup('branch');
    const branch = await updateBranchSettings(
      db,
      'br-1',
      {
        name: 'Main',
        bill_prefix: 'MAIN',
        address: 'Hall Road',
        phone: '0300',
      },
      'st-1',
      NOW,
    );
    expect(branch).toMatchObject({ bill_prefix: 'MAIN' });
    await expect(
      updateBranchSettings(
        db,
        'missing',
        { name: 'Main', bill_prefix: 'MAIN', address: '', phone: '' },
        'st-1',
        NOW,
      ),
    ).rejects.toBeInstanceOf(SettingsError);

    const logo = {
      png: new Blob(['png']),
      sha256: 'abc123',
      bitmap: {
        width: 1,
        height: 1,
        data: new Uint8Array([0]),
        format: 'gray' as const,
      },
    };
    await updateShopLogo(db, logo, null, NOW + 1);
    expect((await db.shop.get('shop'))?.logo_key).toBe('shop/logo-abc123.png');
    expect((await db.kv.get('logo_bitmap'))?.value).toBeDefined();
    expect((await db.kv.get('logo_bitmap_key'))?.value).toBe(
      'shop/logo-abc123.png',
    );
    // Re-selecting the same image repairs a missing local bitmap (e.g. a restored
    // or synced shop that only had shop.logo_key).
    await db.kv.delete('logo_bitmap');
    await db.kv.delete('logo_bitmap_key');
    const outboxAtRepair = await db.outbox.count();
    const filesAtRepair = await db.file_queue.count();
    await updateShopLogo(db, logo, null, NOW + 1);
    expect((await db.kv.get('logo_bitmap'))?.value).toBeDefined();
    expect((await db.kv.get('logo_bitmap_key'))?.value).toBe(
      'shop/logo-abc123.png',
    );
    expect(await db.outbox.count()).toBe(outboxAtRepair);
    expect(await db.file_queue.count()).toBe(filesAtRepair);
    // If the upload queue is empty, re-selecting the same logo queues the PNG again
    // so another till can fetch it from R2.
    await db.file_queue.clear();
    await updateShopLogo(db, logo, null, NOW + 1);
    expect(await db.file_queue.count()).toBe(1);
    expect((await db.file_queue.toArray())[0]).toMatchObject({
      kind: 'logo',
      sha256: 'abc123',
      status: 'pending',
    });
    await updateShopLogo(db, null, 'st-1', NOW + 2);
    expect((await db.shop.get('shop'))?.logo_key).toBeNull();
    expect(await db.kv.get('logo_bitmap')).toBeUndefined();
    expect(await db.kv.get('logo_bitmap_key')).toBeUndefined();
    // No-op branch and logo saves write neither an audit/file_queue row nor an outbox op.
    const outboxBefore = await db.outbox.count();
    const auditBefore = await db.audit_log.count();
    const filesBefore = await db.file_queue.count();
    await updateBranchSettings(
      db,
      'br-1',
      {
        name: 'Main',
        bill_prefix: 'MAIN',
        address: 'Hall Road',
        phone: '0300',
      },
      'st-1',
      NOW + 3,
    );
    await updateShopLogo(db, null, 'st-1', NOW + 4);
    expect(await db.outbox.count()).toBe(outboxBefore);
    expect(await db.audit_log.count()).toBe(auditBefore);
    expect(await db.file_queue.count()).toBe(filesBefore);
  });

  it('does not audit an unchanged staff edit', async () => {
    const db = await setup('staff-noop');
    await db.staff.update('st-1', { max_discount_bp: 0 });
    const staff = await db.staff.get('st-1');
    if (!staff) throw new Error('missing staff');
    const auditBefore = await db.audit_log.count();
    await saveStaff(
      db,
      {
        id: staff.id,
        name: String(staff.name),
        role: 'owner',
        active: true,
        maxDiscountBp: Number(staff.max_discount_bp ?? 0),
        permissions: {},
      },
      'st-1',
      NOW + 5,
    );
    expect(await db.audit_log.count()).toBe(auditBefore);
  });

  it('validates staff input and updates an existing cashier', async () => {
    const db = await setup('staff-more');
    await expect(
      saveStaff(
        db,
        {
          name: ' ',
          role: 'cashier',
          active: true,
          maxDiscountBp: 0,
          permissions: {},
        },
        'st-1',
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'name' });
    await expect(
      saveStaff(
        db,
        {
          name: 'X',
          role: 'cashier',
          active: true,
          maxDiscountBp: 10001,
          permissions: {},
        },
        'st-1',
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'discount' });
    await expect(
      saveStaff(
        db,
        {
          name: 'X',
          role: 'cashier',
          active: true,
          maxDiscountBp: 0,
          permissions: {},
        },
        'st-1',
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'pin' });
    const pin = await hashPin('2580', 1000);
    await expect(
      saveStaff(
        db,
        {
          name: 'X',
          role: 'cashier',
          active: true,
          maxDiscountBp: 0,
          permissions: {},
          pin: { ...pin, pin_length: 3 },
        },
        'st-1',
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'pin' });
    const cashier = await saveStaff(
      db,
      {
        name: 'Sana',
        role: 'cashier',
        active: true,
        maxDiscountBp: 500,
        permissions: {},
        pin: { ...pin, pin_length: 4 },
      },
      'st-1',
      NOW + 1,
    );
    const updated = await saveStaff(
      db,
      {
        id: cashier.id,
        name: 'Sana Ali',
        role: 'cashier',
        active: false,
        maxDiscountBp: 1000,
        permissions: { 'report.view': false },
      },
      null,
      NOW + 2,
    );
    expect(updated).toMatchObject({
      name: 'Sana Ali',
      active: 0,
      max_discount_bp: 1000,
      permissions_json: JSON.stringify({ 'report.view': false }),
    });
  });

  it('summarises audit JSON and filters activity by action/staff/device', async () => {
    expect(
      auditSummary({
        id: 'a1',
        before_json: null,
        after_json: '{"a":1}',
      } as SyncedRow),
    ).toBe('a: — → 1');
    expect(
      auditSummary({
        id: 'a2',
        before_json: '{"a":1}',
        after_json: null,
      } as SyncedRow),
    ).toContain('a');
    expect(
      auditSummary({
        id: 'a3',
        before_json: 'bad',
        after_json: 'bad',
      } as SyncedRow),
    ).toBe('');
    expect(
      auditSummary({
        id: 'a4',
        before_json: '{"a":1}',
        after_json: '{"a":1,"b":{"c":2}}',
      } as SyncedRow),
    ).toContain('b: — → c: 2');
    const names = new Map([
      ['p1', 'Cable 1 m'],
      ['p2', 'SIM tool'],
    ]);
    expect(
      auditSummary(
        {
          id: 'a5',
          action: 'bundle_change',
          before_json: null,
          after_json: JSON.stringify({
            bundle_id: 'bnd-1',
            items: [
              { component_product_id: 'p1', qty_milli: 1000 },
              { component_product_id: 'p2', qty_milli: 2500 },
            ],
          }),
        } as SyncedRow,
        names,
      ),
    ).toBe('items: — → Cable 1 m ×1, SIM tool ×2.5');
    expect(
      auditSummary({
        id: 'a6',
        before_json: '{"id":"x","bundle_id":"b1"}',
        after_json: null,
      } as SyncedRow),
    ).toBe('');

    const db = await setup('audit');
    await db.audit_log.bulkAdd([
      {
        id: 'a1',
        action: 'shop_change',
        entity: 'shop',
        entity_id: 'shop',
        before_json: '{"name":"A"}',
        after_json: '{"name":"B"}',
        device_id: 'dev-1',
        staff_id: 'st-1',
        created_at: NOW,
      },
      {
        id: 'a2',
        action: 'staff_change',
        entity: 'staff',
        entity_id: 'st-1',
        before_json: null,
        after_json: null,
        device_id: 'missing-device',
        staff_id: 'missing-staff',
        created_at: NOW + 1,
      },
    ] as SyncedRow[]);
    const filtered = await auditList(db, {
      from: TODAY,
      to: TODAY,
      action: 'shop_change',
      staffId: 'st-1',
      deviceId: 'dev-1',
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({
      staffName: 'Adnan',
      deviceName: 'Counter 1',
    });
    const unknown = await auditList(db, {
      from: TODAY,
      to: TODAY,
      action: 'staff_change',
    });
    expect(unknown[0]).toMatchObject({ staffName: '', deviceName: '' });
    const all = await auditList(db, { from: TODAY, to: TODAY });
    expect(all).toHaveLength(2);
    expect(auditCsv(all, TZ)).toContain('shop_change');
  });

  it('names bundle components and hides id keys in Activity rows', async () => {
    const db = await setup('audit-bundle');
    await db.products.bulkAdd([
      {
        id: 'p1',
        name_en: 'Cable 1 m',
        created_at: NOW,
        updated_at: NOW,
        rev: 1,
      },
      {
        id: 'p2',
        name_en: 'SIM tool',
        created_at: NOW,
        updated_at: NOW,
        rev: 1,
      },
      {
        id: 'bnd-1',
        name_en: 'Starter bundle',
        created_at: NOW,
        updated_at: NOW,
        rev: 1,
      },
    ]);
    await db.audit_log.add({
      id: 'bundle-a1',
      action: 'bundle_change',
      entity: 'product',
      entity_id: 'bnd-1',
      before_json: null,
      after_json: JSON.stringify({
        bundle_id: 'bnd-1',
        items: [
          { component_product_id: 'p1', qty_milli: 1000 },
          { component_product_id: 'p2', qty_milli: 500 },
        ],
      }),
      device_id: 'dev-1',
      staff_id: 'st-1',
      created_at: NOW,
    } as SyncedRow);
    const rows = await loadAuditRows(db, TODAY, TODAY);
    expect(rows[0]?.summary).toBe('items: — → Cable 1 m ×1, SIM tool ×0.5');
  });
});

/**
 * Mirrors `CLIENT_AUDIT_ACTIONS` in `apps/api/src/sync/applyOpsShared.ts`, the actions a
 * till may write. Both lists must also be selectable in the Activity filters.
 */
const CLIENT_AUDIT_ACTIONS = [
  'backup_restore',
  'branch_change',
  'bundle_change',
  'cache_rebuilt',
  'cost_change',
  'credit_limit_change',
  'day_close_difference',
  'discount_over_limit',
  'drawer_open',
  'override',
  'party_delete',
  'pin_reset',
  'price_change',
  'product_delete',
  'refund',
  'reissue',
  'sale_backdated',
  'shop_change',
  'staff_change',
  'stock_count',
  'supplier_return',
  'sync_ops_discarded',
  'track_stock_change',
  'void',
] as const;

describe('activity action labels', () => {
  it('has a filter label and an i18n key for every audit action', async () => {
    for (const action of CLIENT_AUDIT_ACTIONS) {
      expect(AUDIT_ACTIONS, `filter list misses ${action}`).toContain(action);
    }
    const actions = new Set([...AUDIT_ACTIONS, ...CLIENT_AUDIT_ACTIONS]);
    for (const locale of LOCALE_CODES) {
      const catalog = (await loadAreaCatalog('office', locale)) as {
        office?: { activity?: Record<string, unknown> };
      };
      const activity = catalog.office?.activity ?? {};
      for (const action of actions) {
        const key = `action_${action}`;
        expect(activity[key], `${locale} missing ${key}`).toEqual(
          expect.any(String),
        );
        expect(String(activity[key]).trim(), `${locale} empty ${key}`).not.toBe(
          '',
        );
      }
    }
  });
});
