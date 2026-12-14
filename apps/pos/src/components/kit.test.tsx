import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '../i18n/i18n.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { DateField } from './DateField.tsx';
import { EmptyState } from './EmptyState.tsx';
import { ExportMenu } from './ExportMenu.tsx';
import { KeyBadge } from './KeyBadge.tsx';
import { filterMoneyDraft, MoneyInput } from './MoneyInput.tsx';
import { MoneyText } from './MoneyText.tsx';
import { OverrideDialog } from './OverrideDialog.tsx';
import { PastDatePicker } from './PastDatePicker.tsx';
import { PhoneInput } from './PhoneInput.tsx';
import { QtyInput } from './QtyInput.tsx';
import { isRapidBarcode, SearchBox } from './SearchBox.tsx';
import { ToastProvider, useToast } from './Toast.tsx';

function QtyHarness() {
  const [value, setValue] = useState<number | null>(0);
  return (
    <QtyInput label="Quantity" unit="pc" value={value} onChange={setValue} />
  );
}

function QtyCommitHarness() {
  const [value, setValue] = useState<number | null>(2000);
  const [calls, setCalls] = useState(0);
  return (
    <div>
      <QtyInput
        label="Cart quantity"
        unit="pc"
        value={value}
        commitOnBlur
        onChange={(next) => {
          setCalls((count) => count + 1);
          setValue(next);
        }}
      />
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setValue(3000)}
      >
        External
      </button>
      <output data-testid="qty-value">{String(value)}</output>
      <output data-testid="qty-calls">{calls}</output>
    </div>
  );
}

function MoneyHarness() {
  const [value, setValue] = useState<number | null>(5400000);
  return <MoneyInput label="Amount" value={value} onChange={setValue} />;
}

function PhoneHarness() {
  const [value, setValue] = useState('');
  return (
    <PhoneInput
      label="Phone"
      value={value}
      onChange={(next) => {
        setValue(next ?? '');
      }}
    />
  );
}

function PhoneValidityHarness() {
  const [value, setValue] = useState('+923001234567');
  const [valid, setValid] = useState(true);
  return (
    <div>
      <PhoneInput
        label="Phone"
        value={value}
        onChange={(next) => setValue(next ?? '')}
        onValidityChange={setValid}
      />
      <output data-testid="phone-value">{value}</output>
      <output data-testid="phone-valid">{String(valid)}</output>
    </div>
  );
}

function PastDateHarness() {
  const [value, setValue] = useState('2026-10-27');
  return (
    <PastDatePicker
      label="Sale date"
      value={value}
      today="2026-10-27"
      onChange={setValue}
    />
  );
}

function ToastHarness({ onAction }: { onAction?: (label: string) => void }) {
  const { push } = useToast();
  return (
    <div>
      <button
        type="button"
        onClick={() => {
          push('Saved.');
        }}
      >
        info
      </button>
      <button
        type="button"
        onClick={() => {
          push('Broken.', 'error');
        }}
      >
        error
      </button>
      <button
        type="button"
        onClick={() => {
          push('One');
        }}
      >
        one
      </button>
      <button
        type="button"
        onClick={() => {
          push('Two');
        }}
      >
        two
      </button>
      <button
        type="button"
        onClick={() => {
          push('Three');
        }}
      >
        three
      </button>
      <button
        type="button"
        onClick={() => {
          push('Four');
        }}
      >
        four
      </button>
      {(['7812185234621', '7812185234622', '7812185234623'] as const).map(
        (code) => (
          <button
            key={code}
            type="button"
            onClick={() => {
              push(`Missing ${code}`, 'error', [
                {
                  label: `Quick ${code}`,
                  onClick: () => onAction?.(code),
                },
              ]);
            }}
          >
            {`scan-${code}`}
          </button>
        ),
      )}
    </div>
  );
}

