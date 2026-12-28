/**
 * Shared Cloudflare R2 helpers for the backup tools (docs/09).
 *
 * The API token only needs R2 read on the buckets the tools touch. Object keys are sent with
 * literal slashes (the R2 API rejects `%2F`), and errors never echo a key because keys contain
 * tenant ids.
 */
const API = 'https://api.cloudflare.com/client/v4';
export const BACKUP_FETCH_TIMEOUT_MS = 30_000;
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_MS = 250;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function retryableStatus(status) {
  return status === 429 || status >= 500;
}

function retryableError(error) {
  return (
    error instanceof TypeError ||
    error?.name === 'TimeoutError' ||
    error?.name === 'AbortError'
  );
}

export class CloudflareApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'CloudflareApiError';
    this.status = status;
  }
}

export function r2Auth(env = process.env) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!account || !token)
    throw new Error(
      'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required',
    );
  return { account, token };
}

export async function cloudflareJson(
  path,
  { method = 'GET', auth = r2Auth(), body } = {},
) {
  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt += 1) {
    try {
      const headers = { authorization: `Bearer ${auth.token}` };
      const init = {
        method,
        headers,
        signal: AbortSignal.timeout(BACKUP_FETCH_TIMEOUT_MS),
      };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
      const res = await fetch(`${API}/accounts/${auth.account}${path}`, init);
      let payload = null;
      let bodyError = null;
      try {
        payload = await res.json();
      } catch (error) {
        bodyError = error;
      }
      if (res.ok && payload?.success) return payload;
      if (res.ok && bodyError !== null) {
        // A stalled/truncated body on a 2xx response is a transient transport error,
        // not a successful empty API response; retry it like a network failure.
        if (attempt < RETRY_ATTEMPTS - 1) {
          await sleep(RETRY_BASE_MS * 2 ** attempt);
          continue;
        }
        throw bodyError instanceof Error
          ? bodyError
          : new CloudflareApiError(
              res.status,
              `Cloudflare API ${res.status}: invalid response body`,
            );
      }
      const message = payload?.errors?.[0]?.message ?? res.statusText;
      const error = new CloudflareApiError(
        res.status,
        `Cloudflare API ${res.status}: ${message}`,
      );
      if (attempt < RETRY_ATTEMPTS - 1 && retryableStatus(res.status)) {
        await sleep(RETRY_BASE_MS * 2 ** attempt);
        continue;
      }
      throw error;
    } catch (error) {
      if (error instanceof CloudflareApiError) throw error;
      if (attempt >= RETRY_ATTEMPTS - 1 || !retryableError(error)) throw error;
      await sleep(RETRY_BASE_MS * 2 ** attempt);
    }
  }
  throw new Error('Cloudflare API retry loop finished without a result');
}

/** Every object under `prefix`, following the cursor until the listing is complete. */
export async function listObjects(bucket, prefix, auth = r2Auth()) {
  const objects = [];
  let cursor = '';
  for (let guard = 0; guard < 10_000; guard += 1) {
    const query = new URLSearchParams({ prefix, per_page: '1000' });
    if (cursor) query.set('cursor', cursor);
    const page = await cloudflareJson(
      `/r2/buckets/${encodeURIComponent(bucket)}/objects?${query.toString()}`,
      { auth },
    );
    for (const object of page.result ?? []) objects.push(object);
    if (!page.result_info?.is_truncated) return objects;
    const next = page.result_info.cursor;
    if (!next)
      throw new Error('R2 object listing was truncated without a cursor');
    cursor = next;
  }
  throw new Error('R2 object listing did not finish');
}

/** R2 requires `/` to stay literal; everything else is percent-encoded per segment. */
export function objectPath(bucket, key) {
  return `/r2/buckets/${encodeURIComponent(bucket)}/objects/${key
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
}

export class R2DownloadError extends Error {
  constructor(status) {
    super(`R2 object download failed (HTTP ${status})`);
    this.name = 'R2DownloadError';
    this.status = status;
  }
}

/** Raw R2 object response, for callers that stream the body to disk (L9). */
export async function openObject(bucket, key, auth = r2Auth()) {
  const res = await fetch(
    `${API}/accounts/${auth.account}${objectPath(bucket, key)}`,
    {
      headers: { authorization: `Bearer ${auth.token}` },
      signal: AbortSignal.timeout(BACKUP_FETCH_TIMEOUT_MS),
    },
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new R2DownloadError(res.status);
  }
  return res;
}

export async function downloadObject(bucket, key, auth = r2Auth()) {
  const res = await openObject(bucket, key, auth);
  return new Uint8Array(await res.arrayBuffer());
}
