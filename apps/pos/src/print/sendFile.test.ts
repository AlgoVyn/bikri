import { beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadBlob } from '../lib/download.ts';
import { deliverFile, sendResultMessage } from './sendFile.ts';
import { shareImage } from './shareImage.ts';
import { navigateShareWindow } from './shareWindow.ts';

vi.mock('../lib/download.ts', () => ({ downloadBlob: vi.fn() }));
vi.mock('./shareImage.ts', () => ({ shareImage: vi.fn() }));
vi.mock('./shareWindow.ts', () => ({
  closeShareWindow: vi.fn(),
  navigateShareWindow: vi.fn(() => true),
  openShareWindow: vi.fn(() => null),
}));

const blob = new Blob(['x'], { type: 'application/pdf' });
const base = {
  blob,
  filename: 'statement-A/B.pdf',
  title: 'Statement',
  phone: '+923001234567',
  win: {} as Window,
};

describe('deliverFile', () => {
  beforeEach(() => {
    vi.mocked(downloadBlob).mockClear();
    vi.mocked(shareImage).mockReset();
    vi.mocked(navigateShareWindow).mockReset();
    vi.mocked(navigateShareWindow).mockReturnValue(true);
  });

  it('sanitizes the filename on download and WhatsApp', async () => {
    await deliverFile({ ...base, delivery: 'download' });
    expect(downloadBlob).toHaveBeenLastCalledWith('statement-A-B.pdf', blob);

    await deliverFile({ ...base, delivery: 'whatsapp' });
    expect(downloadBlob).toHaveBeenLastCalledWith('statement-A-B.pdf', blob);
    expect(navigateShareWindow).toHaveBeenCalledWith(
      base.win,
      'https://wa.me/923001234567',
    );
  });

  it('reports a blocked WhatsApp window as a failure', async () => {
    vi.mocked(navigateShareWindow).mockReturnValue(false);
    await expect(
      deliverFile({ ...base, delivery: 'whatsapp' }),
    ).rejects.toThrow('share blocked');
  });

  it('treats a dismissed share sheet as a cancel and maps results', async () => {
    vi.mocked(shareImage).mockRejectedValue(
      Object.assign(new Error('dismissed'), { name: 'AbortError' }),
    );
    await expect(
      deliverFile({ ...base, delivery: 'share', win: null }),
    ).resolves.toBe('cancelled');

    vi.mocked(shareImage).mockResolvedValue('shared');
    await expect(
      deliverFile({ ...base, delivery: 'share', win: null }),
    ).resolves.toBe('shared');
    expect(shareImage).toHaveBeenCalledWith(expect.any(File), {
      title: 'Statement',
    });

    expect(sendResultMessage('cancelled')).toBeNull();
    expect(sendResultMessage('whatsapp')).toBe('ui.send_attach');
    expect(sendResultMessage('shared')).toBe('ui.send_shared');
    expect(sendResultMessage('downloaded')).toBe('ui.send_saved');
  });
});
