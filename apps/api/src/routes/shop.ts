/** Shop-admin endpoints on admin devices (04 §3.8) and owner email sign-in (05 §3.2). */
import { CLIENT_SCHEMA_VERSION, newId } from '@bikri/core';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import {
  codeHash,
  hmacHex,
  newSixDigitCode,
  normaliseCode,
  safeEqual,
  sha256Hex,
  signToken,
  verifyToken,
} from '../auth/crypto.ts';
import { sendSigninEmail } from '../auth/mailer.ts';
import { ownerCodeKey, ownerSessionKey } from '../auth/ownerKeys.ts';
import type { TenantDb } from '../db/tenantDb.ts';
import { ApiError } from '../errors.ts';
import { readJsonBody } from '../middleware/body.ts';
import {
  OWNER_SESSION_MS,
  type OwnerSession,
} from '../middleware/shopAdmin.ts';
import {
  enrolLink,
  enrolmentCodeStatement,
  TILL_CODE_TTL_MS,
} from '../platform/createTenant.ts';
import {
  claimOwnerExportStatement,
  maskEmail,
  releaseOwnerExportStatement,
} from '../platform/tenantAdmin.ts';
import { auditStatements } from '../sync/audit.ts';
import {
  changeLogStatement,
  latestDataChange,
  latestDataSeq,
} from '../sync/changeLog.ts';
import { allocateDeviceCode } from '../sync/devices.ts';
import { importOps } from '../sync/importOps.ts';
import { ImportOpsBody } from '../sync/opSchema.ts';
import { endSupportAccessStatements } from '../sync/status.ts';
import type { AppEnv, DeviceRow } from '../types.ts';
import { rateLimited } from './rateLimit.ts';
import { assertTenantWritable } from './readOnly.ts';
import { assertReadQuota, snapshotPayload } from './sync.ts';

export const shop = new Hono<AppEnv>();

const MIN = 60_000;
const HOUR = 3_600_000;
export const SIGNIN = {
  ttl: 10 * MIN,
  tries: 5,
  cooldown: MIN,
  perHour: 5,
  perDay: 20,
  deadPerHour: 3,
  pause: HOUR,
} as const;
const EXPORT_TTL = 2 * HOUR;
const EXPORT_EVERY = 24 * HOUR;
const EXPORT_MAX_RESTARTS = 3;

async function ipLimit(c: Context<AppEnv>): Promise<void> {
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
  const limiter = c.env.OWNER_SIGNIN_LIMIT;
  if (!limiter) return;
  const { success } = await limiter.limit({ key: `ip:${ip}` });
  if (!success) throw rateLimited('Too many tries. Wait a minute.', 60);
}

const audit = (
  c: Context<AppEnv>,
  action: string,
  extra: Partial<Parameters<typeof auditStatements>[1]> = {},
) =>
  auditStatements(c.var.db, {
    action,
    deviceId: c.var.device.id,
    staffId: c.var.ownerId,
    now: Date.now(),
    ...extra,
  });

// ---- owner email sign-in ----------------------------------------------------------------------

