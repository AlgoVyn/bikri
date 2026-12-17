import type { AsyncRouteComponent } from '@tanstack/react-router';
import { type ComponentType, createElement, use } from 'react';

type ModuleExports = Record<string, unknown>;

type PropsOf<T> = T extends (props: infer P) => unknown ? P : never;

type Loadable<T> = Promise<T> & {
  status?: 'fulfilled' | 'rejected';
  value?: T;
  reason?: unknown;
};

/**
 * A deployment can remove a route chunk that an already-open tab still names.
 * Reload once per missing chunk instead of leaving the generic route error.
 */
export function reloadForMissingChunk(error: unknown): boolean {
  if (typeof window === 'undefined' || typeof sessionStorage === 'undefined')
    return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false)
    return false;
  const message = error instanceof Error ? error.message : '';
  if (
    !message.startsWith('Failed to fetch dynamically imported module') &&
    !message.startsWith('error loading dynamically imported module') &&
    !message.startsWith('Importing a module script failed') &&
    !message.includes('Expected a JavaScript-or-Wasm module script') &&
    !message.includes('Failed to load module script')
  )
    return false;
  const key = `bikri.route_reload:${message}`;
  try {
    if (sessionStorage.getItem(key)) return false;
    sessionStorage.setItem(key, '1');
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

/**
 * Code-split a route component without TanStack Router's conditional `use()`.
 *
 * `use()` must run on every render of the same component, including the render
 * that finishes after an import resolves; React 19 otherwise logs the
 * "called use() to suspend in a previous render" warning. Keeping the settled
 * promise also lets a chunk preloaded by the router render synchronously.
 */
export function lazyRouteComponent<
  TModule extends ModuleExports,
  TKey extends keyof TModule = 'default',
>(
  importer: () => Promise<TModule>,
  exportName?: TKey,
): AsyncRouteComponent<PropsOf<TModule[TKey]>> {
  const name = (exportName ?? 'default') as TKey;
  let loaded: ComponentType<Record<string, unknown>> | undefined;
  let loading: Loadable<TModule> | undefined;

  const load = (allowReload: boolean) => {
    if (!loading) {
      const current: Loadable<TModule> = importer()
        .then((module) => {
          const candidate = module[name];
          if (typeof candidate !== 'function') {
            throw new Error(
              `lazyRouteComponent: "${String(name)}" is not a component`,
            );
          }
          loaded = candidate as ComponentType<Record<string, unknown>>;
          // `use()` reads `status`/`value` directly, so a chunk the router
          // preloaded before the first render must not suspend again.
          Object.assign(current, { status: 'fulfilled', value: module });
          return module;
        })
        .catch((error: unknown) => {
          if (allowReload && reloadForMissingChunk(error))
            return new Promise<TModule>(() => undefined);
          if (allowReload) {
            // Keep the settled rejected thenable across React's immediate replay
            // render so `use()` does not fire a duplicate import, then clear it
            // for the next explicit navigation/retry.
            Object.assign(current, { status: 'rejected', reason: error });
            setTimeout(() => {
              if (loading === current) loading = undefined;
            }, 0);
          } else if (loading === current) {
            loading = undefined;
          }
          throw error;
        });
      loading = current;
    }
    return loading;
  };

  // biome-ignore lint/correctness/noComponentHookFactories: the closure owns this route's import and cache
  const Lazy = (props: PropsOf<TModule[TKey]>) => {
    use(load(true) as Promise<TModule>);
    if (!loaded) return null;
    return createElement(loaded, props as Record<string, unknown>);
  };

  return Object.assign(Lazy, {
    preload: () => load(false).then(() => undefined),
  }) as AsyncRouteComponent<PropsOf<TModule[TKey]>>;
}
