import { ApiError } from '../errors.ts';

/** Standard rate-limit response: JSON `retry_after` plus the `Retry-After` header. */
export function rateLimited(message: string, seconds: number): ApiError {
  const s = Math.max(1, Math.ceil(seconds));
  return new ApiError(
    'RATE_LIMITED',
    429,
    message,
    { retry_after: s },
    { 'Retry-After': String(s) },
  );
}