shop.post('/owner-signin/start', async (c) => {
  const { tenant, device, db, ownerId } = c.var;
  await ipLimit(c);
  const now = Date.now();
  if (!tenant.owner_email)
    throw new ApiError(
      'OWNER_EMAIL_MISSING',
      503,
      'No owner email is set for this shop',
    );
  const [recent, shopRow] = await db.batch([
    db.prepare(
      'SELECT device_id, created_at, attempts, used_at, expires_at FROM owner_email_codes WHERE tenant_id = ?1 AND created_at > ?2 ORDER BY created_at DESC',
      now - 24 * HOUR,
    ),
    db.prepare('SELECT name FROM shop WHERE tenant_id = ?1'),
  ]);
  const rows = (recent?.results ?? []) as {
    device_id: string;
    created_at: number;
    attempts: number;
    used_at: number | null;
    expires_at: number;
  }[];
  const mine = rows.find((r) => r.device_id === device.id);
  if (mine && now - mine.created_at < SIGNIN.cooldown) {
    throw rateLimited(
      'Wait a minute before asking for another code',
      (SIGNIN.cooldown - (now - mine.created_at)) / 1000,
    );
  }
  const hour = rows.filter((r) => now - r.created_at < HOUR);
  const dead = hour.filter(
    (r) => r.attempts >= SIGNIN.tries && r.used_at === null,
  );
  if (dead.length >= SIGNIN.deadPerHour) {
    // `rows` is newest-first; the pause starts at the newest dead code, not the oldest
    // one in the window (which can already be almost an hour old).
    const third = dead[0]?.created_at ?? now;
    throw rateLimited(
      'Sign-in is paused for an hour',
      (third + SIGNIN.pause - now) / 1000,
    );
  }
  if (hour.length >= SIGNIN.perHour) {
    const oldest = hour.at(-1)?.created_at ?? now;
    throw rateLimited('Too many codes this hour', (oldest + HOUR - now) / 1000);
  }
  if (rows.length >= SIGNIN.perDay) {
    const oldest = rows.at(-1)?.created_at ?? now;
    throw rateLimited(
      'Too many codes today',
      (oldest + 24 * HOUR - now) / 1000,
    );
  }
  const id = newId(now);
  const code = newSixDigitCode();
  const hash = await hmacHex(ownerCodeKey(c.env), `${tenant.id}${id}${code}`);
  const expires = now + SIGNIN.ttl;
  // The conditional insert is the atomic guard, and the update that expires earlier
  // unused codes runs in the same batch only when the insert wrote a row (changes = 1).
  // A new code ends the previous unused one (expired, not dead: it does not count toward
  // the pause). Exclude the row just inserted.
  const [inserted] = await db.batch([
    db.prepare(
      `INSERT INTO owner_email_codes (tenant_id, id, device_id, staff_id, code_hash, created_at, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
       WHERE NOT EXISTS (SELECT 1 FROM owner_email_codes WHERE tenant_id = ?1 AND device_id = ?3 AND created_at > ?8)
         AND (SELECT COUNT(*) FROM owner_email_codes WHERE tenant_id = ?1 AND created_at > ?9) < ?10
         AND (SELECT COUNT(*) FROM owner_email_codes WHERE tenant_id = ?1 AND created_at > ?11) < ?12
         AND (SELECT COUNT(*) FROM owner_email_codes WHERE tenant_id = ?1 AND attempts >= ?13 AND used_at IS NULL AND created_at > ?9) < ?14`,
      id,
      device.id,
      ownerId,
      hash,
      now,
      expires,
      now - SIGNIN.cooldown,
      now - HOUR,
      SIGNIN.perHour,
      now - 24 * HOUR,
      SIGNIN.perDay,
      SIGNIN.tries,
      SIGNIN.deadPerHour,
    ),
    db.prepare(
      'UPDATE owner_email_codes SET expires_at = ?2 WHERE tenant_id = ?1 AND used_at IS NULL AND expires_at > ?2 AND id <> ?3 AND changes() = 1',
      now,
      id,
    ),
  ]);
  if ((inserted?.meta.changes ?? 0) !== 1)
    throw rateLimited(
      'Too many codes. Try again shortly.',
      SIGNIN.cooldown / 1000,
    );
  const shopName = String(
    (shopRow?.results?.[0] as { name?: string } | undefined)?.name ??
      tenant.display_name,
  );
  await sendSigninEmail(c.env, tenant.owner_email, {
    code,
    shopName,
    deviceName: device.name,
  });
  return c.json({
    code_id: id,
    expires_at: expires,
    email_hint: maskEmail(tenant.owner_email),
  });
});

