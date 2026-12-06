import { act, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { describe, expect, it } from 'vitest';
import { lazyRouteComponent } from './lazyRouteComponent.ts';

function Greeting({ name }: { name: string }) {
  return <p>Hello {name}</p>;
}

function Ready() {
  return <p>Ready</p>;
}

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
});
