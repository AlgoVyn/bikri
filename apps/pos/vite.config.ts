import { API_BASE, BASE_PATH } from '@bikri/core';
import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { pwaOptions } from './pwa.config.ts';

function rewriteFontBase(): Plugin {
  const rewrite = (code: string): string =>
    code.replaceAll('/__BIKRI_BASE__', BASE_PATH);
  return {
    name: 'bikri-font-base',
    enforce: 'post',
    transform(code) {
      if (!code.includes('/__BIKRI_BASE__')) {
        return null;
      }
      return rewrite(code);
    },
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type !== 'asset' || typeof item.source !== 'string') {
          continue;
        }
        if (item.source.includes('/__BIKRI_BASE__')) {
          item.source = rewrite(item.source);
        }
      }
    },
  };
}

/**
 * Preload the active language catalog. `initI18n` awaits a dynamic import before the
 * first render, so without this the browser pays a serial round trip after the entry
 * chunk executes. The hash of each catalog is only known after bundling, so inject a
 * tiny language-aware modulepreload into index.html.
 */
function localePreload(): Plugin {
  return {
    name: 'bikri-locale-preload',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const locales: Record<string, string> = {};
      for (const [file, item] of Object.entries(bundle)) {
        if (item.type !== 'chunk') continue;
        const id = item.facadeModuleId ?? '';
        for (const locale of ['en', 'ur', 'roman-ur']) {
          if (id.endsWith(`/packages/i18n/${locale}.json`))
            locales[locale] = file;
        }
      }
      const html = bundle['index.html'];
      if (html?.type !== 'asset' || typeof html.source !== 'string') return;
      const placeholder = /<meta name="bikri-locales"[^>]*>/u;
      if (!placeholder.test(html.source)) return;
      // The pre-paint inline script (already covered by the CSP hash) reads this map
      // and adds the modulepreload itself. A separate preload script cost one serial
      // round trip before the active catalog could start downloading.
      html.source = html.source.replace(
        placeholder,
        `<meta name="bikri-locales" content='${JSON.stringify(locales)}' />`,
      );
    },
  };
}