shop.post('/owner-signin/verify', async (c) => {
  const { tenant, device, db, ownerId } = c.var;
  await ipLimit(c);
  const body = z
    .object({ code_id: z.string().max(40), code: z.string().regex(/^\d{6}$/) })
    .parse(await readJsonBody(c, 64 * 1024));
  const now = Date.now();
  const bad = (left: number) =>
    new ApiError('BAD_SIGNIN_CODE', 400, 'That code is not right', {
      tries_left: Math.max(0, left),
    });
  const row = await db.first<{
    code_hash: string;
    attempts: number;
    expires_at: number;
    used_at: number | null;
    staff_id: string;
  }>(
    'SELECT code_hash, attempts, expires_at, used_at, staff_id FROM owner_email_codes WHERE tenant_id = ?1 AND id = ?2 AND device_id = ?3',
    body.code_id,
    device.id,
  );
  if (
    !row ||
    row.used_at !== null ||
    row.expires_at <= now ||
    row.attempts >= SIGNIN.tries ||
    row.staff_id !== ownerId
  ) {
    throw bad(0);
  }
  // Claim one try before comparing the HMAC. Concurrent guesses now consume the same
  // five-try budget instead of all reading attempts = 0.
  const claimed = await db.run(
    'UPDATE owner_email_codes SET attempts = attempts + 1 WHERE tenant_id = ?1 AND id = ?2 AND device_id = ?3 AND used_at IS NULL AND expires_at > ?4 AND attempts < ?5',
    body.code_id,
    device.id,
    now,
    SIGNIN.tries,
  );
  if ((claimed.meta.changes ?? 0) !== 1) throw bad(0);
  const hash = await hmacHex(
    ownerCodeKey(c.env),
    `${tenant.id}${body.code_id}${body.code}`,
  );
  if (!safeEqual(hash, row.code_hash)) {
    console.log(JSON.stringify({ event: 'owner_signin_wrong_code' }));
    throw bad(SIGNIN.tries - (row.attempts + 1));
  }
  const res = await db.batch([
    db.prepare(
      'UPDATE owner_email_codes SET used_at = ?3 WHERE tenant_id = ?1 AND id = ?2 AND device_id = ?4 AND used_at IS NULL',
      body.code_id,
      now,
      device.id,
    ),
    // Guarded by the UPDATE's changes(); a repeated or lost claim writes no audit row.
    ...audit(c, 'owner_signin', {
      entity: 'staff',
      entityId: ownerId,
      onlyIfChanged: true,
    }),
  ]);
  if ((res[0]?.meta.changes ?? 0) !== 1) throw bad(0);
  const exp = now + OWNER_SESSION_MS;
  const session = await signToken(ownerSessionKey(c.env), {
    kind: 'owner',
    tenant_id: tenant.id,
    device_id: device.id,
    staff_id: ownerId,
    exp,
  } satisfies OwnerSession);
  return c.json({ session, expires_at: exp });
});

// ---- support access ---------------------------------------------------------------------------

shop.post('/support-access/end', async (c) => {
  const { tenant, db } = c.var;
  const now = Date.now();
  if (tenant.support_until === null || tenant.support_until <= now)
    return c.json({ ended: false });
  await db.batch([
    ...endSupportAccessStatements(c.env, db, tenant.id, now),
    ...audit(c, 'support_access_end', { after: { ended_by: 'owner' } }),
  ]);
  return c.json({ ended: true });
});

// ---- enrolment codes --------------------------------------------------------------------------

async function branchExists(db: TenantDb, id: string): Promise<boolean> {
  return (
    (await db.first(
      'SELECT id FROM branches WHERE tenant_id = ?1 AND id = ?2 AND deleted_at IS NULL',
      id,
    )) !== null
  );
}

/** Enrol the old branch's code when a device moves, so the branch never reuses it (CORE-M1). */
async function reserveOldDeviceCode(
  db: TenantDb,
  branchId: string,
  deviceCode: string,
): Promise<void> {
  if (deviceCode === '') return;
  await db.run(
    'INSERT OR IGNORE INTO branch_device_codes (tenant_id, branch_id, device_code) VALUES (?1, ?2, ?3)',
    branchId,
    deviceCode,
  );
}

shop.post('/enrolment-codes', async (c) => {
  const { tenant, db, device } = c.var;
  const body = z
    .object({
      device_name: z.string().trim().min(1).max(40),
      branch_id: z.string().max(40),
      is_admin: z.boolean().default(false),
    })
    .parse(await readJsonBody(c, 64 * 1024));
  if (!(await branchExists(db, body.branch_id)))
    throw new ApiError('NOT_FOUND', 404, 'No such branch');
  const now = Date.now();
  const code = await enrolmentCodeStatement(c.env, tenant.id, {
    device_name: body.device_name,
    branch_id: body.branch_id,
    grants_admin: body.is_admin,
    created_by: `device:${device.id}`,
    now,
    ttl_ms: TILL_CODE_TTL_MS,
  });
  await db.batch([
    code.statement,
    ...audit(c, 'device_enrol_code', {
      after: { device_name: body.device_name, is_admin: body.is_admin },
    }),
  ]);
  return c.json(
    {
      code: code.code,
      expires_at: code.expires_at,
      link: enrolLink(
        new URL(c.req.url).origin,
        String(c.env.BASE_PATH),
        code.code,
      ),
    },
    201,
  );
});

shop.get('/enrolment-codes', async (c) => {
  const rows = await c.var.db.select<{
    code_hash: string;
    device_name: string;
    grants_admin: number;
    expires_at: number;
    created_at: number;
  }>(
    "SELECT code_hash, device_name, grants_admin, expires_at, created_at FROM enrolment_codes WHERE tenant_id = ?1 AND used_at IS NULL AND expires_at > ?2 AND kind = 'till' ORDER BY created_at",
    Date.now(),
  );
  return c.json({
    codes: rows.map((r) => ({
      id: r.code_hash.slice(0, 16),
      device_name: r.device_name,
      is_admin: r.grants_admin === 1,
      expires_at: r.expires_at,
      created_at: r.created_at,
    })),
  });
});

