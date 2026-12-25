import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initI18n } from '../i18n/i18n.ts';

const apply = vi.fn();

vi.mock('dexie-react-hooks', () => ({ useLiveQuery: vi.fn() }));
vi.mock('../pwa/useUpdateReady.ts', () => ({
  useUpdateReady: () => ({ updateReady: true, applyUpdate: apply }),
}));
vi.mock('./Layout.tsx', () => ({
  SettingsPageLayout: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}));

import { AboutPage } from './AboutPage.tsx';

const carts = (value: unknown) =>
  vi.mocked(useLiveQuery).mockReturnValue(value);

beforeAll(() => initI18n());
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AboutPage update guard', () => {
  it('shows the terms expanded by default', async () => {
    carts({ c1: { lines: [] } });
    render(<AboutPage />);
    await screen.findByRole('button', { name: 'Restart To Update' });
    const summary = screen.getByText('Terms Of Use');
    const details = summary.closest('details');
    expect(details?.open).toBe(true);
    expect(screen.getByText(/Who runs Bikri\./u)).not.toBeNull();
  });

  it('keeps Restart disabled until the open carts have loaded', async () => {
    carts(undefined);
    render(<AboutPage />);
    const button = await screen.findByRole('button', {
      name: 'Restart To Update',
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it('enables Restart on empty carts and applies the update', async () => {
    carts({ c1: { lines: [] }, c2: { lines: [] }, c3: { lines: [] } });
    render(<AboutPage />);
    const restart = await screen.findByRole('button', {
      name: 'Restart To Update',
    });
    expect((restart as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(restart);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('blocks Restart and shows the sale-first hint when a cart has lines', async () => {
    carts({
      c1: { lines: [{ key: 'line' }] },
      c2: { lines: [] },
      c3: { lines: [] },
    });
    render(<AboutPage />);
    expect(
      await screen.findByText('Finish the current sale before restarting.'),
    ).not.toBeNull();
    expect(
      (
        screen.getByRole('button', {
          name: 'Restart To Update',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
});
