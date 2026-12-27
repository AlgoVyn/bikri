import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/index.ts';
import { gcTenantFiles } from '../../src/platform/filesGc.ts';
import { tenantById } from '../../src/platform/tenantAdmin.ts';
import {
  API,
  addSupportDevice,
  api,
  IDS,
  json,
  seedShop,
  setStatus,
  TEST_ORIGIN,
} from '../helpers/fixtures.ts';

async function sha(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const IMG = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4, 87, 69, 66, 80]);

function upload(
  token: string,
  path: string,
  body: Uint8Array,
  type = 'image/webp',
  staffId: string = IDS.owner,
) {
  return api(`/files/${path}`, {
    method: 'PUT',
    token,
    body,
    headers: { 'content-type': type, 'x-bikri-staff': staffId },
  });
}

describe('files (T-033, I7)', () => {
  it('uploads land under t/<tenant>/; B cannot read A’s relative key (404, same as unknown)', async () => {
    const a = await seedShop('Files A');
    const b = await seedShop('Files B');
    const digest = await sha(IMG);
    const up = await upload(
      a.admin.token,
      `product_image/${IDS.product}/${digest}`,
      IMG,
    );
    expect(up.status).toBe(201);
    const { key } = await json<{ key: string }>(up);
    expect(key).toBe(`products/${IDS.product}/${digest}.webp`);
    expect(await env.FILES.head(`t/${a.tenantId}/${key}`)).not.toBeNull();
    expect(
      (
        await upload(
          a.admin.token,
          `product_image/${IDS.product}/${digest}`,
          IMG,
        )
      ).status,
    ).toBe(200);

    const own = await api(`/files/${key}`, { token: a.till.token });
    expect(own.status).toBe(200);
    expect(own.headers.get('cache-control')).toBe(
      'private, max-age=31536000, immutable',
    );
    expect(new Uint8Array(await own.arrayBuffer())).toEqual(IMG);
    const etag = own.headers.get('etag');
    expect(etag).toBeTruthy();
    const notModified = await api(`/files/${key}`, {
      token: a.till.token,
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('etag')).toBe(etag);

    const other = await api(`/files/${key}`, { token: b.till.token });
    const unknown = await api(
      `/files/products/${IDS.product}/${'0'.repeat(64)}.webp`,
      { token: b.till.token },
    );
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual(await unknown.json());
    for (const bad of [
      `../t/${a.tenantId}/${key}`,
      `t/${a.tenantId}/${key}`,
      'd1/2026-10-27.sql.gz',
    ]) {
      expect(
        (await api(`/files/${bad}`, { token: b.till.token })).status,
        bad,
      ).toBe(404);
    }

    // A JPEG keeps its extension so the stored object is served with the right type.
    const jpeg = new Uint8Array([255, 216, 255, 224, 1, 2, 3, 4]);
    const jpegDigest = await sha(jpeg);
    const jpegUp = await upload(
      a.admin.token,
      `product_image/${IDS.product}/${jpegDigest}`,
      jpeg,
      'image/jpeg',
    );
    expect(jpegUp.status).toBe(201);
    const { key: jpegKey } = await json<{ key: string }>(jpegUp);
    expect(jpegKey).toBe(`products/${IDS.product}/${jpegDigest}.jpg`);
    expect(
      (await api(`/files/${jpegKey}`, { token: a.till.token })).status,
    ).toBe(200);

    const bUp = await upload(
      b.admin.token,
      `product_image/${IDS.product}/${digest}`,
      IMG,
    );
    expect(bUp.status).toBe(201);
    expect(await env.FILES.head(`t/${b.tenantId}/${key}`)).not.toBeNull();
  });

  it('checks digest, type and size; permissions, read-only shops and support devices', async () => {
    const a = await seedShop('Files C');
    const digest = await sha(IMG);
    // A cashier lacks catalog.edit, so the photo upload is refused.
    expect(
      (
        await upload(
          a.till.token,
          `product_image/${IDS.product}/${digest}`,
          IMG,
          'image/webp',
          IDS.cashier,
        )
      ).status,
    ).toBe(403);
    // The logo needs shop settings, not just any unlocked staff member.
    expect(
      (
        await upload(
          a.admin.token,
          `logo/shop/${digest}`,
          IMG,
          'image/png',
          IDS.cashier,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await upload(
          a.admin.token,
          `product_image/${IDS.product}/${'a'.repeat(64)}`,
          IMG,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await upload(
          a.admin.token,
          `product_image/${IDS.product}/${digest}`,
          IMG,
          'image/gif',
        )
      ).status,
    ).toBe(415);
    expect(
      (
        await upload(
          a.admin.token,
          `product_image/01JC0000000000000000000099/${digest}`,
          IMG,
        )
      ).status,
    ).toBe(404);
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    const bigDigest = await sha(big);
    expect(
      (
        await upload(
          a.admin.token,
          `product_image/${IDS.product}/${bigDigest}`,
          big,
        )
      ).status,
    ).toBe(413);
    // The target row is checked before the body: an unknown product is 404, not 413.
    expect(
      (
        await upload(
          a.admin.token,
          `product_image/01JC0000000000000000000099/${bigDigest}`,
          big,
        )
      ).status,
    ).toBe(404);
    expect(
      (await upload(a.admin.token, `logo/shop/${digest}`, IMG, 'image/webp'))
        .status,
    ).toBe(415);
    // The bytes must match the declared type, not only the header (review L7).
    expect(
      (
        await upload(
          a.admin.token,
          `product_image/${IDS.product}/${digest}`,
          IMG,
          'image/png',
        )
      ).status,
    ).toBe(415);
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
    ]);
    const pngDigest = await sha(png);
    const logo = await upload(
      a.admin.token,
      `logo/shop/${pngDigest}`,
      png,
      'image/png',
    );
    expect(await json(logo)).toMatchObject({
      key: `shop/logo-${pngDigest}.png`,
    });
    const support = await addSupportDevice(a, Date.now() + 60_000);
    expect(
      (
        await upload(
          support.token,
          `product_image/${IDS.product}/${digest}`,
          IMG,
        )
      ).status,
    ).toBe(403);
    await setStatus(a.tenantId, 'read_only');
    const ro = await upload(
      a.admin.token,
      `product_image/${IDS.product}/${digest}`,
      IMG,
    );
    expect(ro.status).toBe(403);
    expect((await json<{ error: { code: string } }>(ro)).error.code).toBe(
      'TENANT_READ_ONLY',
    );
    expect(
      (
        await api(`/files/shop/logo-${pngDigest}.png`, {
          token: a.till.token,
        })
      ).status,
    ).toBe(200);
  });

  it('GC removes only unreferenced A objects and never touches B', async () => {
    const a = await seedShop('Files GC A');
    const b = await seedShop('Files GC B');
    const digest = await sha(IMG);
    const up = await upload(
      a.admin.token,
      `product_image/${IDS.product}/${digest}`,
      IMG,
    );
    const { key } = await json<{ key: string }>(up);
    await env.DB.prepare(
      'UPDATE products SET image_key = ?3 WHERE tenant_id = ?1 AND id = ?2',
    )
      .bind(a.tenantId, IDS.product, key)
      .run();
    const orphanA = `products/${IDS.product}/${'a'.repeat(64)}.webp`;
    const orphanB = `shop/logo-${'b'.repeat(64)}.png`;
    await env.FILES.put(`t/${a.tenantId}/${orphanA}`, IMG);
    await env.FILES.put(`t/${b.tenantId}/${orphanB}`, IMG);
    const tenant = await tenantById(env, a.tenantId);
    if (!tenant) throw new Error('tenant missing');
    const result = await gcTenantFiles(env, tenant, {
      now: Date.now() + 2 * 24 * 60 * 60 * 1000,
      dryRun: false,
    });
    expect(result).toMatchObject({ unreferenced: 1, deleted: 1 });
    expect(await env.FILES.head(`t/${a.tenantId}/${key}`)).not.toBeNull();
    expect(await env.FILES.head(`t/${a.tenantId}/${orphanA}`)).toBeNull();
    expect(await env.FILES.head(`t/${b.tenantId}/${orphanB}`)).not.toBeNull();
    const usage = await env.DB.prepare(
      'SELECT file_bytes, files_initialized FROM tenants WHERE id = ?1',
    )
      .bind(a.tenantId)
      .first<{ file_bytes: number; files_initialized: number }>();
    expect(usage).toMatchObject({
      file_bytes: IMG.byteLength,
      files_initialized: 1,
    });
  });

  it('reserves bytes once for concurrent identical uploads (API-L3)', async () => {
    const a = await seedShop('Files concurrent upload');
    const digest = await sha(IMG);
    const path = `product_image/${IDS.product}/${digest}`;
    const [first, second] = await Promise.all([
      upload(a.admin.token, path, IMG),
      upload(a.admin.token, path, IMG),
    ]);
    expect(first.status).toBeLessThan(300);
    expect(second.status).toBeLessThan(300);
    const usage = await env.DB.prepare(
      'SELECT file_bytes FROM tenants WHERE id = ?1',
    )
      .bind(a.tenantId)
      .first<{ file_bytes: number }>();
    expect(usage?.file_bytes).toBe(IMG.byteLength);
    expect(
      await env.FILES.head(
        `t/${a.tenantId}/products/${IDS.product}/${digest}.webp`,
      ),
    ).not.toBeNull();
  });

  it('HTTP GC deletes only stale unreferenced A keys and honours colliding relative keys (TCI-H1)', async () => {
    const a = await seedShop('Files HTTP GC A');
    const b = await seedShop('Files HTTP GC B');
    const relativeLogo = 'shop/logo-shared.png';
    const aLogo = `t/${a.tenantId}/${relativeLogo}`;
    const bLogo = `t/${b.tenantId}/${relativeLogo}`;
    const aOrphan = `t/${a.tenantId}/${'products/01JB0000000000000000000004/orphan.webp'}`;
    const bOrphan = `t/${b.tenantId}/${'products/01JB0000000000000000000004/orphan.webp'}`;
    for (const shop of [a, b]) {
      await env.DB.prepare('UPDATE shop SET logo_key = ?2 WHERE tenant_id = ?1')
        .bind(shop.tenantId, relativeLogo)
        .run();
    }
    const stored = new Map<string, string>([
      [aLogo, 'logo-a'],
      [bLogo, 'logo-b'],
      [aOrphan, 'orphan-a'],
      [bOrphan, 'orphan-b'],
    ]);
    const files = {
      async list({ prefix }: { prefix?: string }) {
        return {
          objects: [...stored]
            .filter(([key]) => key.startsWith(prefix ?? ''))
            .map(([key, value]) => ({
              key,
              size: value.length,
              uploaded: new Date(0),
              etag: 'test',
              httpMetadata: {},
              customMetadata: {},
            })),
          truncated: false,
          cursor: '',
        };
      },
      async delete(keys: string | string[]) {
        for (const key of Array.isArray(keys) ? keys : [keys])
          stored.delete(key);
      },
    } as unknown as Env['FILES'];
    const mockEnv = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === 'FILES') return files;
        return Reflect.get(target, prop, receiver);
      },
    });
    const audits = async (tenantId: string) =>
      env.DB.prepare(
        "SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id = ?1 AND action = 'operator_file_gc'",
      )
        .bind(tenantId)
        .first<{ n: number }>();
    const dryRes = await app.request(
      `${API}/admin/tenants/${a.tenantId}/files/gc`,
      {
        method: 'POST',
        headers: { origin: TEST_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ dry_run: true }),
      },
      mockEnv as Env,
    );
    expect(dryRes.status, await dryRes.clone().text()).toBe(200);
    expect(await json(dryRes)).toMatchObject({
      examined: 2,
      unreferenced: 1,
      deleted: 0,
    });
    expect(stored.has(aLogo)).toBe(true);
    expect(stored.has(aOrphan)).toBe(true);
    expect(stored.has(bLogo)).toBe(true);
    expect(stored.has(bOrphan)).toBe(true);
    expect(await audits(a.tenantId)).toEqual({ n: 1 });
    const res = await app.request(
      `${API}/admin/tenants/${a.tenantId}/files/gc`,
      {
        method: 'POST',
        headers: { origin: TEST_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ dry_run: false }),
      },
      mockEnv as Env,
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await json(res)).toMatchObject({
      examined: 2,
      unreferenced: 1,
      deleted: 1,
    });
    expect(stored.has(aLogo)).toBe(true);
    expect(stored.has(aOrphan)).toBe(false);
    expect(stored.has(bLogo)).toBe(true);
    expect(stored.has(bOrphan)).toBe(true);
    expect(await audits(a.tenantId)).toEqual({ n: 2 });
    expect(await audits(b.tenantId)).toEqual({ n: 0 });
  });

  it('accounts upload usage atomically and initializes once from the R2 prefix', async () => {
    const a = await seedShop('Files usage');
    const preexisting = `products/${IDS.product}/${'c'.repeat(64)}.webp`;
    await env.FILES.put(`t/${a.tenantId}/${preexisting}`, IMG);
    // Simulate a shop that predates migration 0014: the counter is uninitialized.
    await env.DB.prepare(
      'UPDATE tenants SET file_bytes = 0, files_initialized = 0 WHERE id = ?1',
    )
      .bind(a.tenantId)
      .run();
    const digest = await sha(IMG);
    expect(
      (
        await upload(
          a.admin.token,
          `product_image/${IDS.product}/${digest}`,
          IMG,
        )
      ).status,
    ).toBe(201);
    const after = await env.DB.prepare(
      'SELECT file_bytes, files_initialized FROM tenants WHERE id = ?1',
    )
      .bind(a.tenantId)
      .first<{ file_bytes: number; files_initialized: number }>();
    expect(after).toMatchObject({
      file_bytes: IMG.byteLength * 2,
      files_initialized: 1,
    });
    // Re-uploading the same key is a no-op, not another reservation.
    expect(
      (
        await upload(
          a.admin.token,
          `product_image/${IDS.product}/${digest}`,
          IMG,
        )
      ).status,
    ).toBe(200);
    const same = await env.DB.prepare(
      'SELECT file_bytes FROM tenants WHERE id = ?1',
    )
      .bind(a.tenantId)
      .first<{ file_bytes: number }>();
    expect(same?.file_bytes).toBe(IMG.byteLength * 2);

    // A shop at the cap is refused before the R2 PUT and keeps its counter.
    await env.DB.prepare(
      'UPDATE tenants SET file_bytes = 999999995, files_initialized = 1 WHERE id = ?1',
    )
      .bind(a.tenantId)
      .run();
    const other = new Uint8Array([...IMG, 9]);
    const full = await upload(
      a.admin.token,
      `product_image/${IDS.product}/${await sha(other)}`,
      other,
    );
    expect(full.status).toBe(507);
    expect((await json<{ error: { code: string } }>(full)).error.code).toBe(
      'TENANT_STORAGE_FULL',
    );
    const capped = await env.DB.prepare(
      'SELECT file_bytes FROM tenants WHERE id = ?1',
    )
      .bind(a.tenantId)
      .first<{ file_bytes: number }>();
    expect(capped?.file_bytes).toBe(999999995);
  });
});