/** Cancel by the plain code (kept in memory by the page) or by the list id (D-105). */
shop.delete('/enrolment-codes/:code', async (c) => {
  const { db } = c.var;
  const raw = c.req.param('code');
  const plain = normaliseCode(raw);
  let match: { sql: string; value: string } | null = null;
  let code: { device_name: string; grants_admin: number } | null = null;
  if (plain) {
    const newHash = await codeHash(ownerCodeKey(c.env), plain);
    // Codes issued before the keyed hash can still be cancelled by their plain code.
    const legacyHash = await sha256Hex(`enrol:${plain}`);
    const found = await db.first<{
      code_hash: string;
      device_name: string;
      grants_admin: number;
    }>(
      "SELECT code_hash, device_name, grants_admin FROM enrolment_codes WHERE tenant_id = ?1 AND (code_hash = ?2 OR code_hash = ?3) AND used_at IS NULL AND kind = 'till'",
      newHash,
      legacyHash,
    );
    if (found) {
      match = { sql: 'code_hash = ?2', value: found.code_hash };
      code = {
        device_name: found.device_name,
        grants_admin: found.grants_admin,
      };
    }
  } else if (/^[0-9a-f]{16}$/.test(raw)) {
    match = { sql: 'substr(code_hash, 1, 16) = ?2', value: raw };
    code = await db.first<{ device_name: string; grants_admin: number }>(
      `SELECT device_name, grants_admin FROM enrolment_codes WHERE tenant_id = ?1 AND ${match.sql} AND used_at IS NULL AND kind = 'till'`,
      match.value,
    );
  }
  if (!match || !code) throw new ApiError('NOT_FOUND', 404, 'No such code');
  const [deleted] = await db.batch([
    db.prepare(
      `DELETE FROM enrolment_codes WHERE tenant_id = ?1 AND ${match.sql} AND used_at IS NULL AND kind = 'till'`,
      match.value,
    ),
    // Guarded by the DELETE: a lost race that returns 404 writes no `cancelled` audit row.
    ...audit(c, 'device_enrol_code', {
      after: {
        device_name: code.device_name,
        is_admin: code.grants_admin === 1,
        cancelled: true,
      },
      onlyIfChanged: true,
    }),
  ]);
  if ((deleted?.meta.changes ?? 0) === 0)
    throw new ApiError('NOT_FOUND', 404, 'No such code');
  return c.body(null, 204);
});

// ---- devices ----------------------------------------------------------------------------------

const shopDevice = (d: DeviceRow) => ({
  id: d.id,
  name: d.name,
  branch_id: d.branch_id,
  device_code: d.device_code,
  is_admin: d.is_admin === 1,
  kind: d.kind,
  enrolled_at: d.enrolled_at,
  last_seen_at: d.last_seen_at,
  app_version: d.app_version,
  pending_ops: d.pending_ops,
  oldest_pending_at: d.oldest_pending_at,
  revoked_at: d.revoked_at,
  expires_at: d.expires_at,
});

shop.get('/devices', async (c) => {
  const rows = await c.var.db.select<DeviceRow>(
    'SELECT * FROM devices WHERE tenant_id = ?1 ORDER BY revoked_at IS NOT NULL, enrolled_at',
  );
  return c.json({ devices: rows.map(shopDevice) });
});

async function deviceOf(db: TenantDb, id: string): Promise<DeviceRow> {
  const d = await db.first<DeviceRow>(
    'SELECT * FROM devices WHERE tenant_id = ?1 AND id = ?2',
    id,
  );
  if (!d) throw new ApiError('NOT_FOUND', 404, 'No such device in this shop');
  return d;
}

/**
 * The device, the number of other admin tills and (when a branch change is requested)
 * whether that branch exists, in one D1 batch (L12). The route parameter supplies the id,
 * so none of the three reads depends on another.
 */
