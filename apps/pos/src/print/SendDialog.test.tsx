import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SendDialog } from './SendDialog.tsx';

function setup(over: Partial<Parameters<typeof SendDialog>[0]> = {}) {
  const onSend = vi.fn();
  const onClose = vi.fn();
  render(
    <SendDialog
      open
      onClose={onClose}
      title="Share"
      options={[
        { id: 'receipt', label: 'Receipt' },
        { id: 'a4', label: 'A4 invoice' },
      ]}
      selected="a4"
      onSelect={() => undefined}
      phone="03001234567"
      busy={false}
      onSend={onSend}
      {...over}
    />,
  );
  return { onSend, onClose };
}

describe('SendDialog', () => {
  it('uses WhatsApp for a usable number and offers Download', () => {
    const { onSend } = setup({ phone: '+923001234567' });
    fireEvent.click(screen.getByRole('button', { name: 'ui.send_whatsapp' }));
    expect(onSend).toHaveBeenCalledWith('whatsapp');
    fireEvent.click(screen.getByRole('button', { name: 'ui.send_download' }));
    expect(onSend).toHaveBeenCalledWith('download');
  });

  it('falls back to the share sheet when the number is a landline or malformed', () => {
    const { onSend } = setup({ phone: '111-222' });
    expect(screen.getByText('ui.send_no_phone')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'ui.send_share' }));
    expect(onSend).toHaveBeenCalledWith('share');
  });

  it('blocks close and actions while a send is in flight', () => {
    const { onSend, onClose } = setup({ busy: true });
    const cancel = screen.getByRole('button', { name: 'common.cancel' });
    const primary = screen.getByRole('button', { name: 'ui.send_whatsapp' });
    expect(cancel.hasAttribute('disabled')).toBe(true);
    expect(primary.hasAttribute('disabled')).toBe(true);
    fireEvent.click(cancel);
    fireEvent.click(primary);
    fireEvent.keyDown(document, { key: 'Escape' });
    const closeBtn = screen.queryByRole('button', { name: 'common.close' });
    if (closeBtn) fireEvent.click(closeBtn);
    expect(onClose).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('offers only WhatsApp for a text-only reminder with no phone', () => {
    setup({
      phone: null,
      options: [{ id: 'reminder', label: 'Reminder', textOnly: true }],
      selected: 'reminder',
    });
    expect(
      screen.queryByRole('button', { name: 'ui.send_download' }),
    ).toBeNull();
    expect(
      screen
        .getByRole('button', { name: 'ui.send_whatsapp' })
        .hasAttribute('disabled'),
    ).toBe(true);
  });
});
