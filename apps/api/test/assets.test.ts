import { SECURITY_HEADERS } from '@bikri/core';
import { describe, expect, it } from 'vitest';
import {
  isHashedAssetPath,
  missingAssetResponse,
  serveHashedAsset,
} from '../src/assets.ts';

const assetsReturning = (response: Response): Pick<Fetcher, 'fetch'> => ({
  fetch: async () => response,
});

describe('hashed asset serving', () => {
  it('matches only paths under /bikri/assets/ and hashed workbox files', () => {
    expect(isHashedAssetPath('/bikri/assets/index-abc123.js')).toBe(true);
    expect(isHashedAssetPath('/bikri/assets/admin/admin.lazy.js')).toBe(true);
    expect(isHashedAssetPath('/bikri/assets')).toBe(false);
    expect(isHashedAssetPath('/bikri/assetsx/index.js')).toBe(false);
    expect(isHashedAssetPath('/bikri/workbox-1234abcd.js')).toBe(true);
    expect(isHashedAssetPath('/bikri/workbox-1234abcd.js.map')).toBe(false);
    expect(isHashedAssetPath('/bikri/workbox-1234abcd/nested.js')).toBe(false);
    expect(isHashedAssetPath('/bikri/workbox-')).toBe(false);
    expect(isHashedAssetPath('/bikri/')).toBe(false);
    expect(isHashedAssetPath('/bikri/api/health')).toBe(false);
  });

  it('turns an SPA HTML fallback into a non-cacheable 404', async () => {
    const fallback = new Response('<!doctype html><title>Bikri Pos</title>', {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
    const response = await serveHashedAsset(
      new Request('https://algovyn.com/bikri/assets/missing-abc123.js'),
      assetsReturning(fallback),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe(
      'text/plain; charset=utf-8',
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
    expect(await response.text()).toBe('Not found');
  });

  it('turns an SPA HTML fallback for a missing workbox chunk into a no-store 404', async () => {
    const fallback = new Response('<!doctype html><title>Bikri Pos</title>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    const response = await serveHashedAsset(
      new Request('https://algovyn.com/bikri/workbox-missing123.js'),
      assetsReturning(fallback),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('sends no body for a HEAD request on a missing asset', async () => {
    const response = await serveHashedAsset(
      new Request('https://algovyn.com/bikri/assets/missing.css', {
        method: 'HEAD',
      }),
      assetsReturning(
        new Response(null, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      ),
    );
    expect(response.status).toBe(404);
    expect(response.body).toBeNull();
    expect(missingAssetResponse('HEAD').body).toBeNull();
  });

  it('returns an existing chunk unchanged', async () => {
    const js = new Response('console.log(1)', {
      status: 200,
      headers: {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
    const response = await serveHashedAsset(
      new Request('https://algovyn.com/bikri/assets/index-abc123.js'),
      assetsReturning(js),
    );
    expect(response).toBe(js);
  });
});