async function deviceAdminState(
  db: TenantDb,
  id: string,
  branchId?: string,
): Promise<{ device: DeviceRow; otherAdmins: number; branchExists: boolean }> {
  const statements = [
    db.prepare('SELECT * FROM devices WHERE tenant_id = ?1 AND id = ?2', id),
    db.prepare(
      "SELECT COUNT(*) AS n FROM devices WHERE tenant_id = ?1 AND id <> ?2 AND is_admin = 1 AND kind = 'till' AND revoked_at IS NULL",
      id,
    ),
  ];
  if (branchId !== undefined)
    statements.push(
      db.prepare(
        'SELECT id FROM branches WHERE tenant_id = ?1 AND id = ?2 AND deleted_at IS NULL',
        branchId,
      ),
    );
  const [deviceRow, adminRow, branchRow] = await db.batch(statements);
  const device = (deviceRow?.results?.[0] as DeviceRow | undefined) ?? null;
  if (!device)
    throw new ApiError('NOT_FOUND', 404, 'No such device in this shop');
  return {
    device,
    otherAdmins: Number(
      (adminRow?.results?.[0] as { n?: number } | undefined)?.n ?? 0,
    ),
    branchExists: branchId === undefined || Boolean(branchRow?.results?.[0]),
  };
}

shop.patch('/devices/:id', async (c) => {
  const { db } = c.var;
  const body = z
    .object({
      name: z.string().trim().min(1).max(40).optional(),
      branch_id: z.string().max(40).optional(),
      is_admin: z.boolean().optional(),
    })
    .strict()
    .parse(await readJsonBody(c, 64 * 1024));
  const state = await deviceAdminState(db, c.req.param('id'), body.branch_id);
  const d = state.device;
  if (d.revoked_at !== null)
    throw new ApiError('CONFLICT', 409, 'This device is revoked');
  if (body.is_admin === true && d.kind !== 'till')
    throw new ApiError('FORBIDDEN', 403, 'Support devices are never admin');
  if (body.is_admin === false && d.is_admin === 1 && state.otherAdmins === 0) {
    throw new ApiError(
      'LAST_ADMIN_DEVICE',
      409,
      'Keep at least one admin device',
    );
  }
  const next = { ...d };
  if (body.name !== undefined) next.name = body.name;
  if (body.is_admin !== undefined) next.is_admin = body.is_admin ? 1 : 0;
  if (body.branch_id !== undefined && body.branch_id !== d.branch_id) {
    if (d.pending_ops > 0)
      throw new ApiError(
        'PENDING_OPS',
        409,
        'Sync the waiting changes before moving the device',
      );
    if (!state.branchExists)
      throw new ApiError('NOT_FOUND', 404, 'No such branch');
    next.branch_id = body.branch_id;
    const codes = [
      ...(d.device_code_history ? d.device_code_history.split(',') : []),
      d.device_code,
    ].slice(-20);
    next.device_code_history = codes.join(',');
    // Keep the old branch's code reserved before moving away: another device there must
    // never reuse a number that an old bill already carries (CORE-M1). Pre-0028 history
    // is not backfilled; this covers every move from now on.
    await reserveOldDeviceCode(db, d.branch_id, d.device_code);
    next.device_code = await allocateDeviceCode(db, body.branch_id);
  }
  const now = Date.now();
  const adminGuard =
    body.is_admin === false && d.is_admin === 1
      ? " AND (SELECT COUNT(*) FROM devices WHERE tenant_id = ?1 AND id <> ?2 AND is_admin = 1 AND kind = 'till' AND revoked_at IS NULL) > 0"
      : '';
  const update = db.prepare(
    `UPDATE devices SET name = ?3, branch_id = ?4, device_code = ?5, device_code_history = ?6, is_admin = ?7, updated_at = ?8 WHERE tenant_id = ?1 AND id = ?2 AND revoked_at IS NULL AND updated_at = ?9${adminGuard}`,
    d.id,
    next.name,
    next.branch_id,
    next.device_code,
    next.device_code_history,
    next.is_admin,
    now,
    d.updated_at,
  );
  const res = await db.batch([
    update,
    changeLogStatement(db, 'devices', d.id, 'upsert', null, now, true),
    ...audit(c, 'device_change', {
      entity: 'devices',
      entityId: d.id,
      before: {
        name: d.name,
        branch_id: d.branch_id,
        device_code: d.device_code,
        is_admin: d.is_admin === 1,
      },
      after: {
        name: next.name,
        branch_id: next.branch_id,
        device_code: next.device_code,
        is_admin: next.is_admin === 1,
      },
      onlyIfChanged: true,
    }),
  ]);
  if ((res[0]?.meta.changes ?? 0) !== 1)
    throw new ApiError(
      'CONFLICT',
      409,
      'This device changed elsewhere; refresh and try again',
    );
  return c.json({ device: shopDevice({ ...next, updated_at: now }) });
});

