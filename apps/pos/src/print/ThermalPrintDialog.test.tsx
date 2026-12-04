import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useThermalPrintAction } from './ThermalPrintDialog.tsx';

function Harness({
  onPrint,
  onError,
  onClose,
}: {
  onPrint: () => Promise<void>;
  onError: (message: string) => void;
  onClose: () => void;
}) {
  const action = useThermalPrintAction({
    build: async () => new Blob(['receipt'], { type: 'image/png' }),
    onPrint,
    onError,
    onClose,
    title: 'Receipt preview',
  });
  if (!action.open && !action.printing) {
    return (
      <button type="button" onClick={() => void action.start()}>
        Start
      </button>
    );
  }
  return action.dialog;
}

describe('useThermalPrintAction', () => {
  it('ignores the late print result after the preview was closed', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onPrint = vi.fn(() => pending);
    const onError = vi.fn();
    const onClose = vi.fn();
    render(<Harness onPrint={onPrint} onError={onError} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() =>
      expect(screen.getByTestId('thermal-preview')).not.toBeNull(),
    );
    fireEvent.click(screen.getByTestId('thermal-preview-print'));
    fireEvent.click(screen.getByRole('button', { name: 'common.close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(onPrint).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
