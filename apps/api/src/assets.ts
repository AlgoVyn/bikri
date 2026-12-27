import { BASE_PATH, SECURITY_HEADERS } from '@bikri/core';

const ASSET_PREFIX = `${BASE_PATH}/assets/`;
const WORKBOX_PREFIX = `${BASE_PATH}/workbox-`;

/** Requests under the content-hashed asset prefixes go through the Worker first. */
export function isHashedAssetPath(pathname: string): boolean {
  return (
    pathname.startsWith(ASSET_PREFIX) ||
    (pathname.startsWith(WORKBOX_PREFIX) &&
      pathname.endsWith('.js') &&
      !pathname.slice(WORKBOX_PREFIX.length).includes('/'))
  );
}

/**
 * Missing hashed chunks must not fall through to the SPA's index.html with a
 * one-year immutable cache. A plain 404 with no-store makes the failure visible
 * and lets the next deploy or reload recover immediately.
 */
export function missingAssetResponse(method = 'GET'): Response {
  return new Response(method === 'HEAD' ? null : 'Not found', {
    status: 404,
    headers: {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * Serves a hashed asset through the Assets binding. Cloudflare's SPA fallback
 * answers an unknown asset with `200 text/html` (the shell), which would
 * otherwise be cached for a year as immutable at `/bikri/assets/*`.
 */
export async function serveHashedAsset(
  request: Request,
  assets: Pick<Fetcher, 'fetch'>,
): Promise<Response> {
  const response = await assets.fetch(request);
  const contentType = response.headers.get('content-type') ?? '';
  if (
    response.status === 200 &&
    contentType.toLowerCase().startsWith('text/html')
  ) {
    return missingAssetResponse(request.method);
  }
  return response;
}