shop.post('/devices/:id/revoke', async (c) => {
  const { db } = c.var;
  const state = await deviceAdminState(db, c.req.param('id'));
  const d = state.device;
  if (d.revoked_at !== null) return c.json({ revoked_at: d.revoked_at });
  if (d.is_admin === 1 && state.otherAdmins === 0) {
    throw new ApiError(
      'LAST_ADMIN_DEVICE',
      409,
      'The last admin device can only be revoked by Algovyn',
    );
  }
  const now = Date.now();
  const update = db.prepare(
    "UPDATE devices SET revoked_at = ?2, updated_at = ?2 WHERE tenant_id = ?1 AND id = ?3 AND revoked_at IS NULL AND (is_admin = 0 OR (SELECT COUNT(*) FROM devices WHERE tenant_id = ?1 AND id <> ?3 AND is_admin = 1 AND kind = 'till' AND revoked_at IS NULL) > 0)",
    now,
    d.id,
  );
  const res = await db.batch([
    update,
    changeLogStatement(db, 'devices', d.id, 'upsert', null, now, true),
    ...audit(c, 'device_revoke', {
      entity: 'devices',
      entityId: d.id,
      after: { name: d.name },
      onlyIfChanged: true,
    }),
  ]);
  if ((res[0]?.meta.changes ?? 0) !== 1) {
    const current = await deviceOf(db, d.id);
    if (current.revoked_at !== null)
      return c.json({ revoked_at: current.revoked_at });
    throw new ApiError(
      'LAST_ADMIN_DEVICE',
      409,
      'Keep at least one admin device',
    );
  }
  return c.json({ revoked_at: now });
});

shop.post('/import-ops', async (c) => {
  const { tenant, db } = c.var;
  // importOps applies only transactions eligible under the same read-only grace rule as
  // push (13 §7.2); a revoked device may have made ops before it could learn the status.
  const body = ImportOpsBody.parse(await readJsonBody(c, 1_000_000));
  const now = Date.now();
  const out = await importOps(
    c.env,
    db,
    tenant,
    body.device_id,
    body.ops,
    now,
    { rejectEmptyReadOnly: true },
  );
  await db.batch(
    audit(c, 'ops_import', {
      entity: 'devices',
      entityId: body.device_id,
      after: { ops: body.ops.length, applied: out.results.length },
    }),
  );
  return c.json(out);
});

shop.post('/conflicts/:id/acknowledge', async (c) => {
  const { tenant, db } = c.var;
  assertTenantWritable(tenant);
  const id = c.req.param('id');
  const now = Date.now();
  const res = await db.batch([
    db.prepare(
      "UPDATE sync_conflicts SET resolution = 'acknowledged' WHERE tenant_id = ?1 AND id = ?2 AND resolution = 'needs_owner'",
      id,
    ),
    // The audit row is guarded by the UPDATE's changes(); the conflict change_log is
    // guarded by the audit insert. A repeated acknowledgement writes nothing. `audit(c)`
    // records the acting device and unlocked owner, not `server`/the oldest owner (API-L1).
    ...audit(c, 'sync_conflict_ack', {
      entity: 'sync_conflicts',
      entityId: id,
      after: { resolution: 'acknowledged' },
      onlyIfChanged: true,
      now,
    }),
    changeLogStatement(db, 'sync_conflicts', id, 'upsert', null, now, true),
  ]);
  if ((res[0]?.meta.changes ?? 0) === 0) {
    const exists = await db.first(
      'SELECT id FROM sync_conflicts WHERE tenant_id = ?1 AND id = ?2',
      id,
    );
    if (!exists) throw new ApiError('NOT_FOUND', 404, 'No such conflict');
  }
  return c.json({ ok: true });
});

// ---- owner server export (13 §7.3) ------------------------------------------------------------

type ExportToken = {
  kind: 'export';
  tenant_id: string;
  device_id: string;
  /** Fixed original two-hour deadline; restarts inherit it rather than extending it. */
  exp: number;
  /** The export cut-off captured when the export started (09 §3.4). */
  before?: number;
  /** Data change_log seq at the start, used to detect concurrent edits. */
  snapshot_seq: number;
  /** Number of EXPORT_CHANGED restarts issued along this token's chain. */
  restarts?: number;
  /** Original export session; restart state is persisted against this id. */
  session_id?: string;
  /** This token's unique id; each token can be consumed by a restart once. */
  token_id?: string;
};

