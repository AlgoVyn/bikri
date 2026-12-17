/** Till HTTP client (03 §4, 04 §2): bearer token from kv, pending report header, typed errors. */
import { API_BASE, APP_VERSION, CLIENT_SCHEMA_VERSION } from '@bikri/core';
import type { BikriDb } from '@bikri/db';
import { getKv } from '../data/kv.ts';
import { readOutboxSummary } from './outbox.ts';

export class SyncHttpError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Record<string, unknown>;
  readonly retryAfter: number | null;
  constructor(
    code: string,
    status: number,
    message: string,
    details: Record<string, unknown>,
    retryAfter: number | null,
  ) {
    super(message);
    this.name = 'SyncHttpError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

/** A stalled connection must not own the sync engine forever. */
export const REQUEST_TIMEOUT_MS = 45_000;
const RETRY_DELAY_MS = 250;

export class OfflineError extends Error {
  constructor(cause?: unknown) {
    super('network unavailable');
    this.name = 'OfflineError';
    this.cause = cause;
  }
}

export function deviceToken(db: BikriDb): Promise<string | null> {
  return getKv<string | null>(db, 'device_token', null);
}

/** `X-Bikri-Pending: <count>;<oldest created_at or 0>` (03 §6). */
const PENDING_TTL_MS = 1_000;
const pendingCache = new WeakMap<BikriDb, { at: number; value: string }>();

export async function pendingHeader(db: BikriDb): Promise<string> {
  const cached = pendingCache.get(db);
  if (cached !== undefined && Date.now() - cached.at < PENDING_TTL_MS)
    return cached.value;
  // `sending` ops are still unpublished: reporting only `pending` would understate the
  // device's backlog exactly while a push is in flight (03 §6).
  // Two native `equals` counts: `anyOf` on a status index adds a cursor algorithm and
  // becomes one request per row, which stalls every sync request during a backlog (D-228).
  const { pending, sending, first } = await readOutboxSummary(db);
  const count = pending + sending;
  const value = `${count};${first?.created_at ?? 0}`;
  pendingCache.set(db, { at: Date.now(), value });
  return value;
}

export type RequestOptions = {
  method?: string;
  json?: unknown;
  token?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  retries?: number;
};

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new OfflineError(signal.reason));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new OfflineError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function request<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.json);
  }
  const method = options.method ?? (body ? 'POST' : 'GET');
  // Only idempotent requests retry by default. Non-idempotent POSTs (owner sign-in,
  // export start, enrolment codes, device enrolment) are explicitly opt-out because a
  // lost response after server-side processing would repeat the side effect.
  const defaultRetries = method === 'GET' || method === 'PUT' ? 1 : 0;
  const maxRetries = Math.max(0, options.retries ?? defaultRetries);
  let res!: Response;
  let text = '';
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    const forwardAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else
        options.signal.addEventListener('abort', forwardAbort, { once: true });
    }
    try {
      res = await fetch(`${API_BASE}${path}`, {
        method,
        headers,
        body,
        signal: controller.signal,
        credentials: 'omit',
        cache: 'no-store',
      });
      // Read the full body under the same timeout and OfflineError handler so a
      // truncated HTTP/3 or stalled stream is retried cleanly rather than leaking
      // a raw TypeError/AbortError out of SyncEngine.
      text = await res.text();
      break;
    } catch (error) {
      if (attempt < maxRetries && !timedOut && !options.signal?.aborted) {
        await sleepAbortable(RETRY_DELAY_MS, options.signal);
        continue;
      }
      throw new OfflineError(error);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', forwardAbort);
    }
  }
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = (
      data as {
        error?: {
          code?: string;
          message?: string;
          details?: Record<string, unknown>;
        };
      } | null
    )?.error;
    const retry = Number(res.headers.get('retry-after'));
    throw new SyncHttpError(
      err?.code ?? (res.status >= 500 ? 'INTERNAL' : 'HTTP_ERROR'),
      res.status,
      err?.message ?? res.statusText,
      err?.details ?? {},
      Number.isFinite(retry) && retry > 0 ? retry : null,
    );
  }
  return data as T;
}

export type TillAuth = { token: string; pending: string };

/** Token + pending report to reuse across a long run of pages (snapshot). */
export async function tillAuth(db: BikriDb): Promise<TillAuth | null> {
  const token = await deviceToken(db);
  if (!token) return null;
  return { token, pending: await pendingHeader(db) };
}

/** A request as this till: token and pending report from the tenant database. */
export async function tillRequest<T>(
  db: BikriDb,
  path: string,
  options: RequestOptions & { auth?: TillAuth } = {},
): Promise<T> {
  const { auth, ...rest } = options;
  const credentials = auth ?? (await tillAuth(db));
  if (!credentials)
    throw new SyncHttpError('UNAUTHENTICATED', 401, 'not enrolled', {}, null);
  return request<T>(path, {
    ...rest,
    token: credentials.token,
    headers: {
      'x-bikri-app': APP_VERSION,
      'x-bikri-pending': credentials.pending,
      'x-bikri-schema': String(CLIENT_SCHEMA_VERSION),
      ...(rest.headers ?? {}),
    },
  });
}
