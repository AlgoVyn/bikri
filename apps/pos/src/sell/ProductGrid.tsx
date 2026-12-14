import { formatQtyFromMilli, type QtyUnit } from '@bikri/core';
import type { TFunction } from 'i18next';
import { memo, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MoneyText } from '../components/MoneyText.tsx';
import { ProductThumb } from '../components/ProductThumb.tsx';
import { isLatinName } from '../lib/productFormat.ts';
import type { SellRow } from './useSell.ts';

const TILE_MIN = 128;
/** Urdu needs more width than Latin; below this the price and stock pill collide. */
const TILE_MIN_UR = 160;
const GAP = 8;
const TILE_H = 184;
const TILE_H_UR = 196;
const OVERSCAN_ROWS = 3;

/** Virtualised product tiles inside the Sell scroll area (screens/05). */
export const ProductGrid = memo(function ProductGrid({
  rows,
  highlighted,
  onAdd,
  scrollRef,
  cartQty,
}: {
  rows: readonly SellRow[];
  highlighted: number;
  onAdd: (row: SellRow) => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  cartQty?: ReadonlyMap<string, number>;
}) {
  const { t, i18n } = useTranslation();
  const urdu = i18n.language === 'ur';
  const tileH = urdu ? TILE_H_UR : TILE_H;
  const tileMin = urdu ? TILE_MIN_UR : TILE_MIN;
  const ref = useRef<HTMLUListElement>(null);
  const [view, setView] = useState({ cols: 4, start: 0, end: 8 });

  useEffect(() => {
    const scroller = scrollRef.current;
    const list = ref.current;
    if (!scroller || !list) return;
    let rafId: number | null = null;
    const measure = () => {
      rafId = null;
      const width = list.clientWidth;
      const cols = Math.max(1, Math.floor((width + GAP) / (tileMin + GAP)));
      const offset = list.offsetTop - scroller.offsetTop;
      const top = scroller.scrollTop - offset;
      const rowH = tileH + GAP;
      const start = Math.max(0, Math.floor(top / rowH) - OVERSCAN_ROWS);
      const end =
        Math.ceil((top + scroller.clientHeight) / rowH) + OVERSCAN_ROWS;
      setView((v) =>
        v.cols === cols && v.start === start && v.end === end
          ? v
          : { cols, start, end },
      );
    };
    const schedule = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(measure);
    };
    measure();
    scroller.addEventListener('scroll', schedule, { passive: true });
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(schedule);
    observer?.observe(scroller);
    observer?.observe(list);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      scroller.removeEventListener('scroll', schedule);
      observer?.disconnect();
    };
  }, [scrollRef, tileH, tileMin]);

  // A new result set starts at the top, but it must not tear down and recreate the
  // two ResizeObservers on every barcode/search character.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the result count changes
  useEffect(() => {
    setView((current) => ({ ...current, start: 0, end: 8 }));
    // The virtual window and the scroll position must agree, or the first tiles of
    // the new result set render off-screen until the next scroll event.
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [rows.length, scrollRef]);

  const totalRows = Math.ceil(rows.length / view.cols);
  const span = Math.max(1, (view.end - view.start) * view.cols);
  const first = Math.min(view.start * view.cols, Math.max(0, rows.length - 1));
  const last = Math.min(rows.length, first + span);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the highlight can move outside the rendered window
  useEffect(() => {
    if (highlighted < 0) return;
    const rendered = ref.current?.querySelector(
      `[data-index="${highlighted}"]`,
    );
    if (rendered) {
      rendered.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    // The highlighted tile can be outside the virtual window (keyboard navigation or a filter
    // change); scroll its row into view and let the scroll observer render it.
    const scroller = scrollRef.current;
    const list = ref.current;
    if (!scroller || !list) return;
    const row = Math.floor(highlighted / view.cols);
    const offset = list.offsetTop - scroller.offsetTop;
    const top = offset + row * (tileH + GAP);
    scroller.scrollTo({
      top: Math.max(0, top - (scroller.clientHeight - tileH) / 2),
      behavior: 'auto',
    });
  }, [highlighted, scrollRef, view.cols, tileH, rows.length]);

  return (
    <ul
      ref={ref}
      aria-label={t('sell.products')}
      className="relative"
      style={{ height: Math.max(0, totalRows * (tileH + GAP) - GAP) }}
    >
      {rows.slice(first, last).map((row, i) => {
        const index = first + i;
        const r = Math.floor(index / view.cols);
        const c = index % view.cols;
        return (
          <li
            key={row.product.id}
            className="absolute"
            style={{
              top: r * (tileH + GAP),
              insetInlineStart: `calc(${c} * (100% + ${GAP}px) / ${view.cols})`,
              width: `calc((100% - ${(view.cols - 1) * GAP}px) / ${view.cols})`,
              height: tileH,
            }}
          >
            <Tile
              row={row}
              index={index}
              active={index === highlighted}
              onAdd={onAdd}
              cartQty={cartQty?.get(row.product.id) ?? 0}
              t={t}
              urdu={urdu}
            />
          </li>
        );
      })}
    </ul>
  );
});

