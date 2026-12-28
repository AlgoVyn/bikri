import { BASE_PATH } from '@bikri/core';
import type { VitePWAOptions } from 'vite-plugin-pwa';

const scope = `${BASE_PATH}/`;
const baseRe = BASE_PATH.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/**
 * PWA options for vite-plugin-pwa. Served under /bikri/ so the worker cannot
 * control the rest of algovyn.com. No runtime caching of the API.
 */
export const pwaOptions = {
  registerType: 'prompt',
  strategies: 'generateSW',
  filename: 'sw.js',
  manifestFilename: 'manifest.webmanifest',
  injectRegister: 'auto',
  base: scope,
  scope,
  /* Icons and fonts are precached by globPatterns. Listing them again as
     additional manifest entries makes workbox-build reject the duplicates. */
  includeManifestIcons: false,
  manifest: {
    id: scope,
    name: 'Bikri POS',
    short_name: 'Bikri',
    display: 'standalone',
    start_url: scope,
    scope,
    theme_color: '#006BB3',
    background_color: '#F1F5F9',
    orientation: 'any',
    /* The ledger-and-sales-bars mark (D-406); masters and generator in scripts/. */
    icons: [
      {
        src: `${scope}icons/app-icon-192.png`,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: `${scope}icons/app-icon-512.png`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: `${scope}icons/maskable-192.png`,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: `${scope}icons/maskable-512.png`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  },
  workbox: {
    cacheId: 'bikri',
    // A prompt-mode update activates the new worker, but without `clients.claim`
    // the open page keeps the old controller and `controllerchange` never fires,
    // so the Update Ready button appears to do nothing. Claiming the clients makes
    // the reload happen immediately after activation.
    clientsClaim: true,
    navigateFallback: `${scope}index.html`,
    // The API and operator console are always online; derive the prefix from BASE_PATH
    // instead of hard-coding the deployment path (AGENTS §4).
    navigateFallbackDenylist: [
      new RegExp(`^${baseRe}/api/`, 'u'),
      new RegExp(`^${baseRe}/admin`, 'u'),
    ],
    /* Glob URLs are relative to dist/bikri. Prefix them so they match the scope
       and navigateFallback. The manifest file is added by the plugin itself. */
    modifyURLPrefix: { '': scope },
    /* Hashed filenames already change with every build. Without this, Workbox adds
       ?__WB_REVISION__=… to each precache URL, which misses both the browser and
       Cloudflare caches and downloads the whole initial graph twice on first visit. */
    dontCacheBustURLsMatching: /\/assets\/.+-[A-Za-z0-9_-]{8,}\.(?:js|css)$/u,
    globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
    // The Arabic font is 94 KB and every English/Roman-Urdu till would otherwise
    // download it at install. Fetch and cache it on first Urdu use instead.
    runtimeCaching: [
      {
        urlPattern: new RegExp(
          `${baseRe}/fonts/noto-naskh-arabic-.*\\.woff2$`,
          'u',
        ),
        handler: 'CacheFirst',
        options: {
          cacheName: 'bikri-fonts',
          cacheableResponse: { statuses: [0, 200] },
          expiration: { maxEntries: 4, maxAgeSeconds: 60 * 60 * 24 * 30 },
        },
      },
    ],
    // The operator console is always online and must not be precached (01 §6).
    globIgnores: [
      '**/admin/**',
      // Admin restore validation worker is emitted at the root by Vite's worker
      // bundler; the operator console is online-only like the rest of admin/**.
      '**/restoreWorker-*.js',
      // Public shop-request pages load their own strings and are online-only.
      '**/public/**',
      // Email/brand images are served from the website, not needed offline.
      '**/brand/**',
      // Runtime-cached on the first Urdu render (runtimeCaching above).
      '**/noto-naskh-arabic-*.woff2',
    ],
  },
  devOptions: {
    enabled: false,
  },
} satisfies Partial<VitePWAOptions>;
