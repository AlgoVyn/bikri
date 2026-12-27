import { afterEach, describe, expect, it, vi } from 'vitest';
import { cloudflareJson } from './cloudflare.mjs';

const auth = { account: 'acct', token: 'tok' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cloudflareJson retries', () => {
  it('retries a 2xx response whose body read times out', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls += 1;
      if (calls === 1)
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: () =>
            Promise.reject(
              Object.assign(new Error('body timed out'), {
                name: 'TimeoutError',
              }),
            ),
        };
      return new Response(JSON.stringify({ success: true, result: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    await expect(
      cloudflareJson('/r2/buckets/test/objects', { auth }),
    ).resolves.toMatchObject({ success: true });
    expect(calls).toBe(2);
  });
});
