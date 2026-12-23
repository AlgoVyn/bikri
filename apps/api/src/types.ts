import type { TenantDb } from './db/tenantDb.ts';

export type TenantStatus =
  | 'active'
  | 'read_only'
  | 'suspended'
  | 'maintenance'
  | 'deleting'
  | 'deleted';

/** A `tenants` row (platform table). */
export type TenantRow = {
  id: string;
  slug: string;
  display_name: string;
  status: TenantStatus;
  status_reason: string;
  status_changed_at: number | null;
  status_changed_by: string | null;
  db_shard: string;
  daily_write_budget: number;
  poll_after_ms: number;
  restore_epoch: string;
  restore_point_at: number;
  change_log_floor: number;
  note: string;
  owner_email: string | null;
  last_owner_export_at: number | null;
  /** R2 bytes reserved by this shop's uploads (D-226). */
  file_bytes: number;
  /** 1 once `file_bytes` has been backfilled from the R2 prefix. */
  files_initialized: number;
  support_until: number | null;
  support_reason: string;
  created_by_email: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
};

/** A `devices` row (with token_hash: never sent to a client). */
export type DeviceRow = {
  id: string;
  name: string;
  branch_id: string;
  device_code: string;
  /** Comma-separated codes this device used before a branch move (oldest first). */
  device_code_history: string;
  token_hash: string;
  is_admin: number;
  kind: 'till' | 'support';
  expires_at: number | null;
  read_only_seen_at: number | null;
  enrolled_at: number;
  enrolled_by: string;
  revoked_at: number | null;
  last_seen_at: number | null;
  /** Previous completed-pull watermark; null until the first 15-minute pull advance. */
  prev_seen_at: number | null;
  last_report_at: number | null;
  last_invoice_seq: number;
  last_quote_seq: number;
  pending_ops: number;
  oldest_pending_at: number | null;
  user_agent: string | null;
  app_version: string | null;
  created_at: number;
  updated_at: number;
};

export type DeviceVars = {
  tenant: TenantRow;
  device: DeviceRow;
  db: TenantDb;
  /** Today's usage, joined into the device token lookup (13 §6). */
  usage: { pushes: number; rows_written: number; rows_read: number };
  /** `device.last_seen_at` as of this request: the last pull/snapshot (API-M5). */
  deviceSeenAt: number;
  /** `device.prev_seen_at`: the pull before that, or 0 when unknown. */
  devicePrevSeenAt: number;
  /** Set by shopAdmin: the owner unlocked on the admin device (X-Bikri-Staff). */
  ownerId: string;
  /** Set by shopAdmin for a valid owner-export page token. */
  exportToken?: {
    kind: 'export';
    tenant_id: string;
    device_id: string;
    exp: number;
    before?: number;
    snapshot_seq?: number;
  };
};

export type AppEnv = { Bindings: Env; Variables: DeviceVars };