type OwnerExportResponse = {
  export_id: string;
  exported_at: number;
  snapshot_seq: number;
  tables: { tbl: string; rows: number }[];
  [key: string]: unknown;
};

async function startOwnerExport(c: Context<AppEnv>) {
  const { tenant, device, db } = c.var;
  const now = Date.now();
  assertReadQuota(tenant, c.var.usage);
  if (
    tenant.last_owner_export_at !== null &&
    now - tenant.last_owner_export_at < EXPORT_EVERY
  ) {
    throw rateLimited(
      'One server export per day',
      (tenant.last_owner_export_at + EXPORT_EVERY - now) / 1000,
    );
  }
  // Claim the slot atomically before building the export; two concurrent starts must
  // not both receive an export token.
  const [claimed] = await db.batch([
    claimOwnerExportStatement(c.env, tenant.id, now, EXPORT_EVERY),
  ]);
  if ((claimed?.meta.changes ?? 0) !== 1)
    throw rateLimited('One server export per day', EXPORT_EVERY / 1000);
  try {
    const start = await snapshotPayload(
      () => undefined,
      db,
      tenant,
      500,
      CLIENT_SCHEMA_VERSION,
      true,
      true,
    );
    const latest = await latestDataChange(db, tenant.change_log_floor);
    // A write can land between capturing `now` and reading the latest data sequence.
    // The cutoff must cover every row included in `snapshot_seq`, otherwise pages stay
    // 200 while `created_at <= before` silently drops that write.
    const before = Math.max(now, latest.at);
    const sessionId = newId(now);
    const token = await signToken(ownerSessionKey(c.env), {
      kind: 'export',
      tenant_id: tenant.id,
      device_id: device.id,
      exp: now + EXPORT_TTL,
      before,
      snapshot_seq: latest.seq,
      restarts: 0,
      session_id: sessionId,
      token_id: sessionId,
    } satisfies ExportToken);
    await db.batch(audit(c, 'owner_export', { now }));
    return c.json({
      export_id: token,
      exported_at: before,
      ...start,
      snapshot_seq: latest.seq,
    });
  } catch (error) {
    // A failed start keeps the slot otherwise and the owner cannot retry for 24 h.
    await db
      .batch([releaseOwnerExportStatement(c.env, tenant.id, now)])
      .catch(() => undefined);
    throw error;
  }
}

shop.post('/export', (c) => startOwnerExport(c));

shop.get('/export', async (c) => {
  const { tenant, device, db } = c.var;
  const now = Date.now();
  assertReadQuota(tenant, c.var.usage);
  const exportId = c.req.query('export_id');
  if (!exportId) {
    throw new ApiError(
      'VALIDATION_FAILED',
      400,
      'Start an export with POST /shop/export',
    );
  }
  const t = c.var.exportToken;
  if (
    t?.kind !== 'export' ||
    t.tenant_id !== tenant.id ||
    t.device_id !== device.id ||
    t.exp <= now
  ) {
    throw new ApiError(
      'VALIDATION_FAILED',
      400,
      'This export has expired; start a new one',
    );
  }
  if (!c.req.query('tbl'))
    throw new ApiError('VALIDATION_FAILED', 400, 'tbl is required');
  const latest = await latestDataSeq(db, tenant.change_log_floor);
  if (latest > (t.snapshot_seq ?? 0))
    throw new ApiError(
      'EXPORT_CHANGED',
      409,
      'The shop changed during export; restart the export',
    );
  // Concurrent writes are forbidden by the snapshot_seq guard, so do not slice rows
  // by their client-authored created_at (a fast till clock would silently drop them).
  const page = await snapshotPayload(
    (k) => (k === 'before' ? undefined : c.req.query(k)),
    db,
    tenant,
    500,
    CLIENT_SCHEMA_VERSION,
    true,
    true,
  );
  // Re-check after the page read: a write that raced the SELECT must not be exported
  // under the old snapshot_seq; the client restarts from a fresh snapshot.
  const latestAfter = await latestDataSeq(db, tenant.change_log_floor);
  if (latestAfter > (t.snapshot_seq ?? 0))
    throw new ApiError(
      'EXPORT_CHANGED',
      409,
      'The shop changed during export; restart the export',
    );
  return c.json(page);
});

