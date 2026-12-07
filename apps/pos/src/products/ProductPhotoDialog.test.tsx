import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadArea } from '../i18n/areaLoader.ts';
import { initI18n } from '../i18n/i18n.ts';

vi.mock('../components/Modal.tsx', () => ({
  Modal: ({
    open,
    title,
    children,
  }: {
    open: boolean;
    title: string;
    children: ReactNode;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}));
vi.mock('../components/ProductThumb.tsx', () => ({
  ProductThumb: ({ name }: { name: string }) => (
    <div data-testid="photo-fallback">{name}</div>
  ),
  useFileUrl: () => 'blob:photo',
}));

import { ProductPhotoDialog } from './ProductPhotoDialog.tsx';

beforeAll(async () => {
  await initI18n();
  await loadArea('office', 'en');
});
afterEach(cleanup);

describe('ProductPhotoDialog', () => {
  it('renders nothing while closed', () => {
    render(
      <ProductPhotoDialog
        open={false}
        onOpenChange={() => undefined}
        name="Phone"
        imageKey="products/p1/x.webp"
        color={null}
      />,
    );
    expect(screen.queryByTestId('product-photo-view')).toBeNull();
  });

  it('calls onEdit and falls back to the monogram when the image fails', () => {
    const onEdit = vi.fn();
    render(
      <ProductPhotoDialog
        open
        onOpenChange={() => undefined}
        name="Phone"
        imageKey="products/p1/x.webp"
        color={null}
        onEdit={onEdit}
      />,
    );
    fireEvent.error(screen.getByTestId('product-photo-view'));
    expect(screen.getByTestId('photo-fallback').textContent).toContain('Phone');
    fireEvent.click(screen.getByRole('button', { name: 'Change photo' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });
});