export default defineConfig({
  base: `${BASE_PATH}/`,
  // Shown in Settings → About so support can tell two deploys of the same app version apart.
  define: {
    __BUILD_ID__: JSON.stringify(process.env.GITHUB_SHA?.slice(0, 7) ?? 'dev'),
  },
  // Parse locale catalogs with JSON.parse instead of shipping a multi-megabyte JS
  // object literal; V8 parses JSON faster and the startup catalog is the largest one.
  // `namedExports: false` is required: Vite/Rolldown keeps an object literal when the
  // module exposes named exports, even with `stringify: true` (H4).
  json: { stringify: true, namedExports: false },
  plugins: [
    rewriteFontBase(),
    localePreload(),
    tanstackRouter({
      target: 'react',
      autoCodeSplitting: false,
      routesDirectory: './src/routes',
      generatedRouteTree: './src/routeTree.gen.ts',
      quoteStyle: 'single',
      semicolons: true,
      addExtensions: true,
    }),
    react(),
    tailwindcss(),
    VitePWA(pwaOptions),
  ],
  // Module workers keep their dynamic imports (sheet parsers) as separate lazy chunks
  // and can use the same ES chunk format as the main app instead of a classic IIFE.
  worker: { format: 'es' },
  build: {
    outDir: `dist${BASE_PATH}`,
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Rolldown's default automatic splitting produced 200+ micro-chunks (many
        // under 1 KB), which cost a request/header/ES-module link per file. Group the
        // vendor families and let the small-chunk threshold merge the rest; route
        // code and the operator console stay separate (see chunkFileNames).
        codeSplitting: {
          minSize: 12_000,
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 40,
            },
            {
              name: 'vendor-router',
              test: /node_modules[\\/]@tanstack[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-dexie',
              test: /node_modules[\\/]dexie[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-i18n',
              test: /node_modules[\\/](i18next|react-i18next)[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-radix',
              test: /node_modules[\\/]@radix-ui[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor',
              // Keep dynamically imported spreadsheet/QR libraries out of the initial
              // vendor chunk. They are only needed when a file is imported or a QR is
              // rendered, so the catch-all must not pull them into every cold load.
              test: /^(?!.*node_modules[\\/](read-excel-file|papaparse|qrcode-generator)[\\/]).*node_modules[\\/]/,
              priority: 10,
              minSize: 20_000,
            },
            {
              // Small pure UI/format/core helpers shared across shop, admin & public.
              name: 'app-helpers',
              test: /(?:\/src\/(?:i18n\/(?:areas\.tsx|areaLoader\.ts)|state\/(?:reportScope|listFilters)\.ts|sell\/sellStore\.ts|sync\/(?:chunk|shareGrace)\.ts|shell\/(?:nav|useIsDesktop|useMediaQuery|devicePrefs|useOnline)\.ts|lib\/(?:canvasFont|deliveryFormat)\.ts|pwa\/|peek\/(?:PeekGate\.tsx|focus\.ts|peek\.ts|recordBack\.ts|usePeekNavigation\.ts)|lock\/autoLock\.ts|print\/drawer\.ts|lib\/(?:beep|useSearchHotkey|download|palette|csv|archiveReferences|exportFormat|zipStore|reportFormat|labelEscape|dateFilter|date|money|hotkeys|sort|tiles|filename|crop|category|listScroll|lazyRouteComponent|jsonObject|saleStatus)\.ts)|packages[\\/]core[\\/]|packages[\\/]db[\\/]src[\\/]tables\.ts)/u,
              priority: 8,
              minSize: 0,
            },
            {
              // All modules the shell statically needs, except the entry module.
              debugName: 'app-shared',
              name: (moduleId) =>
                moduleId.includes('/src/main.tsx') ? null : 'app-shared',
              tags: ['$initial'],
              priority: 7,
              minSize: 0,
            },
            {
              // Heavy print engine + encoder in its own lazy chunk so the shell and
              // non-printing routes never download @bikri/printer. Dependencies stay
              // with their own groups (`includeDependenciesRecursively: false`).
              debugName: 'app-print',
              name: 'app-print',
              test: /(?:\/packages\/printer\/|\/src\/data\/(?:receipt|dayCloseReceipt|quotationReceipt|refundReceipt|supplierReturnReceipt)\.ts|\/src\/print\/(?:receiptFiles|printService|receiptImage|a4Documents|a4Document|canvasRaster|canvasText|cellLayout|headerLayout|paginate|systemPrint|printDeps|fakeCanvas|ReceiptPreview)\.(?:ts|tsx)|\/src\/udhaar\/(?:creditPrint|statementFile)\.ts|\/src\/lib\/labelPrint\.ts|\/src\/labels\/LabelsDialog\.tsx|\/src\/reports\/reportFile\.ts)/u,
              priority: 6,
              minSize: 0,
              includeDependenciesRecursively: false,
            },
            {
              // Lightweight print dialogs/transports (no encoder); routes that open a
              // print dialog load this instead of the heavy print engine chunk.
              debugName: 'app-print-ui',
              name: 'app-print-ui',
              test: /\/src\/print\/(?:A4PrintDialog|ThermalPrintDialog|SendDialog|transports|agent|sendFile|shareWindow|shareImage)\.(?:ts|tsx)/u,
              priority: 6,
              minSize: 0,
              includeDependenciesRecursively: false,
            },
            {
              // Explicit partition of components, print, sync & core vs office data using
              // pure JS predicates (`C1`, `H1`) — avoids lookahead regex issues in Rolldown.
              debugName: 'app-split',
              priority: 6,
              minSize: 0,
              name: (moduleId) => {
                const id = moduleId.replaceAll('\\', '/');
                if (id.includes('/packages/printer/')) return 'app-print';
                const src = id.indexOf('/src/');
                if (src === -1) return null;
                const rel = id.slice(src + 5);
                if (rel === 'lib/logo.ts') return 'app-data-core';
                if (rel.startsWith('dev/')) return 'app-data-office';
                if (rel.startsWith('components/')) {
                  const base = rel.slice('components/'.length);
                  if (
                    base === 'ProductThumb.tsx' ||
                    base === 'PermissionGate.tsx' ||
                    base === 'MoneyGrouping.tsx'
                  ) {
                    return 'app-data-core';
                  }
                  if (
                    base === 'PastDatePicker.tsx' ||
                    base === 'SalesTabs.tsx' ||
                    base === 'StatementParts.tsx' ||
                    base === 'DateRangeControls.tsx'
                  ) {
                    return 'app-data-office';
                  }
                  return 'app-components';
                }
                if (rel.startsWith('print/')) {
                  if (rel === 'print/usePrintService.ts')
                    return 'app-data-core';
                  return 'app-print';
                }
                if (
                  rel === 'udhaar/creditPrint.ts' ||
                  rel === 'lib/labelPrint.ts'
                ) {
                  return 'app-print';
                }
                if (rel.startsWith('sync/')) {
                  const base = rel.slice('sync/'.length);
                  if (base === 'chunk.ts' || base === 'shareGrace.ts') {
                    return 'app-helpers';
                  }
                  if (
                    base === 'client.ts' ||
                    base === 'state.ts' ||
                    base === 'status.ts' ||
                    base === 'shopApi.ts' ||
                    base === 'files.ts'
                  ) {
                    return 'app-data-core';
                  }
                  return 'app-sync';
                }
                if (rel === 'sell/useSell.ts') {
                  return 'app-data-core';
                }
                if (
                  rel === 'sales/ApprovalDialog.tsx' ||
                  rel === 'lib/statementExports.ts' ||
                  rel === 'lib/salesFormat.ts' ||
                  rel === 'lib/udhaarFormat.ts'
                ) {
                  return 'app-data-office';
                }
                if (rel.startsWith('data/')) {
                  const base = rel.slice('data/'.length);
                  const coreData = new Set([
                    'db.ts',
                    'safeDb.ts',
                    'kv.ts',
                    'localTenant.ts',
                    'tenant.ts',
                    'write.ts',
                    'caches.ts',
                    'catalog.ts',
                    'cart.ts',
                    'sale.ts',
                    'printerConfig.ts',
                    'shopName.ts',
                    'customers.ts',
                    'search.ts',
                    'fileCache.ts',
                    'home.ts',
                    'homeSamples.ts',
                    'pinLock.ts',
                    'autoLock.ts',
                    'shopTimeZone.ts',
                    'useShopTimeZone.ts',
                    'useAppGate.ts',
                    'useBusinessDates.ts',
                    'dates.ts',
                    'saleShared.ts',
                    'products.ts',
                    'voidWrite.ts',
                    'exportRevision.ts',
                    'printJobs.ts',
                    'enrol.ts',
                    'setup.ts',
                    'settings.ts',
                    'photo.ts',
                    'priceCheck.ts',
                    'retention.ts',
                    'reportRange.ts',
                    // Keep settings/sync off the office-data chunk: these lightweight
                    // local helpers are needed by Settings and sync only.
                    'logoBitmap.ts',
                    'saleRecovery.ts',
                    'reportCacheKeys.ts',
                    'reportWarm.ts',
                  ]);
                  return coreData.has(base)
                    ? 'app-data-core'
                    : 'app-data-office';
                }
                return null;
              },
            },
            {
              // Lazy feature modules: one chunk per source area instead of one per
              // module. The operator console stays automatic so it can live under
              // assets/admin and remain excluded from the offline precache.
              debugName: 'app-area',
              name: (moduleId) => {
                // The operator console and the public request pages stay automatic
                // so chunkFileNames can move them under assets/admin|public.
                if (
                  /\/src\/(?:admin|routes\/admin)(?:\/|\.)/u.test(moduleId) ||
                  /\/src\/(?:public|routes\/request(?:-status)?(?:\.|\/))/u.test(
                    moduleId,
                  )
                )
                  return null;
                // Merge each lazy route wrapper into the feature chunk it renders.
                // Previously every file under src/routes/ matched "routes" and the
                // 18 wrappers collapsed into one 436 KB-gz first-route closure.
                const route = /\/src\/routes\/([^/]+)/u.exec(moduleId);
                if (route) {
                  const area: Record<string, string> = {
                    index: 'app-home',
                    sell: 'app-sell',
                    sales: 'app-sales',
                    suppliers: 'app-suppliers',
                    quotations: 'app-quotes',
                    'day-close': 'app-dayclose',
                    reports: 'app-reports',
                    expenses: 'app-expenses',
                    products: 'app-products',
                    stock: 'app-products',
                    labels: 'app-labels',
                    settings: 'app-settings',
                    setup: 'app-setup',
                    udhaar: 'app-udhaar',
                    $: 'app-shell',
                    __root: 'app-shell',
                    'dev.demo': 'app-shared',
                    'dev.ui': 'app-shared',
                  };
                  const name = area[route[1] ?? ''];
                  if (name !== undefined) return name;
                }
                const match = /\/src\/([a-z0-9]+)\//u.exec(moduleId);
                return match ? `app-${match[1]}` : null;
              },
              test: /\/src\//,
              priority: 3,
              minSize: 8_000,
            },
          ],
        },
        // Keep operator-console code in its own folder so the service worker can
        // exclude it from the till precache. Route chunks in `_id.lazy-*` share a
        // generic name with shop routes, so the module list is the reliable marker.
        // A chunk is moved only when *every* module belongs to that area: a shared
        // chunk with even one shop module must stay in the precached graph, or the
        // till's offline start would import a file the service worker skipped.
        // Shop code must reach these areas only through `import()`/`React.lazy`;
        // a static import would make a precached chunk depend on an online-only one
        // (D-299), and `tools/check-bundle-size.mjs` fails the build for it.
        chunkFileNames: (chunk) => {
          const moduleIds =
            chunk.moduleIds.length > 0
              ? chunk.moduleIds
              : [chunk.facadeModuleId ?? ''];
          const inArea = (pattern: RegExp) =>
            moduleIds.length > 0 && moduleIds.every((id) => pattern.test(id));
          if (
            inArea(
              /\/src\/(?:admin|routes\/admin)(?:\/|\.)|\/packages\/i18n\/admin\//u,
            )
          )
            return 'assets/admin/[name]-[hash].js';
          if (
            inArea(
              /\/src\/(?:public|routes\/request(?:-status)?(?:\.|\/))|\/packages\/i18n\/public\//u,
            )
          )
            return 'assets/public/[name]-[hash].js';
          return 'assets/[name]-[hash].js';
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    // Test/coverage/build output inside the app folder otherwise floods the watcher
    // while a dev server is open, and HMR can miss a source edit.
    watch: { ignored: ['**/coverage/**', '**/dist/**', '**/test-results/**'] },
    proxy: {
      [API_BASE]: {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
});
