import { act, render, screen } from '@testing-library/react';
import { Component, type ReactNode, Suspense } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  lazyRouteComponent,
  reloadForMissingChunk,
} from './lazyRouteComponent.ts';

function Greeting({ name }: { name: string }) {
  return <p>Hello {name}</p>;
}

function Ready() {
  return <p>Ready</p>;
}

class ErrorBoundary extends Component<
  { children: ReactNode; fallback: string },
  { caught: boolean }
> {
  override state = { caught: false };
  static getDerivedStateFromError() {
    return { caught: true };
  }
  override render() {
    return this.state.caught ? (
      <p>{this.props.fallback}</p>
    ) : (
      this.props.children
    );
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    value: true,
  });
});

describe('lazyRouteComponent', () => {
  it('loads the named export and passes props through', async () => {
    const Lazy = lazyRouteComponent(async () => ({ Greeting }), 'Greeting');
    await act(async () => {
      render(
        <Suspense fallback={<p>Loading</p>}>
          <Lazy name="Adnan" />
        </Suspense>,
      );
    });
    expect(screen.getByText('Hello Adnan')).toBeTruthy();
  });

  it('renders immediately after preload without showing the fallback', async () => {
    const Lazy = lazyRouteComponent(async () => ({ Ready }), 'Ready');
    await Lazy.preload?.();
    render(
      <Suspense fallback={<p>Loading</p>}>
        <Lazy />
      </Suspense>,
    );
    expect(screen.queryByText('Loading')).toBeNull();
    expect(screen.getByText('Ready')).toBeTruthy();
  });

  it('does not reload on preload chunk failure and allows later retry', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    const importer = vi
      .fn<() => Promise<{ Ready: typeof Ready }>>()
      .mockRejectedValueOnce(
        new TypeError('Failed to fetch dynamically imported module: /chunk.js'),
      )
      .mockResolvedValueOnce({ Ready });
    const Lazy = lazyRouteComponent(importer, 'Ready');
    await expect(Lazy.preload?.()).rejects.toThrow(/dynamically imported/);
    expect(reload).not.toHaveBeenCalled();

    await Lazy.preload?.();
    render(
      <Suspense fallback={<p>Loading</p>}>
        <Lazy />
      </Suspense>,
    );
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it('does not reload or double-fetch when offline during render failure', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      value: false,
    });
    const importer = vi
      .fn<() => Promise<{ Ready: typeof Ready }>>()
      .mockRejectedValue(
        new TypeError(
          'Failed to fetch dynamically imported module: /offline.js',
        ),
      );
    const Lazy = lazyRouteComponent(importer, 'Ready');
    const errorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    await act(async () => {
      render(
        <ErrorBoundary fallback="Failed">
          <Suspense fallback={<p>Loading</p>}>
            <Lazy />
          </Suspense>
        </ErrorBoundary>,
      );
    });
    errorSpy.mockRestore();
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it('reloads at most once per missing-chunk error while online', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    const message = 'Failed to fetch dynamically imported module: /new.js';
    const importer = vi
      .fn<() => Promise<{ Ready: typeof Ready }>>()
      .mockRejectedValue(new TypeError(message));
    const Lazy = lazyRouteComponent(importer, 'Ready');
    render(
      <ErrorBoundary fallback="Failed">
        <Suspense fallback={<p>Loading</p>}>
          <Lazy />
        </Suspense>
      </ErrorBoundary>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(`bikri.route_reload:${message}`)).toBe('1');
  });

  it('treats a module-script MIME error as a missing chunk and reloads once', () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    const message =
      'Failed to load module script: Expected a JavaScript-or-Wasm module script but the server responded with a MIME type of "text/html".';
    expect(reloadForMissingChunk(new TypeError(message))).toBe(true);
    expect(reloadForMissingChunk(new TypeError(message))).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
