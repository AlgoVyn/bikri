import * as Dialog from '@radix-ui/react-dialog';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ClockIcon,
  CloseIcon,
  ExpensesIcon,
  EyeIcon,
  EyeOffIcon,
  LockIcon,
  PrinterIcon,
  ProductsIcon,
  ReportsIcon,
  SalesIcon,
  SearchIcon,
  SellIcon,
  SettingsIcon,
  SuppliersIcon,
  UdhaarIcon,
  UsersIcon,
} from '../components/icons.tsx';
import { KeyBadge } from '../components/KeyBadge.tsx';
import { MoneyText } from '../components/MoneyText.tsx';
import { useToast } from '../components/Toast.tsx';
import { getDb } from '../data/db.ts';
import { safeDbQuery } from '../data/safeDb.ts';
import { type SearchHit, searchAll } from '../data/search.ts';
import { useBusinessDates } from '../data/useBusinessDates.ts';
import { useShopTimeZone } from '../data/useShopTimeZone.ts';
import { composing, dialogOpen, ignoresHotkey } from '../lib/hotkeys.ts';
import { useCurrentStaff } from '../state/currentStaff.ts';
import { useReadOnly } from '../state/readOnly.ts';
import { seesAllDates } from '../state/reportScope.ts';
import { useSession } from '../state/session.ts';
import { loadDevicePrefs, togglePrivacyMode } from './devicePrefs.ts';

const RECENT_KEY = 'bikri.recent_commands';

function readRecent(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(raw)
      ? raw
          .filter((item): item is string => typeof item === 'string')
          .slice(0, 3)
      : [];
  } catch {
    return [];
  }
}

type Command = {
  id: string;
  label: string;
  hint?: string;
  keys?: string;
  icon?: ReactNode;
  run: () => void;
};

type PaletteItem =
  | { kind: 'command'; command: Command }
  | { kind: 'hit'; hit: SearchHit };

const SEARCH_KINDS = ['product', 'customer', 'bill'] as const;
const itemKey = (item: PaletteItem) =>
  item.kind === 'command'
    ? `command-${item.command.id}`
    : `hit-${item.hit.kind}-${item.hit.id}`;