beforeEach(async () => {
  await initI18n('en');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('money and quantity fields', () => {
  it('normalises digits and keeps at most 2 decimals', () => {
    expect(filterMoneyDraft('۴۳٫۵', false)).toBe('43.5');
    expect(filterMoneyDraft('1,234.567', false)).toBe('1234.56');
    expect(filterMoneyDraft('\u2212500', true)).toBe('-500');
  });

  it('stores paisa from the money field', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<MoneyInput label="Amount" value={null} onChange={onChange} />);
    await user.type(screen.getByLabelText('Amount'), '43.5');
    expect(onChange).toHaveBeenLastCalledWith(4350);
  });

  it('groups digits when unfocused and ungroups them while editing', async () => {
    const user = userEvent.setup();
    render(<MoneyHarness />);
    const input = screen.getByLabelText('Amount') as HTMLInputElement;
    expect(input.value).toBe('54,000');
    await user.click(input);
    expect(input.value).toBe('54,000');
    await user.clear(input);
    await user.type(input, '55000');
    expect(input.value).toBe('55000');
    fireEvent.blur(input);
    expect(input.value).toBe('55,000');
  });

  it('steps quantity in whole units', async () => {
    const user = userEvent.setup();
    render(<QtyHarness />);
    await user.click(screen.getByRole('button', { name: 'Increase quantity' }));
    expect((screen.getByLabelText('Quantity') as HTMLInputElement).value).toBe(
      '1',
    );
    await user.click(screen.getByRole('button', { name: 'Decrease quantity' }));
    expect((screen.getByLabelText('Quantity') as HTMLInputElement).value).toBe(
      '0',
    );
  });

  it('does not revert a cart quantity changed externally while the field was dirty', async () => {
    const user = userEvent.setup();
    render(<QtyCommitHarness />);
    const input = screen.getByLabelText('Cart quantity') as HTMLInputElement;
    await user.click(input);
    await user.clear(input);
    await user.type(input, '2');
    // The 200 ms commit wrote 2 to the parent while the draft stayed "2".
    await waitFor(() =>
      expect(screen.getByTestId('qty-value').textContent).toBe('2000'),
    );
    // A scan adds a third piece without moving focus out of the field.
    await user.click(screen.getByRole('button', { name: 'External' }));
    await waitFor(() => expect(input.value).toBe('3'));
    fireEvent.blur(input);
    expect(screen.getByTestId('qty-value').textContent).toBe('3000');
  });

  it('commits a typed quantity on blur once', async () => {
    const user = userEvent.setup();
    render(<QtyCommitHarness />);
    const input = screen.getByLabelText('Cart quantity') as HTMLInputElement;
    await user.click(input);
    await user.clear(input);
    await user.type(input, '5');
    fireEvent.blur(input);
    expect(screen.getByTestId('qty-value').textContent).toBe('5000');
    expect(screen.getByTestId('qty-calls').textContent).toBe('1');
  });

  it('keeps an invalid draft and shows the error on blur (UI-M1)', async () => {
    const user = userEvent.setup();
    render(<QtyHarness />);
    const input = screen.getByLabelText('Quantity') as HTMLInputElement;
    await user.clear(input);
    await user.type(input, '1.5');
    fireEvent.blur(input);
    expect(input.value).toBe('1.5');
    expect(screen.getByText('Enter a valid quantity.')).toBeTruthy();
  });

  it('keeps money LTR inside bdi', () => {
    render(<MoneyText paisa={-50000} />);
    const node = screen.getByText(
      (_content, element) =>
        element?.tagName === 'BDI' && element.textContent === '−Rs 500',
    );
    expect(node.tagName).toBe('BDI');
    expect(node.getAttribute('dir')).toBe('ltr');
  });

  it('enforces a 12 px floor on fitted money text', () => {
    render(<MoneyText fit paisa={1_123_456_789} />);
    const node = screen.getByText(
      (_content, element) =>
        element?.tagName === 'BDI' &&
        element.textContent === 'Rs 11,234,567.89',
    );
    expect(node.style.fontSize).toMatch(/^min\(1em, max\(12px, /u);
  });
});

describe('past date picker', () => {
  it('selects a past day, goes back months, and only disables future days', async () => {
    const user = userEvent.setup();
    render(<PastDateHarness />);
    expect(
      screen.getByTestId('backdate-selected-date').getAttribute('data-date'),
    ).toBe('2026-10-27');
    await user.click(screen.getByTestId('backdate-prev-month'));
    await user.click(screen.getByTestId('backdate-day-2026-09-15'));
    expect(
      screen.getByTestId('backdate-selected-date').getAttribute('data-date'),
    ).toBe('2026-09-15');
    await user.click(screen.getByTestId('backdate-next-month'));
    expect(
      (screen.getByTestId('backdate-day-2026-10-28') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

describe('date field', () => {
  it('opens the native picker from anywhere in the field', () => {
    const showPicker = vi.fn();
    Object.defineProperty(HTMLInputElement.prototype, 'showPicker', {
      configurable: true,
      value: showPicker,
    });
    render(<DateField label="Date" value="2026-11-13" onChange={() => {}} />);
    fireEvent.click(screen.getByLabelText('Date'));
    expect(showPicker).toHaveBeenCalledOnce();
  });
});

describe('phone and search', () => {
  it('formats a mobile number and offers WhatsApp', async () => {
    const user = userEvent.setup();
    render(<PhoneHarness />);
    const field = screen.getByLabelText('Phone');
    await user.type(field, '03001234567');
    fireEvent.blur(field);
    expect((field as HTMLInputElement).value).toBe('0300 1234567');
    expect(
      screen.getByRole('link', { name: 'WhatsApp' }).getAttribute('href'),
    ).toBe('https://wa.me/923001234567');
  });

  it('shows the phone error for junk', async () => {
    const user = userEvent.setup();
    render(<PhoneInput label="Phone" value="" onChange={() => {}} />);
    const field = screen.getByLabelText('Phone');
    await user.type(field, '12');
    fireEvent.blur(field);
    expect(
      screen.getByText('Enter a valid Pakistan phone number.'),
    ).toBeTruthy();
  });

  it('keeps the last valid phone and flags the form while the text is unparseable', async () => {
    render(<PhoneValidityHarness />);
    const field = screen.getByLabelText('Phone') as HTMLInputElement;
    // Replacing the text in one event, like selecting all and typing a typo: the
    // invalid value must not be committed as an empty phone (UI-M6).
    fireEvent.change(field, { target: { value: '12' } });
    fireEvent.blur(field);
    expect(field.value).toBe('12');
    expect(screen.getByTestId('phone-value').textContent).toBe('+923001234567');
    expect(screen.getByTestId('phone-valid').textContent).toBe('false');
    expect(
      screen.getByText('Enter a valid Pakistan phone number.'),
    ).toBeTruthy();
  });

  it('treats a fast Enter as a barcode and a slow Enter as search', () => {
    expect(isRapidBarcode([0, 10, 20, 29], 39, '12345')).toBe(true);
    expect(isRapidBarcode([0, 40], 80, '12345')).toBe(false);
    const onSearch = vi.fn();
    const onBarcode = vi.fn();
    let now = 0;
    render(
      <SearchBox
        label="Search"
        value="12345"
        clock={() => now}
        onChange={() => {}}
        onSearch={onSearch}
        onBarcode={onBarcode}
      />,
    );
    const field = screen.getByRole('searchbox');
    for (const key of ['1', '2', '3', '4', '5']) {
      now += 10;
      fireEvent.keyDown(field, { key });
    }
    now += 10;
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onBarcode).toHaveBeenCalledWith('12345');
    expect(onSearch).not.toHaveBeenCalled();
  });
});

describe('dialogs, export, toast, and key hints', () => {
  it('confirms only when Enter is pressed on the danger button', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog open onOpenChange={onOpenChange} onConfirm={onConfirm} />,
    );
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(document.activeElement).toBe(cancel);
    await user.keyboard('{Enter}');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();
    screen.getByRole('button', { name: 'Delete' }).focus();
    await user.keyboard('{Enter}');
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('cancels a confirm dialog with Escape', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog open onOpenChange={onOpenChange} onConfirm={() => {}} />,
    );
    await user.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('asks for a PIN and only closes when verify accepts it', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const verify = vi.fn<(pin: string) => Promise<boolean>>();
    verify.mockResolvedValueOnce(false);
    verify.mockResolvedValueOnce(true);
    render(<OverrideDialog open onOpenChange={onOpenChange} verify={verify} />);
    const pin = screen.getByLabelText('Manager PIN');
    await user.type(pin, '12');
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getByText('Enter the PIN.')).toBeTruthy();
    await user.clear(pin);
    await user.type(pin, '1234');
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(verify).toHaveBeenCalledWith('1234', expect.any(String));
    expect(await screen.findByText('PIN not accepted.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('runs export actions', async () => {
    const user = userEvent.setup();
    const onCsv = vi.fn();
    const onPdf = vi.fn();
    const onShare = vi.fn();
    render(<ExportMenu onCsv={onCsv} onPdf={onPdf} onShare={onShare} />);
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await user.click(screen.getByRole('menuitem', { name: 'CSV' }));
    expect(onCsv).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await user.click(screen.getByRole('menuitem', { name: 'PDF' }));
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await user.click(screen.getByRole('menuitem', { name: 'Share' }));
    expect(onPdf).toHaveBeenCalledOnce();
    expect(onShare).toHaveBeenCalledOnce();
  });

  it('dismisses info toasts after 4 seconds and keeps errors', async () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <ToastHarness />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'info' }));
    expect(screen.getByRole('status').textContent).toContain('Saved.');
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'error' }));
    await vi.advanceTimersByTimeAsync(8000);
    expect(screen.getByRole('alert').textContent).toContain('Broken.');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
    for (const name of ['one', 'two', 'three', 'four']) {
      fireEvent.click(screen.getByRole('button', { name }));
    }
    const statuses = screen.getAllByRole('status');
    expect(statuses).toHaveLength(3);
    expect(screen.queryByText('One')).toBeNull();
    expect(screen.getByText('Four')).toBeTruthy();
  });

  it('collapses stacked persistent error alerts and expands prior actions on demand', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <ToastProvider>
        <ToastHarness onAction={onAction} />
      </ToastProvider>,
    );
    await user.click(
      screen.getByRole('button', { name: 'scan-7812185234621' }),
    );
    await user.click(
      screen.getByRole('button', { name: 'scan-7812185234622' }),
    );
    await user.click(
      screen.getByRole('button', { name: 'scan-7812185234623' }),
    );

    // Only the newest alert is shown initially, with +2 more.
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByText('Missing 7812185234623')).toBeTruthy();
    expect(screen.queryByText('Missing 7812185234621')).toBeNull();
    expect(screen.queryByText('Missing 7812185234622')).toBeNull();

    const more = screen.getByRole('button', { name: '+2 more' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    await user.click(more);

    expect(screen.getAllByRole('alert')).toHaveLength(3);
    expect(screen.getByText('Missing 7812185234621')).toBeTruthy();
    expect(screen.getByText('Missing 7812185234622')).toBeTruthy();
    expect(screen.getByText('Missing 7812185234623')).toBeTruthy();

    const less = screen.getByRole('button', { name: 'Show less' });
    expect(less.getAttribute('aria-expanded')).toBe('true');
    await user.click(less);

    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByText('Missing 7812185234623')).toBeTruthy();

    // Dismissing the newest surfaces the previous alert with updated count.
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByText('Missing 7812185234622')).toBeTruthy();
    expect(screen.getByRole('button', { name: '+1 more' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '+1 more' }));
    await user.click(
      screen.getByRole('button', { name: 'Quick 7812185234621' }),
    );
    expect(onAction).toHaveBeenCalledWith('7812185234621');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByText('Missing 7812185234622')).toBeTruthy();
  });

  it('hides key hints on a coarse pointer until a keyboard is used', () => {
    const query = {
      matches: true,
      media: '(pointer: coarse)',
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
    };
    vi.stubGlobal('matchMedia', () => query);
    const { rerender } = render(<KeyBadge keys="Ctrl+Shift+1" />);
    expect(screen.queryByText('Ctrl+Shift+1')).toBeNull();
    fireEvent.keyDown(window, { key: 'a' });
    rerender(<KeyBadge keys="Ctrl+Shift+1" />);
    expect(screen.getByText('Ctrl+Shift+1')).toBeTruthy();
  });

  it('renders an empty state action', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <EmptyState
        message="Nothing here yet."
        actionLabel="Add"
        onAction={onAction}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(onAction).toHaveBeenCalledOnce();
  });
});
