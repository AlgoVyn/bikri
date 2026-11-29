import { ApiError } from '../errors.ts';
import type { TenantRow } from '../types.ts';

/** The one `TENANT_READ_ONLY` response for every write route. */
export function tenantReadOnlyError(tenant: TenantRow): ApiError {
  return new ApiError('TENANT_READ_ONLY', 403, 'This shop is read-only', {
    since: tenant.status_changed_at,
  });
}

export function assertTenantWritable(tenant: TenantRow): void {
  if (tenant.status === 'read_only') throw tenantReadOnlyError(tenant);
}
