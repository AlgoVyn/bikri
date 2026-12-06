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
function reloadForMissingChunk(error: unknown): boolean {
  if (typeof window === 'undefined' || typeof sessionStorage === 'undefined')
    return false;
  const message = error instanceof Error ? error.message : '';
  if (
    !message.startsWith('Failed to fetch dynamically imported module') &&
    !message.startsWith('error loading dynamically imported module') &&
    !message.startsWith('Importing a module script failed')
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

  const load = () => {
    if (!loading) {
      const promise = importer()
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
          Object.assign(promise, { status: 'fulfilled', value: module });
          return module;
        })
        .catch((error: unknown) => {
          if (reloadForMissingChunk(error))
            return new Promise<TModule>(() => undefined);
          loading = undefined;
          throw error;
        });
      loading = promise as Loadable<TModule>;
    }
    return loading;
  };

  // biome-ignore lint/correctness/noComponentHookFactories: the closure owns this route's import and cache
  const Lazy = (props: PropsOf<TModule[TKey]>) => {
    use(load() as Promise<TModule>);
    if (!loaded) return null;
    return createElement(loaded, props as Record<string, unknown>);
  };

  return Object.assign(Lazy, {
    preload: () => load().then(() => undefined),
  }) as AsyncRouteComponent<PropsOf<TModule[TKey]>>;
}