/** One search palette for records and actions; `?` opens the shortcut sheet (docs/08 §6). */
export function CommandPalette({
  autoOpen,
  onMounted,
}: {
  /** The gate mounts the palette on the first hotkey; start already open. */
  autoOpen?: 'commands' | 'shortcuts';
  /** Lets the gate hand the hotkey listeners over to this mounted palette. */
  onMounted?: () => void;
} = {}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const toast = useToast();
  const { can, role, support, branchId } = useCurrentStaff();
  const readOnly = useReadOnly();
  const lock = useSession((state) => state.lock);
  const [open, setOpen] = useState(autoOpen !== undefined);
  const [mode, setMode] = useState<'commands' | 'shortcuts'>(
    autoOpen ?? 'commands',
  );
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [recentIds, setRecentIds] = useState<string[]>(readRecent);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    onMounted?.();
  }, [onMounted]);
  const privacyEnabled =
    useLiveQuery(
      () =>
        safeDbQuery(
          async () => (await loadDevicePrefs(getDb())).privacyMode,
          false,
        ),
      [],
      false,
    ) ?? false;
  const timeZone = useShopTimeZone();
  const { today } = useBusinessDates(timeZone);
  const allDates = seesAllDates(role, support, can('report.view'));
  const [debouncedQuery, setDebouncedQuery] = useState(query);
  useEffect(() => {
    const trimmed = query.trim();
    if (!open || mode !== 'commands' || !trimmed) {
      setDebouncedQuery(query);
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(query), 100);
    return () => clearTimeout(timer);
  }, [query, open, mode]);

  const searchResult = useLiveQuery(
    () =>
      safeDbQuery(
        async () => {
          if (!open || mode !== 'commands' || !debouncedQuery.trim())
            return { query: debouncedQuery, hits: [] as SearchHit[] };
          const hits = await searchAll(getDb(), debouncedQuery, {
            allDates,
            today,
            branchId: allDates ? null : branchId,
            includeCustomers: can('payment.receive'),
          });
          return { query: debouncedQuery, hits };
        },
        { query: debouncedQuery, hits: [] as SearchHit[] },
      ),
    [debouncedQuery, allDates, branchId, today, can, mode, open],
  );
  const currentQuery = query.trim();
  // Results belong to the query they were computed for. While the debounced search for a
  // new query is pending, ignore the previous query's hits so Enter/arrows cannot open
  // a stale product/customer/bill.
  const resultQuery = searchResult?.query.trim() ?? '';
  const searchHits =
    currentQuery === '' || resultQuery !== currentQuery
      ? []
      : (searchResult?.hits ?? []);

  const commands = useMemo<Command[]>(() => {
    const go = (to: string) => () => {
      setOpen(false);
      void navigate({ to });
    };
    const items: Command[] = [
      {
        id: 'sell',
        label: t('home.new_sale'),
        hint: t('nav.sell'),
        keys: 'N',
        icon: <SellIcon />,
        run: go('/sell'),
      },
      {
        id: 'products',
        label: t('nav.products'),
        hint: t('home.desc_products'),
        keys: 'Ctrl+Shift+3',
        icon: <ProductsIcon />,
        run: go('/products'),
      },
      {
        id: 'sales',
        label: t('nav.sales'),
        hint: t('home.desc_sales'),
        keys: 'Ctrl+Shift+4',
        icon: <SalesIcon />,
        run: go('/sales'),
      },
      {
        id: 'udhaar',
        label: t('nav.udhaar'),
        hint: t('home.desc_udhaar'),
        keys: 'Ctrl+Shift+5',
        icon: <UdhaarIcon />,
        run: go('/udhaar'),
      },
      {
        id: 'suppliers',
        label: t('nav.suppliers'),
        hint: t('home.desc_suppliers'),
        keys: 'Ctrl+Shift+6',
        icon: <SuppliersIcon />,
        run: go('/suppliers'),
      },
      {
        id: 'expenses',
        label: t('nav.expenses'),
        hint: t('home.desc_expenses'),
        keys: 'Ctrl+Shift+7',
        icon: <ExpensesIcon />,
        run: go('/expenses'),
      },
      {
        id: 'reports',
        label: t('nav.reports'),
        hint: t('home.desc_reports'),
        keys: 'Ctrl+Shift+8',
        icon: <ReportsIcon />,
        run: go('/reports'),
      },
      {
        id: 'day-close',
        label: t('home.day_close'),
        hint: t('home.desc_day_close'),
        keys: 'D',
        icon: <ClockIcon />,
        run: go('/day-close'),
      },
      {
        id: 'settings',
        label: t('nav.settings'),
        hint: t('home.desc_settings'),
        keys: 'Ctrl+Shift+9',
        icon: <SettingsIcon />,
        run: go('/settings'),
      },
      {
        id: 'printer',
        label: t('printer.title'),
        hint: t('shell.commands_printer_hint'),
        icon: <PrinterIcon />,
        run: go('/settings/printer'),
      },
      {
        id: 'cashiers',
        label: t('shell.commands_cashiers'),
        hint: t('shell.commands_cashiers_hint'),
        icon: <UsersIcon />,
        run: go('/settings/cashiers'),
      },
      {
        id: 'privacy',
        label: privacyEnabled ? t('privacy.show') : t('privacy.hide'),
        hint: t('privacy.command_hint'),
        keys: 'Ctrl+Shift+H',
        icon: privacyEnabled ? <EyeOffIcon /> : <EyeIcon />,
        run: () => {
          setOpen(false);
          void togglePrivacyMode(getDb())
            .then((next) =>
              toast.push(
                t(
                  next
                    ? pathname.startsWith('/sell')
                      ? 'privacy.hidden_toast_selling'
                      : 'privacy.hidden_toast'
                    : 'privacy.visible_toast',
                ),
              ),
            )
            .catch(() => toast.push(t('errors.generic'), 'error'));
        },
      },
      {
        id: 'lock',
        label: t('shell.lock'),
        hint: t('shell.staff_menu'),
        keys: 'Ctrl+L',
        icon: <LockIcon />,
        run: () => {
          setOpen(false);
          lock();
        },
      },
    ];
    return items.filter((item) => {
      // Match the rail: read-only keeps the readable screens and hides only the
      // write-only ones (starting a sale, closing the day).
      if (readOnly && ['sell', 'day-close'].includes(item.id)) return false;
      if (item.id === 'sell') return can('sale.create');
      if (item.id === 'udhaar') return can('payment.receive');
      if (item.id === 'suppliers')
        return can('purchase.create') || can('party.edit');
      if (item.id === 'expenses') return can('expense.create');
      if (item.id === 'reports') return can('report.view');
      if (item.id === 'day-close') return can('dayclose.create');
      if (item.id === 'cashiers') return can('settings.staff');
      return true;
    });
  }, [can, lock, navigate, pathname, privacyEnabled, readOnly, t, toast]);

  const filteredCommands = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((command) =>
      `${command.label} ${command.hint ?? ''}`.toLowerCase().includes(q),
    );
  }, [commands, query]);

  const recentCommands = useMemo(() => {
    const byId = new Map(commands.map((command) => [command.id, command]));
    return recentIds
      .map((id) => byId.get(id))
      .filter((command): command is Command => command !== undefined);
  }, [commands, recentIds]);

  const ordered = useMemo(() => {
    if (query.trim() !== '') return filteredCommands;
    const recent = new Set(recentCommands.map((command) => command.id));
    return [
      ...recentCommands,
      ...commands.filter((command) => !recent.has(command.id)),
    ];
  }, [commands, filteredCommands, query, recentCommands]);

  const orderedHits = useMemo(
    () =>
      SEARCH_KINDS.flatMap((kind) =>
        searchHits.filter((hit) => hit.kind === kind),
      ),
    [searchHits],
  );

  const items = useMemo<PaletteItem[]>(() => {
    if (query.trim() === '')
      return ordered.map((command) => ({ kind: 'command', command }));
    return [
      ...orderedHits.map((hit) => ({ kind: 'hit' as const, hit })),
      ...filteredCommands.map((command) => ({
        kind: 'command' as const,
        command,
      })),
    ];
  }, [filteredCommands, ordered, orderedHits, query]);

  const itemIndexes = useMemo(
    () => new Map(items.map((item, index) => [itemKey(item), index])),
    [items],
  );
  const indexOf = (item: PaletteItem) => itemIndexes.get(itemKey(item)) ?? 0;
  const activeIndex =
    items.length === 0 ? -1 : Math.min(active, items.length - 1);
  const itemDomId = (item: PaletteItem) => `${listId}-${itemKey(item)}`;

  const go = (hit: SearchHit) => {
    setOpen(false);
    setQuery('');
    setActive(0);
    if (hit.kind === 'product')
      void navigate({ to: '/products/$id', params: { id: hit.id } });
    else if (hit.kind === 'customer')
      void navigate({
        to: '/udhaar/$customerId',
        params: { customerId: hit.id },
      });
    else void navigate({ to: '/sales/$id', params: { id: hit.id } });
  };

  const remember = (id: string) => {
    setRecentIds((current) => {
      const next = [id, ...current.filter((item) => item !== id)].slice(0, 3);
      try {
        localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      } catch {
        // Storage may be disabled; this session still remembers.
      }
      return next;
    });
  };

  const runItem = (item: PaletteItem) => {
    if (item.kind === 'hit') {
      if ((searchResult?.query.trim() ?? '') !== query.trim()) return;
      go(item.hit);
      return;
    }
    remember(item.command.id);
    item.command.run();
  };

  useEffect(() => {
    const openSearch = () => {
      setMode('commands');
      setQuery('');
      setActive(0);
      setOpen(true);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || composing(event)) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === 'k' &&
        !dialogOpen()
      ) {
        event.preventDefault();
        openSearch();
        return;
      }
      if (
        event.key === '/' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !dialogOpen() &&
        !ignoresHotkey(event.target)
      ) {
        event.preventDefault();
        openSearch();
        return;
      }
      if (event.key === '?' && !dialogOpen() && !ignoresHotkey(event.target)) {
        event.preventDefault();
        setMode('shortcuts');
        setActive(0);
        setOpen(true);
      }
    };
    const openShortcuts = () => {
      setMode('shortcuts');
      setActive(0);
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('bikri:commands', openSearch);
    window.addEventListener('bikri:shortcuts', openShortcuts);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('bikri:commands', openSearch);
      window.removeEventListener('bikri:shortcuts', openShortcuts);
    };
  }, []);

  useEffect(() => {
    if (open && mode === 'commands') inputRef.current?.focus();
  }, [open, mode]);

  useEffect(() => {
    if (!open || mode !== 'commands' || activeIndex < 0) return;
    const item = items[activeIndex];
    if (item) {
      document
        .getElementById(`${listId}-${itemKey(item)}`)
        ?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [activeIndex, items, listId, mode, open]);

  const option = (command: Command, index: number) => (
    <button
      key={itemKey({ kind: 'command', command })}
      id={itemDomId({ kind: 'command', command })}
      type="button"
      role="option"
      aria-selected={index === activeIndex}
      onMouseEnter={() => setActive(index)}
      onClick={() => runItem({ kind: 'command', command })}
      className={`flex min-h-11 w-full items-center gap-3 rounded-control px-3 text-start ${
        index === activeIndex ? 'bg-primary-subtle text-primary-subtle-ink' : ''
      }`}
    >
      <span className="flex size-5 shrink-0 items-center justify-center text-text-muted">
        {command.icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-small font-medium">{command.label}</span>
        {command.hint ? (
          <span className="block text-small text-text-muted">
            {command.hint}
          </span>
        ) : null}
      </span>
      {command.keys ? (
        <span className="max-lg:hidden">
          <KeyBadge keys={command.keys} />
        </span>
      ) : null}
    </button>
  );

  const hitIcon = (hit: SearchHit) =>
    hit.kind === 'product' ? (
      <ProductsIcon />
    ) : hit.kind === 'customer' ? (
      <UdhaarIcon />
    ) : (
      <SalesIcon />
    );

  const hitOption = (hit: SearchHit, index: number) => (
    <button
      key={itemKey({ kind: 'hit', hit })}
      id={itemDomId({ kind: 'hit', hit })}
      type="button"
      role="option"
      aria-selected={index === activeIndex}
      onMouseEnter={() => setActive(index)}
      onClick={() => runItem({ kind: 'hit', hit })}
      className={`flex min-h-11 w-full items-center gap-3 rounded-control px-3 text-start ${
        index === activeIndex ? 'bg-primary-subtle text-primary-subtle-ink' : ''
      }`}
    >
      <span className="flex size-5 shrink-0 items-center justify-center text-text-muted">
        {hitIcon(hit)}
      </span>
      <span className="min-w-0 flex-1 truncate text-small font-medium">
        {hit.title}
      </span>
      <span className="flex shrink-0 items-baseline gap-2">
        {hit.kind === 'product' && hit.price !== undefined ? (
          <span className="text-small font-medium tabular-nums">
            <MoneyText paisa={hit.price} />
          </span>
        ) : hit.detail ? (
          <bdi dir="ltr" className="text-small text-text-muted">
            {hit.detail}
          </bdi>
        ) : null}
      </span>
    </button>
  );

  const searchGroups: { kind: SearchHit['kind']; label: string }[] = [
    { kind: 'product', label: t('shell.search_products') },
    { kind: 'customer', label: t('shell.search_customers') },
    { kind: 'bill', label: t('shell.search_bills') },
  ];

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery('');
          setActive(0);
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="bikri-overlay fixed inset-0 z-50 bg-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          aria-modal="true"
          className="bikri-dialog fixed inset-x-3 top-16 z-50 mx-auto flex max-h-[calc(100dvh-6rem)] w-auto max-w-2xl flex-col overflow-hidden rounded-modal border border-divider bg-surface p-0 text-text shadow-modal"
        >
          <Dialog.Title className="sr-only font-semibold">
            {mode === 'commands'
              ? t('shell.search_commands')
              : t('shell.shortcuts')}
          </Dialog.Title>
          {mode === 'commands' ? (
            <>
              <div className="flex items-center gap-2 border-b border-divider px-3 transition-colors focus-within:border-primary">
                <SearchIcon />
                <input
                  ref={inputRef}
                  id="global-search"
                  type="search"
                  value={query}
                  autoComplete="off"
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActive(0);
                  }}
                  onKeyDown={(event) => {
                    if (composing(event)) return;
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                      event.preventDefault();
                      if (items.length === 0) return;
                      const delta = event.key === 'ArrowDown' ? 1 : -1;
                      const base = Math.max(activeIndex, 0);
                      setActive((base + delta + items.length) % items.length);
                    } else if (event.key === 'Enter') {
                      event.preventDefault();
                      const item =
                        activeIndex >= 0 ? items[activeIndex] : undefined;
                      if (item) runItem(item);
                    }
                  }}
                  placeholder={t('shell.commands_placeholder')}
                  role="combobox"
                  aria-label={t('shell.commands_placeholder')}
                  aria-controls={items.length > 0 ? listId : undefined}
                  aria-expanded={items.length > 0}
                  aria-autocomplete="list"
                  aria-activedescendant={
                    items.length > 0 && activeIndex >= 0 && items[activeIndex]
                      ? itemDomId(items[activeIndex])
                      : undefined
                  }
                  className="search-no-cancel h-14 min-w-0 flex-1 bg-transparent text-title outline-none!"
                />
                <span className="max-lg:hidden">
                  <KeyBadge keys="Esc" />
                </span>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    aria-label={t('common.close')}
                    className="flex size-11 shrink-0 items-center justify-center rounded-control text-text-muted hover:bg-surface-2 hover:text-text"
                  >
                    <CloseIcon className="size-5" />
                  </button>
                </Dialog.Close>
              </div>
              {items.length > 0 ? (
                <div
                  id={listId}
                  role="listbox"
                  aria-label={t('shell.search_label')}
                  className="flex flex-col gap-0.5 overflow-y-auto p-1"
                >
                  {query.trim() === '' ? (
                    <>
                      {recentCommands.length > 0 ? (
                        // biome-ignore lint/a11y/useSemanticElements: an ARIA listbox group, not a form fieldset
                        <div
                          role="group"
                          aria-label={t('shell.recent_commands')}
                        >
                          <p
                            aria-hidden="true"
                            className="px-3 pb-1 pt-2 text-caption font-semibold uppercase tracking-[0.12em] text-text-muted"
                          >
                            {t('shell.recent_commands')}
                          </p>
                          {recentCommands.map((command) =>
                            option(
                              command,
                              indexOf({ kind: 'command', command }),
                            ),
                          )}
                        </div>
                      ) : null}
                      {/* biome-ignore lint/a11y/useSemanticElements: an ARIA listbox group, not a form fieldset */}
                      <div role="group" aria-label={t('shell.commands')}>
                        <p
                          aria-hidden="true"
                          className="px-3 pb-1 pt-2 text-caption font-semibold uppercase tracking-[0.12em] text-text-muted"
                        >
                          {t('shell.commands')}
                        </p>
                        {commands
                          .filter(
                            (command) =>
                              !recentCommands.some(
                                (recent) => recent.id === command.id,
                              ),
                          )
                          .map((command) =>
                            option(
                              command,
                              indexOf({ kind: 'command', command }),
                            ),
                          )}
                      </div>
                    </>
                  ) : (
                    <>
                      {searchGroups.map((group) => {
                        const hits = orderedHits.filter(
                          (hit) => hit.kind === group.kind,
                        );
                        if (hits.length === 0) return null;
                        return (
                          // biome-ignore lint/a11y/useSemanticElements: an ARIA listbox group, not a form fieldset
                          <div
                            key={group.kind}
                            role="group"
                            aria-label={group.label}
                          >
                            <p
                              aria-hidden="true"
                              className="px-3 pb-1 pt-2 text-caption font-semibold uppercase tracking-[0.12em] text-text-muted"
                            >
                              {group.label}
                            </p>
                            {hits.map((hit) =>
                              hitOption(hit, indexOf({ kind: 'hit', hit })),
                            )}
                          </div>
                        );
                      })}
                      {filteredCommands.length > 0 ? (
                        // biome-ignore lint/a11y/useSemanticElements: an ARIA listbox group, not a form fieldset
                        <div role="group" aria-label={t('shell.commands')}>
                          <p
                            aria-hidden="true"
                            className="px-3 pb-1 pt-2 text-caption font-semibold uppercase tracking-[0.12em] text-text-muted"
                          >
                            {t('shell.commands')}
                          </p>
                          {filteredCommands.map((command) =>
                            option(
                              command,
                              indexOf({ kind: 'command', command }),
                            ),
                          )}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              ) : (
                <p
                  role="status"
                  className="px-3 py-4 text-small text-text-muted"
                >
                  {t('shell.search_none')}
                </p>
              )}
            </>
          ) : (
            <div className="flex flex-col gap-3 overflow-y-auto p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-title font-semibold">
                  {t('shell.shortcuts')}
                </p>
                <div className="flex items-center gap-1">
                  <span className="max-lg:hidden">
                    <KeyBadge keys="Esc" />
                  </span>
                  <Dialog.Close asChild>
                    <button
                      type="button"
                      aria-label={t('common.close')}
                      className="flex size-11 shrink-0 items-center justify-center rounded-control text-text-muted hover:bg-surface-2 hover:text-text"
                    >
                      <CloseIcon className="size-5" />
                    </button>
                  </Dialog.Close>
                </div>
              </div>
              {[
                {
                  title: t('shell.shortcuts_global'),
                  rows: [
                    ['Ctrl+K', t('shell.search_commands')],
                    ['?', t('shell.shortcuts')],
                    ['/', t('shell.search_commands')],
                    ['N', t('home.new_sale')],
                    ['Ctrl+Shift+1…9', t('shell.rail_items')],
                    ['Ctrl+Shift+H', t('privacy.title')],
                    ['Ctrl+Shift+P', t('home.price_check')],
                    ['Ctrl+L', t('shell.lock')],
                  ],
                },
                {
                  title: t('shell.shortcuts_sell'),
                  rows: [
                    ['F2 / Ctrl+F', t('sell.search_label')],
                    ['Ctrl+1/2/3', t('sell.carts')],
                    ['F3', t('sell.add_discount')],
                    ['F4', t('sell.hold')],
                    ['F6', t('sell.held_title')],
                    ['F7', t('sell.quick_sale')],
                    ['F8', t('sell.take_payment')],
                    ['1–4', t('pay.method')],
                    ['F9', t('printer.open_drawer')],
                  ],
                },
                {
                  title: t('shell.shortcuts_details'),
                  rows: [
                    ['Ctrl+S', t('form.save')],
                    ['Esc', t('common.close')],
                    ['P', t('shell.shortcut_print')],
                    ['R', t('shell.shortcut_refund')],
                    ['L', t('products.print_label')],
                  ],
                },
              ].map((group) => (
                <section key={group.title}>
                  <h3 className="mb-1 text-small font-semibold text-text-muted">
                    {group.title}
                  </h3>
                  <ul className="flex flex-col gap-1 text-small">
                    {group.rows.map(([keys = '', label = '']) => (
                      <li
                        key={keys}
                        className="grid grid-cols-[9rem_1fr] items-center gap-3"
                      >
                        <KeyBadge keys={keys} always />
                        <span>{label}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