const Tile = memo(function Tile({
  row,
  index,
  active,
  onAdd,
  cartQty,
  t,
  urdu,
}: {
  row: SellRow;
  index: number;
  active: boolean;
  onAdd: (row: SellRow) => void;
  cartQty: number;
  t: TFunction;
  urdu: boolean;
}) {
  const p = row.product;
  const name = urdu && p.name_ur ? String(p.name_ur) : String(p.name_en ?? '');
  const latin = isLatinName(name);
  const unit = String(p.unit ?? 'pc') as QtyUnit;
  const pill =
    row.stockState === 'untracked'
      ? null
      : row.stockState === 'out'
        ? {
            text: t('sell.out'),
            cls: 'bg-danger-subtle text-danger-subtle-ink',
          }
        : {
            text: row.bundle
              ? t('sell.left', { qty: row.bundle.availability ?? 0 })
              : t('sell.left', { qty: formatQtyFromMilli(row.onHand, unit) }),
            cls:
              row.stockState === 'low'
                ? 'bg-warning-subtle text-warning-subtle-ink'
                : 'bg-success-subtle text-success-subtle-ink',
          };
  return (
    <button
      type="button"
      id={`sell-result-${index}`}
      data-index={index}
      data-testid="sell-tile"
      title={name}
      aria-current={active || undefined}
      className={`relative flex size-full flex-col items-start gap-1 overflow-hidden rounded-card border bg-surface p-2 text-start shadow-card transition-[border-color,box-shadow] duration-150 hover:border-border-strong active:scale-[0.995] ${active ? 'border-primary ring-2 ring-primary' : 'border-border'}`}
      onClick={() => onAdd(row)}
    >
      {cartQty > 0 ? (
        <span className="absolute end-2 top-2 flex h-6 min-w-6 items-center justify-center rounded-full bg-primary px-1.5 text-small font-semibold text-primary-ink">
          {formatQtyFromMilli(cartQty, unit)}
        </span>
      ) : null}
      <ProductThumb
        name={String(p.name_en || name)}
        imageKey={p.image_key}
        color={row.category?.color}
        size="tile"
      />
      <span
        className={`data-name ${latin ? 'ltr-name' : ''} line-clamp-2 w-full shrink-0 text-small font-medium`}
      >
        {name}
      </span>
      {row.bundle ? (
        <span className="w-full shrink-0 line-clamp-2 text-caption text-text-muted">
          {row.bundle.availability === null
            ? t('sell.bundle_made_to_order', {
                count: row.bundle.items.length,
              })
            : t('sell.bundle_items', { count: row.bundle.items.length })}
        </span>
      ) : null}
      <span className="mt-auto flex min-h-[3.1rem] w-full shrink-0 flex-col items-start gap-y-0.5 text-small">
        <span className="@container w-full whitespace-nowrap text-body font-semibold">
          <MoneyText fit paisa={Number(p.price ?? 0)} />
        </span>
        {pill ? (
          <span
            className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-small ${pill.cls}`}
          >
            {pill.text}
          </span>
        ) : null}
      </span>
    </button>
  );
});
