import { registerSW } from 'virtual:pwa-register';
import { startUpdateChecks } from './updateCheck.ts';
import { setApplyUpdate, setUpdateReady } from './updateStore.ts';

let applying = false;

/**
 * Activate a waiting worker and reload the page. `vite-plugin-pwa`'s returned
 * `updateServiceWorker` only posts `SKIP_WAITING`; its reload is attached to a
 * `controlling` event that it skips when the page was not controlled when the
 * worker registered (a first visit) or when Workbox stopped watching updatefound
 * after 60 s. Drive activation and reload here instead.
 */
export function requestUpdate(): void {
  if (applying) return;
  applying = true;
  const worker =
    typeof navigator === 'undefined' ? null : navigator.serviceWorker;
  if (!worker) {
    window.location.reload();
    return;
  }
  let reloaded = false;
  const reload = (): void => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  };
  worker.addEventListener('controllerchange', reload, { once: true });
  void navigator.serviceWorker
    .getRegistration()
    .then((registration) => {
      const waiting = registration?.waiting;
      if (!waiting) {
        // The update already activated (or another tab did it): just reload.
        reload();
        return;
      }
      waiting.postMessage({ type: 'SKIP_WAITING' });
      // `clientsClaim: true` normally fires `controllerchange` immediately. Keep a
      // fallback for engines that do not, and for a page that was never controlled.
      window.setTimeout(reload, 3_000);
    })
    .catch(() => reload());
}

/** Registers the prompt-mode service worker. Reload happens only when the user taps. */
export function registerAppUpdate(): void {
  registerSW({
    immediate: true,
    onNeedRefresh() {
      setUpdateReady(true);
    },
  });
  // Keep the apply function before a worker is waiting: the About page can find a
  // waiting worker itself (for example after a manual check) and still restart.
  setApplyUpdate(requestUpdate);
  // The registration itself fetches sw.js; do not immediately fetch it a second time.
  startUpdateChecks({ skipStartupCheck: true });
}
