import { can, type Role } from '@bikri/core';
import type { Context } from 'hono';
import { hex } from '../auth/crypto.ts';
import { ApiError } from '../errors.ts';
import { readBodyBytes } from '../middleware/body.ts';
import {
  initializeFileUsage,
  releaseFileBytes,
  reserveFileBytes,
} from '../platform/fileUsage.ts';
import type { AppEnv } from '../types.ts';
import { assertTenantWritable } from './readOnly.ts';
import { assertCanWrite } from './sync.ts';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const TYPES = new Set(['image/webp', 'image/png', 'image/jpeg']);
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
const SHA = /^[0-9a-f]{64}$/u;
/** The only relative keys a till may read (04 §3.6). */
const READABLE = [
  /^products\/[0-9A-HJKMNP-TV-Z]{26}\/[0-9a-f]{64}\.(?:webp|jpg|png)$/u,
  /^shop\/logo-[0-9a-f]{64}\.png$/u,
];

/** R2 key of a tenant's file: always built here from the token's tenant (13 §5). */
export function tenantKey(tenantId: string, relative: string): string {
  return `t/${tenantId}/${relative}`;
}

const notFound = () => new ApiError('NOT_FOUND', 404, 'Not found');

/** The bytes decide whether an upload is really the image type it claims (review L7). */
function sniffImage(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return 'image/png';
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return 'image/webp';
  return null;
}

/** `PUT /api/files/:kind/:id/:sha256` (04 §3.5). */
export async function putFile(c: Context<AppEnv>): Promise<Response> {
  const { tenant, device } = c.var;
  assertCanWrite(device);
  assertTenantWritable(tenant);
  const { kind, id, sha256 } = c.req.param() as {
    kind: string;
    id: string;
    sha256: string;
  };
  const type = (c.req.header('content-type') ?? '').split(';')[0]?.trim() ?? '';
  if (!TYPES.has(type))
    throw new ApiError(
      'UNSUPPORTED_MEDIA_TYPE',
      415,
      'Upload webp, png or jpeg',
    );
  let relative: string;
  if (kind === 'product_image' && ULID.test(id)) {
    const ext =
      type === 'image/jpeg' ? 'jpg' : type === 'image/png' ? 'png' : 'webp';
    relative = `products/${id}/${sha256}.${ext}`;
  } else if (kind === 'logo' && id === 'shop') {
    if (type !== 'image/png')
      throw new ApiError('UNSUPPORTED_MEDIA_TYPE', 415, 'Logo must be a PNG');
    relative = `shop/logo-${sha256}.png`;
  } else
    throw new ApiError('VALIDATION_FAILED', 400, 'Unknown file kind or id');
  if (!SHA.test(sha256))
    throw new ApiError(
      'VALIDATION_FAILED',
      400,
      'sha256 must be 64 hex characters',
    );
  // A file belongs to the product/shop, so the upload needs the same permission as the
  // row that points at it: catalogue edits for photos, shop settings for the logo.
  const staffId = c.req.header('x-bikri-staff') ?? '';
  const staffStatement = c.var.db.prepare(
    'SELECT role, permissions_json FROM staff WHERE tenant_id = ?1 AND id = ?2 AND active = 1 AND deleted_at IS NULL',
    staffId,
  );
  const productStatement =
    kind === 'product_image'
      ? c.var.db.prepare(
          'SELECT id FROM products WHERE tenant_id = ?1 AND id = ?2 AND deleted_at IS NULL',
          id,
        )
      : null;
  const [staffRow, productRow] = await c.var.db.batch(
    productStatement ? [staffStatement, productStatement] : [staffStatement],
  );
  const staff = (staffRow?.results?.[0] ?? null) as {
    role: Role;
    permissions_json: string;
  } | null;
  const permission =
    kind === 'product_image' ? 'catalog.edit' : 'settings.shop';
  if (!staff || !can(staff.role, staff.permissions_json, permission))
    throw new ApiError('FORBIDDEN', 403, 'You cannot upload this file');
  // Check the target row before reading up to 2 MB: an unknown/deleted product is a
  // 404 even when the upload is oversized or malformed.
  if (kind === 'product_image' && !productRow?.results?.[0]) throw notFound();
  const body = await readBodyBytes(c, MAX_IMAGE_BYTES);
  if (sniffImage(body) !== type)
    throw new ApiError(
      'UNSUPPORTED_MEDIA_TYPE',
      415,
      'Image bytes do not match the content type',
    );
  if (hex(await crypto.subtle.digest('SHA-256', body)) !== sha256)
    throw new ApiError(
      'VALIDATION_FAILED',
      400,
      'sha256 does not match the body',
    );
  const key = tenantKey(tenant.id, relative);
  if (await c.env.FILES.head(key))
    return c.json({ key: relative, size: body.byteLength }, 200);
  if (tenant.files_initialized !== 1)
    await initializeFileUsage(c.env, tenant.id);
  if (!(await reserveFileBytes(c.env, tenant.id, body.byteLength)))
    throw new ApiError(
      'TENANT_STORAGE_FULL',
      507,
      'This shop has reached its file storage limit',
    );
  try {
    const stored = await c.env.FILES.put(key, body, {
      httpMetadata: { contentType: type },
      // Two concurrent uploads of the same content-addressed key must reserve bytes
      // once: only the writer that creates the object keeps its reservation.
      onlyIf: { etagDoesNotMatch: '*' },
    });
    if (stored === null) {
      await releaseFileBytes(c.env, tenant.id, body.byteLength);
      return c.json({ key: relative, size: body.byteLength }, 200);
    }
  } catch (error) {
    await releaseFileBytes(c.env, tenant.id, body.byteLength);
    throw error;
  }
  return c.json({ key: relative, size: body.byteLength }, 201);
}

/** `GET /api/files/*key` (04 §3.6): only the caller's tenant prefix, only known key shapes. */
export async function getFile(c: Context<AppEnv>): Promise<Response> {
  const { tenant } = c.var;
  const prefix = `${c.env.BASE_PATH}/api/files/`;
  const path = c.req.path;
  let relative: string;
  try {
    relative = decodeURIComponent(
      path.startsWith(prefix) ? path.slice(prefix.length) : '',
    );
  } catch {
    throw notFound();
  }
  if (!READABLE.some((r) => r.test(relative))) throw notFound();
  // Let R2 evaluate If-None-Match/If-Modified-Since in the object store. A matching
  // condition returns an R2Object without a body, so the image bytes are not read.
  const object = await c.env.FILES.get(tenantKey(tenant.id, relative), {
    onlyIf: c.req.raw.headers,
  });
  if (!object) throw notFound();
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('cache-control', 'private, max-age=31536000, immutable');
  if (!('body' in object)) return new Response(null, { status: 304, headers });
  return new Response(object.body, { headers });
}
