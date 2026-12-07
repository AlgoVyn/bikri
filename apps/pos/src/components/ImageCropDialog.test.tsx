import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '../i18n/i18n.ts';
import { ImageCropDialog } from './ImageCropDialog.tsx';

function mockImageRect(img: HTMLElement) {
  Object.defineProperty(img, 'naturalWidth', {
    configurable: true,
    value: 400,
  });
  Object.defineProperty(img, 'naturalHeight', {
    configurable: true,
    value: 400,
  });
  img.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      width: 400,
      height: 400,
      right: 400,
      bottom: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
  HTMLElement.prototype.releasePointerCapture = vi.fn();
}

let urlCounter = 0;

beforeEach(async () => {
  await initI18n('en');
  urlCounter = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(
    () => `blob:crop-test-${++urlCounter}`,
  );
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ImageCropDialog', () => {
  it('clears stale drag state when closed mid-drag and ignores non-primary buttons', () => {
    const file1 = new File(['a'], 'one.png', { type: 'image/png' });
    const file2 = new File(['b'], 'two.png', { type: 'image/png' });
    const onConfirm = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <ImageCropDialog
        open
        file={file1}
        kind="logo"
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    const img1 = screen.getByAltText('Logo image to crop');
    mockImageRect(img1);
    fireEvent.load(img1);

    const cropButton1 = img1.closest('button')!;
    // Secondary mouse button (right click) must not start a drag.
    fireEvent.pointerDown(cropButton1, {
      pointerId: 1,
      pointerType: 'mouse',
      button: 2,
      isPrimary: true,
      clientX: 40,
      clientY: 40,
    });
    fireEvent.pointerMove(cropButton1, {
      pointerId: 1,
      clientX: 200,
      clientY: 200,
    });
    expect(screen.getByTestId('crop-size').textContent).toBe('400 × 400 px');

    // Start primary drag and close without pointerup (like pressing Escape).
    fireEvent.pointerDown(cropButton1, {
      pointerId: 2,
      pointerType: 'mouse',
      button: 0,
      isPrimary: true,
      clientX: 40,
      clientY: 40,
    });
    rerender(
      <ImageCropDialog
        open={false}
        file={null}
        kind="logo"
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );

    rerender(
      <ImageCropDialog
        open
        file={file2}
        kind="logo"
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    const img2 = screen.getByAltText('Logo image to crop');
    mockImageRect(img2);
    fireEvent.load(img2);
    const cropButton2 = img2.closest('button')!;
    fireEvent.pointerMove(cropButton2, {
      pointerId: 2,
      clientX: 200,
      clientY: 200,
    });
    expect(screen.getByTestId('crop-size').textContent).toBe('400 × 400 px');
  });

  it('shows decode error, supports reset, and revokes the URL on cancel', () => {
    const file = new File(['bad'], 'bad.png', { type: 'image/png' });
    const onConfirm = vi.fn();
    const onClose = vi.fn();

    const { unmount } = render(
      <ImageCropDialog
        open
        file={file}
        kind="photo"
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    const img = screen.getByAltText('Product photo to crop');
    mockImageRect(img);
    fireEvent.load(img);
    const cropButton = img.closest('button')!;
    fireEvent.keyDown(cropButton, { key: 'ArrowRight', shiftKey: true });
    fireEvent.click(
      screen.getByRole('button', { name: 'Select largest square' }),
    );
    expect(screen.getByTestId('crop-size').textContent).toBe('400 × 400 px');

    fireEvent.error(img);
    expect(
      screen.getByRole('alert').textContent?.trim().length,
    ).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:crop-test-1');
  });
});