// Restart an in-progress owner export with a fresh cutoff after concurrent edits,
// without consuming the once-per-day export slot again (R17). Restart state is
// persisted per original export session: each source token restarts at most once,
// repeated submissions return the exact stored response even after later edits, and
// the three-restart cap covers the whole session.
shop.post('/export/restart', async (c) => {
  const { tenant, device, db } = c.var;
  assertReadQuota(tenant, c.var.usage);
  const body = z
    .object({ export_id: z.string().min(1).max(4096) })
    .parse(await readJsonBody(c, 8_000));
  const previous = await verifyToken<ExportToken>(
    ownerSessionKey(c.env),
    body.export_id,
  );
  const now = Date.now();
  if (
    previous?.kind !== 'export' ||
    previous.tenant_id !== tenant.id ||
    previous.device_id !== device.id ||
    typeof previous.exp !== 'number' ||
    !Number.isFinite(previous.exp) ||
    previous.exp <= now
  )
    throw new ApiError('VALIDATION_FAILED', 400, 'This export has expired');
  const sessionId = previous.session_id;
  const tokenId = previous.token_id;
  if (
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    sessionId.length > 64 ||
    typeof tokenId !== 'string' ||
    tokenId.length === 0 ||
    tokenId.length > 64
  )
    throw new ApiError('VALIDATION_FAILED', 400, 'This export has expired');
  const previousSeq = Number(previous.snapshot_seq ?? 0);
  for (let race = 0; race < 3; race += 1) {
    const stored = await db.first<{ response_json: string }>(
      'SELECT response_json FROM owner_export_restarts WHERE tenant_id = ?1 AND id = ?2 AND session_id = ?3 LIMIT 1',
      tokenId,
      sessionId,
    );
    if (stored) {
      try {
        return c.json(JSON.parse(stored.response_json) as OwnerExportResponse);
      } catch {
        throw new ApiError('INTERNAL', 500, 'Stored export restart is invalid');
      }
    }
    const latest = await latestDataChange(db, tenant.change_log_floor);
    // A restart is only for a snapshot that actually became stale. Replaying a token
    // that already restarted returned above before this check, so later edits stay
    // idempotent while unchanged exports are refused.
    if (!(latest.seq > previousSeq))
      throw new ApiError(
        'VALIDATION_FAILED',
        400,
        'The shop has not changed since this export started',
      );
    const count = await db.first<{ n: number | null }>(
      'SELECT COALESCE(MAX(attempt), 0) AS n FROM owner_export_restarts WHERE tenant_id = ?1 AND session_id = ?2',
      sessionId,
    );
    const used = Number(count?.n ?? 0);
    if (!Number.isSafeInteger(used) || used < 0)
      throw new ApiError('VALIDATION_FAILED', 400, 'This export has expired');
    if (used >= EXPORT_MAX_RESTARTS)
      throw rateLimited(
        'This export has reached its restart limit',
        Math.max(1, Math.ceil((previous.exp - now) / 1000)),
      );
    const attempt = used + 1;
    const before = Math.max(1, now, Number(previous.before ?? 0), latest.at);
    const start = await snapshotPayload(
      (k) => (k === 'before' ? String(before) : undefined),
      db,
      tenant,
      500,
      CLIENT_SCHEMA_VERSION,
      true,
      true,
    );
    const token = await signToken(ownerSessionKey(c.env), {
      kind: 'export',
      tenant_id: tenant.id,
      device_id: device.id,
      exp: previous.exp,
      before,
      snapshot_seq: latest.seq,
      restarts: attempt,
      session_id: sessionId,
      token_id: newId(now),
    } satisfies ExportToken);
    const response = {
      export_id: token,
      exported_at: before,
      ...start,
      snapshot_seq: latest.seq,
    } as OwnerExportResponse;
    const auditAfter = {
      exported_at: before,
      snapshot_seq: latest.seq,
      restarts: attempt,
    };
    const [inserted] = await db.batch([
      db.prepare(
        'INSERT OR IGNORE INTO owner_export_restarts (tenant_id, id, session_id, attempt, response_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
        tokenId,
        sessionId,
        attempt,
        JSON.stringify(response),
        now,
      ),
      // Guarded by the INSERT's changes(): only the request that actually committed
      // the restart transition writes the audit row; a race or replay writes nothing.
      ...audit(c, 'owner_export_restart', {
        after: auditAfter,
        onlyIfChanged: true,
        now,
      }),
    ]);
    if ((inserted?.meta.changes ?? 0) === 1) return c.json(response);
    // A concurrent retry consumed either this token or this attempt slot. Loop to
    // return the committed response or recompute the next attempt.
  }
  throw new ApiError(
    'CONFLICT',
    409,
    'The export changed while restarting; try again',
  );
});
