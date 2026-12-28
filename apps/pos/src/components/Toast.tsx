import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

const TOAST_MS = 4000;
const TOAST_LIMIT = 3;

export type ToastTone = 'info' | 'error';

export type ToastAction = { label: string; onClick: () => void };

type ToastItem = {
  id: number;
  message: string;
  tone: ToastTone;
  actions: readonly ToastAction[];
};

type ToastApi = {
  /** Anchor to the content immediately above a changing action bar. */
  setAnchor: (element: HTMLDivElement | null) => void;
  push: (
    message: string,
    tone?: ToastTone,
    actions?: readonly ToastAction[],
  ) => void;
};

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const { t, i18n } = useTranslation();
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const [items, setItems] = useState<ToastItem[]>([]);
  const [expanded, setExpanded] = useState(false);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const nextId = useRef(1);
  const language = i18n.language;
  const previousLanguage = useRef(language);

  useEffect(() => {
    if (items.length <= 1) setExpanded(false);
  }, [items.length]);

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setItems((current) => current.filter((item) => item.id !== id));
  }, []);

  // Transient toasts hold already-resolved copy; a language switch must not leave
  // the previous language's message on screen with a newly translated Dismiss label.
  useEffect(() => {
    if (previousLanguage.current === language) return;
    previousLanguage.current = language;
    setItems((current) => {
      const keep: ToastItem[] = [];
      for (const item of current) {
        if (item.tone === 'info') {
          const timer = timers.current.get(item.id);
          if (timer !== undefined) {
            clearTimeout(timer);
            timers.current.delete(item.id);
          }
        } else {
          keep.push(item);
        }
      }
      return keep.length === current.length ? current : keep;
    });
  }, [language]);

  const push = useCallback(
    (
      message: string,
      tone: ToastTone = 'info',
      actions: readonly ToastAction[] = [],
    ) => {
      const id = nextId.current;
      nextId.current += 1;
      setItems((current) => {
        const next = [...current, { id, message, tone, actions }];
        const overflow = next.length - TOAST_LIMIT;
        if (overflow <= 0) {
          return next;
        }
        for (const dropped of next.slice(0, overflow)) {
          const timer = timers.current.get(dropped.id);
          if (timer !== undefined) {
            clearTimeout(timer);
            timers.current.delete(dropped.id);
          }
        }
        return next.slice(overflow);
      });
      if (tone === 'info') {
        const timer = setTimeout(() => {
          dismiss(id);
        }, TOAST_MS);
        timers.current.set(id, timer);
      }
    },
    [dismiss],
  );

  useEffect(() => {
    const active = timers.current;
    return () => {
      for (const timer of active.values()) {
        clearTimeout(timer);
      }
      active.clear();
    };
  }, []);

  const api = useMemo(() => ({ push, setAnchor }), [push]);

  const collapsible =
    items.length > 1 &&
    items.some((item) => item.tone === 'error' || item.actions.length > 0);
  const isExpanded = collapsible && expanded;
  const visible = collapsible && !expanded ? items.slice(-1) : items;

  const anchoredTop = anchor?.dataset.toastPlacement === 'top';
  const placement = anchor
    ? `absolute end-0 ${anchoredTop ? 'top-0' : 'bottom-0'} w-full max-w-96`
    : 'fixed end-4 bottom-[calc(var(--spacing-tabbar)+0.75rem+env(safe-area-inset-bottom))] w-[min(24rem,calc(100%-2rem))] lg:bottom-6';
  const host = (
    <div
      className={`bikri-toast-host z-40 flex max-h-[min(42dvh,20rem)] flex-col gap-2 overflow-y-auto overscroll-contain ${
        isExpanded ? 'pointer-events-auto' : 'pointer-events-none'
      } ${placement}`}
    >
      {isExpanded ? (
        <button
          type="button"
          aria-expanded={true}
          className="pointer-events-auto min-h-11 shrink-0 self-end rounded-control border border-divider bg-surface px-3 text-small font-medium text-text shadow-card"
          onClick={() => setExpanded(false)}
        >
          {t('common.less_alerts')}
        </button>
      ) : null}
      {visible.map((item) => (
        <div
          key={item.id}
          role={item.tone === 'error' ? 'alert' : 'status'}
          className={
            item.tone === 'error'
              ? 'bikri-toast pointer-events-auto flex min-h-11 shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 rounded-control bg-danger-subtle px-3 py-2 text-danger-subtle-ink shadow-card'
              : 'bikri-toast pointer-events-none flex min-h-11 shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 rounded-control border border-divider bg-surface px-3 py-2 text-text shadow-card'
          }
        >
          <span
            className={
              item.actions.length
                ? 'w-full wrap-anywhere'
                : 'min-w-0 flex-1 wrap-anywhere'
            }
          >
            {item.message}
          </span>
          {item.actions.map((action) => (
            <button
              key={action.label}
              type="button"
              className="pointer-events-auto min-h-11 shrink-0 px-2 font-medium underline"
              onClick={() => {
                dismiss(item.id);
                action.onClick();
              }}
            >
              {action.label}
            </button>
          ))}
          {collapsible && !expanded ? (
            <button
              type="button"
              aria-expanded={false}
              className="pointer-events-auto min-h-11 shrink-0 px-2 font-medium underline"
              onClick={() => setExpanded(true)}
            >
              {t('common.more_alerts', { count: items.length - 1 })}
            </button>
          ) : null}
          <button
            type="button"
            className="pointer-events-auto min-h-11 shrink-0 px-2"
            onClick={() => {
              dismiss(item.id);
            }}
          >
            {t('common.dismiss')}
          </button>
        </div>
      ))}
    </div>
  );
  return (
    <ToastContext.Provider value={api}>
      {children}
      {anchor ? createPortal(host, anchor) : host}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (api === null) {
    throw new Error('ToastProvider is missing');
  }
  return api;
}
