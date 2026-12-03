/**
 * A shell live query can run while the tenant database is closing (Leave Shop, device
 * revocation, tenant switch). Those teardown errors are not page failures; return the
 * caller's fallback instead of surfacing an unhandled live-query rejection.
 */
export async function safeDbQuery<T>(
  query: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await query();
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'NoActiveTenantError' ||
        error.name === 'DatabaseClosedError')
    )
      return fallback;
    throw error;
  }
}
