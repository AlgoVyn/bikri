import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { router } from './app.tsx';
import { initI18n } from './i18n/i18n.ts';
import { reloadForMissingChunk } from './lib/lazyRouteComponent.ts';
import { rememberPersistentStorage } from './pwa/persist.ts';
import './styles.css';

// A deploy removes earlier content-hashed chunks. An already-open tab or cached
// shell that requests one gets the SPA fallback HTML instead of JavaScript, so its
// dynamic import fails with a MIME/type error. Vite fires this event before rejecting
// any dynamic import; reload once to pick up the new index, guarded per failed chunk.
window.addEventListener('vite:preloadError', (event) => {
  if (reloadForMissingChunk(event.payload)) event.preventDefault();
});

// Register on load/idle: the service worker precaches ~2.4 MB, and the first visit should
// not compete with the shell, the locale chunk and the first sync for bandwidth. The
// module (and workbox-window) is imported only when the idle callback runs.
const registerWhenIdle = () => {
  const register = () => {
    void import('./pwa/registerSW.ts')
      .then((module) => module.registerAppUpdate())
      .catch(() => undefined);
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(register, { timeout: 3_000 });
  } else {
    window.setTimeout(register, 1_500);
  }
};

/**
 * Start after the active catalog is loaded. This used to be a top-level await; moving
 * it into a function keeps the entry module free of a pending evaluation, so a chunk
 * that imports the entry's shared chunk can never deadlock behind the locale import.
 */
async function start(): Promise<void> {
  await initI18n();
  if (import.meta.env.DEV || import.meta.env.VITE_LOCAL_TENANT === 'dev') {
    const { installTestHooks } = await import('./dev/testHooks.ts');
    installTestHooks();
  }
  if (document.readyState === 'complete') registerWhenIdle();
  else window.addEventListener('load', registerWhenIdle, { once: true });
  void rememberPersistentStorage();

  const rootElement = document.getElementById('root');
  if (rootElement === null) {
    throw new Error('Root element #root is missing');
  }

  createRoot(rootElement).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
  );
}

void start();
