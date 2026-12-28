import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/auth/crypto.ts';
import { api, json, seedShop } from '../helpers/fixtures.ts';

const CONFLICT_ID = '01JC0000000000000000000F1';
const EXTRA_ID = '01JC0000000000000000000F3';
const OP_ID = '01JC0000000000000000000F2';

async function conflict(tenantId: string, id = CONFLICT_ID): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO sync_conflicts (tenant_id, id, op_id, tbl, row_id, kind, fields_json, resolution, at) VALUES (?1, ?2, ?3, 'sales', 'row', 'over_refund', '{}', 'needs_owner', ?4)",
  )
    .bind(tenantId, id, OP_ID, Date.now())
    .run();
}

describe('operator usage isolation (13 §5, 10 §8)', () => {
  it('device revoke with a colliding id revokes only the path tenant device', async () => {
    const a = await seedShop('Revoke A');
    const b = await seedShop('Revoke B');
    const sharedDeviceId = '01JC0000000000000000000DV';
    const now = Date.now();
    for (const [shop, token] of [
      [a, 'a-colliding-device-token'],
      [b, 'b-colliding-device-token'],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO devices (tenant_id, id, name, branch_id, device_code, token_hash, is_admin, kind, enrolled_at, enrolled_by, created_at, updated_at)
         VALUES (?1, ?2, 'Colliding', ?3, 'Z', ?4, 0, 'till', ?5, 'operator:test', ?5, ?5)`,
      )
        .bind(
          shop.tenantId,
          sharedDeviceId,
          shop.branchId,
          await sha256Hex(token),
          now,
        )
        .run();
    }
    const res = await api(
      `/admin/tenants/${a.tenantId}/devices/${sharedDeviceId}/revoke`,
      { method: 'POST' },
    );
    expect(res.status).toBe(200);
    const rows = await env.DB.prepare(
      'SELECT tenant_id, revoked_at FROM devices WHERE id = ?1 ORDER BY tenant_id',
    )
      .bind(sharedDeviceId)
      .all<{ tenant_id: string; revoked_at: number | null }>();
    const byTenant = new Map(rows.results.map((r) => [r.tenant_id, r]));
    expect(byTenant.get(a.tenantId)?.revoked_at).not.toBeNull();
    expect(byTenant.get(b.tenantId)?.revoked_at).toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id = ?1 AND action = 'device_revoke'",
      )
        .bind(b.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });
  });

  it('lifecycle transitions on A leave B status, seen marks, devices and audit untouched', async () => {
    const a = await seedShop('Life A');
    const b = await seedShop('Life B');
    const seenA = Date.now() - 60_000;
    const seenB = Date.now() - 30_000;
    await env.DB.prepare(
      'UPDATE devices SET read_only_seen_at = ?2 WHERE tenant_id = ?1 AND id = ?3',
    )
      .bind(a.tenantId, seenA, a.till.id)
      .run();
    await env.DB.prepare(
      'UPDATE devices SET read_only_seen_at = ?2 WHERE tenant_id = ?1 AND id = ?3',
    )
      .bind(b.tenantId, seenB, b.till.id)
      .run();
    const setStatus = async (id: string, action: string, reason: string) =>
      api(`/admin/tenants/${id}/${action}`, {
        method: 'POST',
        json: { reason },
      });
    expect((await setStatus(a.tenantId, 'read-only', 'Unpaid')).status).toBe(
      200,
    );
    expect((await setStatus(a.tenantId, 'suspend', 'Gone')).status).toBe(200);
    const react = await setStatus(a.tenantId, 'reactivate', 'Paid');
    expect(react.status).toBe(200);
    expect(
      (await json<{ tenant: { status: string } }>(react)).tenant.status,
    ).toBe('active');
    const bState = await env.DB.prepare(
      'SELECT t.status, (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = t.id AND d.read_only_seen_at IS NOT NULL) AS seen, (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = t.id AND d.revoked_at IS NULL) AS active FROM tenants t WHERE t.id = ?1',
    )
      .bind(b.tenantId)
      .first<{ status: string; seen: number; active: number }>();
    expect(bState).toEqual({ status: 'active', seen: 1, active: 2 });
    const aSeen = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM devices WHERE tenant_id = ?1 AND read_only_seen_at IS NOT NULL',
    )
      .bind(a.tenantId)
      .first<{ n: number }>();
    expect(aSeen?.n).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id = ?1 AND action LIKE 'tenant_status_change'",
      )
        .bind(b.tenantId)
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id = ?1 AND action LIKE 'tenant_status_change'",
        )
          .bind(a.tenantId)
          .first<{ n: number }>()
      )?.n,
    ).toBe(3);
    const deleted = await api(`/admin/tenants/${a.tenantId}/delete`, {
      method: 'POST',
      json: { confirm_slug: a.slug, reason: 'Closed' },
    });
    expect(deleted.status).toBe(202);
    const after = await env.DB.prepare(
      'SELECT t.status, (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = t.id AND d.revoked_at IS NULL) AS active FROM tenants t WHERE t.id = ?1',
    )
      .bind(b.tenantId)
      .first<{ status: string; active: number }>();
    expect(after).toEqual({ status: 'active', active: 2 });
  });

  it('reports colliding conflict ids per shop, never merged', async () => {
    const a = await seedShop('Usage A');
    const b = await seedShop('Usage B');
    await conflict(a.tenantId);
    await conflict(a.tenantId, EXTRA_ID);
    await conflict(b.tenantId);

    const usage = await json<{
      open_conflicts: { tenant_id: string; count: number }[];
    }>(await api('/admin/usage'));

    const forA = usage.open_conflicts.filter(
      (row) => row.tenant_id === a.tenantId,
    );
    const forB = usage.open_conflicts.filter(
      (row) => row.tenant_id === b.tenantId,
    );
    expect(forA).toEqual([{ tenant_id: a.tenantId, count: 2 }]);
    expect(forB).toEqual([{ tenant_id: b.tenantId, count: 1 }]);
  });

  it('GET /admin/tenants scopes colliding device, shop, conflict and usage ids per shop', async () => {
    const a = await seedShop('Tenant List A');
    const b = await seedShop('Tenant List B');
    const sharedDevice = '01JC000000000000000000D1';
    const sharedConflict = '01JC000000000000000000C1';
    const now = Date.now();
    for (const [shop, revokedAt] of [
      [a, null],
      [b, now],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO devices (tenant_id, id, name, branch_id, device_code, token_hash, is_admin, kind, enrolled_at, enrolled_by, created_at, updated_at, revoked_at)
         VALUES (?1, ?2, 'Colliding', ?3, 'Z', ?6, 0, 'till', ?4, 'operator:test', ?4, ?4, ?5)`,
      )
        .bind(
          shop.tenantId,
          sharedDevice,
          shop.branchId,
          now,
          revokedAt,
          `hash-${shop.tenantId}`,
        )
        .run();
    }
    await conflict(a.tenantId, sharedConflict);
    await conflict(a.tenantId, EXTRA_ID);
    await conflict(b.tenantId, sharedConflict);
    const day = new Date(now).toISOString().slice(0, 10);
    for (const [shop, rowsWritten, rowsRead, pushes] of [
      [a, 123, 45, 2],
      [b, 7, 8, 1],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO tenant_usage (tenant_id, day, pushes, rows_written, rows_read)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(tenant_id, day) DO UPDATE SET pushes = excluded.pushes, rows_written = excluded.rows_written, rows_read = excluded.rows_read`,
      )
        .bind(shop.tenantId, day, pushes, rowsWritten, rowsRead)
        .run();
    }
    const res = await api('/admin/tenants');
    expect(res.status).toBe(200);
    const body = await json<{
      tenants: Array<{
        id: string;
        devices: number;
        conflicts: number;
        setup_completed: boolean;
        today: { rows_written: number; rows_read: number; pushes: number };
      }>;
    }>(res);
    const forA = body.tenants.find((row) => row.id === a.tenantId);
    const forB = body.tenants.find((row) => row.id === b.tenantId);
    expect(forA).toMatchObject({
      devices: 3,
      conflicts: 2,
      setup_completed: true,
      today: { rows_written: 123, rows_read: 45, pushes: 2 },
    });
    expect(forB).toMatchObject({
      devices: 2,
      conflicts: 1,
      setup_completed: true,
      today: { rows_written: 7, rows_read: 8, pushes: 1 },
    });
  });
});
