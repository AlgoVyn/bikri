import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CROP_MIN,
  type CropArea,
  type CropHandle,
  type CropSelection,
  defaultSelection,
  drawSelection,
  moveSelection,
  resizeSelection,
  resizeSelectionByKeys,
} from '../lib/crop.ts';
import { buttonPrimary, buttonQuiet } from './classes.ts';
import { DialogFooter } from './DialogFooter.tsx';
import { Modal } from './Modal.tsx';

export type { CropArea } from '../lib/crop.ts';

type CropRect = { left: number; top: number; width: number; height: number };

type Drag = {
  pointerId: number;
  mode: 'new' | 'move' | CropHandle;
  startX: number;
  startY: number;
  initial: CropSelection;
  rect: CropRect;
};

const KEY_STEP = 0.02;
const FULL: CropSelection = { x: 0, y: 0, width: 1, height: 1 };
const clamp = (value: number) => Math.min(1, Math.max(0, value));

const COPY = {
  logo: {
    title: 'setup.logo_crop_title',
    hint: 'setup.logo_crop_hint',
    image: 'setup.logo_crop_image',
    area: 'setup.logo_crop_area',
    reset: 'setup.logo_crop_reset',
    use: 'setup.logo_crop_use',
    keys: 'setup.logo_crop_keys',
    error: 'setup.errors.logo',
  },
  photo: {
    title: 'products.photo_crop_title',
    hint: 'products.photo_crop_hint',
    image: 'products.photo_crop_image',
    area: 'products.photo_crop_area',
    reset: 'products.photo_crop_reset',
    use: 'products.photo_crop_use',
    keys: 'products.photo_crop_keys',
    error: 'form.photo_error',
  },
} as const;

/**
 * Pick the visible area of an image. Drag to draw, drag inside the frame to move it,
 * and drag a corner or edge handle to resize. Product photos keep a square selection.
 */
export function ImageCropDialog({
  open,
  file,
  kind,
  onClose,
  onConfirm,
}: {
  open: boolean;
  file: File | null;
  kind: 'logo' | 'photo';
  onClose: () => void;
  onConfirm: (crop: CropArea) => void;
}) {
  const { t } = useTranslation();
  const hintId = useId();
  const sizeId = useId();
  const imageRef = useRef<HTMLImageElement>(null);
  const drag = useRef<Drag | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingSelectionRef = useRef<CropSelection | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [selection, setSelection] = useState<CropSelection>(FULL);
  const [failed, setFailed] = useState(false);
  const copy = COPY[kind];
  const aspect = kind === 'photo' ? 1 : null;

  useEffect(() => {
    drag.current = null;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    pendingSelectionRef.current = null;
    if (!open || !file) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(file);
    setUrl(next);
    setSelection(FULL);
    setNatural({ width: 0, height: 0 });
    setFailed(false);
    const onResize = () => {
      if (!drag.current || !imageRef.current) return;
      const r = imageRef.current.getBoundingClientRect();
      drag.current.rect = {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
      };
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      drag.current = null;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      pendingSelectionRef.current = null;
      window.removeEventListener('resize', onResize);
      URL.revokeObjectURL(next);
    };
  }, [file, open]);

  if (file === null) return null;

  const isFull =
    selection.x === 0 &&
    selection.y === 0 &&
    selection.width === 1 &&
    selection.height === 1;
  const inside = (x: number, y: number) =>
    x >= selection.x &&
    x <= selection.x + selection.width &&
    y >= selection.y &&
    y <= selection.y + selection.height;

  const readRect = (): CropRect | null => {
    const image = imageRef.current;
    if (!image) return null;
    const rect = image.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
  };

  const pointIn = (
    event: React.PointerEvent<HTMLElement>,
    rect: CropRect | null,
  ) => {
    if (!rect || rect.width < 1 || rect.height < 1) return { x: 0, y: 0 };
    return {
      x: clamp((event.clientX - rect.left) / rect.width),
      y: clamp((event.clientY - rect.top) / rect.height),
    };
  };

  /** Pick a handle by distance to its edge, not by the 44 px visual target. */
  const handleAt = (
    at: { x: number; y: number },
    current: CropSelection,
    rect: CropRect | null,
  ): CropHandle | undefined => {
    if (!rect || rect.width < 1 || rect.height < 1) return undefined;
    const left = current.x * rect.width;
    const right = (current.x + current.width) * rect.width;
    const top = current.y * rect.height;
    const bottom = (current.y + current.height) * rect.height;
    const x = at.x * rect.width;
    const y = at.y * rect.height;
    const radius = Math.min(
      22,
      Math.max(6, Math.min(right - left, bottom - top) / 3),
    );
    const horizontal =
      Math.abs(x - left) <= radius
        ? 'w'
        : Math.abs(x - right) <= radius
          ? 'e'
          : undefined;
    const vertical =
      Math.abs(y - top) <= radius
        ? 'n'
        : Math.abs(y - bottom) <= radius
          ? 's'
          : undefined;
    if (horizontal && vertical) return `${vertical}${horizontal}` as CropHandle;
    if (aspect) return undefined;
    // The whole-image selection has no interior; an edge-only hit must start a
    // fresh draw, not shrink the full frame from a long edge.
    if (isFull) return undefined;
    return horizontal ?? vertical;
  };

  const scheduleSelection = (next: CropSelection) => {
    pendingSelectionRef.current = next;
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const pending = pendingSelectionRef.current;
      pendingSelectionRef.current = null;
      if (pending) setSelection(pending);
    });
  };

  const onDown = (event: React.PointerEvent<HTMLElement>) => {
    if (
      !event.isPrimary ||
      (event.pointerType === 'mouse' && event.button !== 0) ||
      drag.current !== null ||
      natural.width < 1 ||
      natural.height < 1
    )
      return;
    const rect = readRect();
    if (!rect) return;
    const at = pointIn(event, rect);
    const handle = handleAt(at, selection, rect);
    const mode = handle ?? (!isFull && inside(at.x, at.y) ? 'move' : 'new');
    drag.current = {
      pointerId: event.pointerId,
      mode,
      startX: at.x,
      startY: at.y,
      initial: selection,
      rect,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const onMove = (event: React.PointerEvent<HTMLElement>) => {
    const active = drag.current;
    if (
      !active ||
      active.pointerId !== event.pointerId ||
      natural.width < 1 ||
      natural.height < 1
    )
      return;
    const at = pointIn(event, active.rect);
    if (active.mode === 'new') {
      scheduleSelection(
        drawSelection(
          { x: active.startX, y: active.startY },
          at,
          natural.width,
          natural.height,
          aspect,
        ),
      );
      return;
    }
    if (active.mode === 'move') {
      scheduleSelection(
        moveSelection(
          active.initial,
          at.x - active.startX,
          at.y - active.startY,
        ),
      );
      return;
    }
    scheduleSelection(
      resizeSelection(
        active.initial,
        active.mode,
        at,
        natural.width,
        natural.height,
        aspect,
      ),
    );
  };

  const onUp = (event: React.PointerEvent<HTMLElement>) => {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return;
    drag.current = null;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (pendingSelectionRef.current) {
      setSelection(pendingSelectionRef.current);
      pendingSelectionRef.current = null;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (natural.width < 1 || natural.height < 1) return;
    const resize = event.shiftKey;
    let dx = 0;
    let dy = 0;
    let dw = 0;
    let dh = 0;
    if (event.key === 'ArrowLeft') {
      if (resize) dw = -KEY_STEP;
      else dx = -KEY_STEP;
    } else if (event.key === 'ArrowRight') {
      if (resize) dw = KEY_STEP;
      else dx = KEY_STEP;
    } else if (event.key === 'ArrowUp') {
      if (resize) dh = -KEY_STEP;
      else dy = -KEY_STEP;
    } else if (event.key === 'ArrowDown') {
      if (resize) dh = KEY_STEP;
      else dy = KEY_STEP;
    } else {
      return;
    }
    event.preventDefault();
    setSelection((current) =>
      resize
        ? resizeSelectionByKeys(
            current,
            dw,
            dh,
            natural.width,
            natural.height,
            aspect,
          )
        : moveSelection(current, dx, dy),
    );
  };

  const confirm = () => {
    if (natural.width < 1 || natural.height < 1) return;
    const area = {
      x: Math.round(selection.x * natural.width),
      y: Math.round(selection.y * natural.height),
      width: Math.max(1, Math.round(selection.width * natural.width)),
      height: Math.max(1, Math.round(selection.height * natural.height)),
    };
    if (aspect) {
      // Keep the saved crop square even when the screen rounding differs by a pixel.
      const side = Math.min(area.width, area.height);
      area.x += Math.round((area.width - side) / 2);
      area.y += Math.round((area.height - side) / 2);
      area.width = side;
      area.height = side;
    }
    onConfirm(area);
  };

  const percent = (value: number) => `${value * 100}%`;
  const cornerHandles: CropHandle[] = ['nw', 'ne', 'sw', 'se'];
  const edgeHandles: CropHandle[] = ['n', 'e', 's', 'w'];
  const handles = aspect ? cornerHandles : [...cornerHandles, ...edgeHandles];
  // The handles are children of the selection frame, so their percentages are relative
  // to that frame (0–100%), not to the whole image. Using image coordinates here made a
  // moved or resized frame's handles drift inside the frame.
  const handlePosition: Record<CropHandle, { left: string; top: string }> = {
    nw: { left: '0%', top: '0%' },
    n: { left: '50%', top: '0%' },
    ne: { left: '100%', top: '0%' },
    e: { left: '100%', top: '50%' },
    se: { left: '100%', top: '100%' },
    s: { left: '50%', top: '100%' },
    sw: { left: '0%', top: '100%' },
    w: { left: '0%', top: '50%' },
  };
  const pixels = {
    width: Math.round(selection.width * natural.width),
    height: Math.round(selection.height * natural.height),
  };
  // A fixed-aspect crop can be narrower than CROP_MIN on an extreme panorama:
  // the largest possible square on a 2100×100 photo is only 100×100 (4.8% wide).
  // For photos, accept any selection that still has at least one source pixel;
  // the free-form logo crop keeps the 5% guard.
  const selectionTooSmall = aspect
    ? selection.width * natural.width < 1 ||
      selection.height * natural.height < 1
    : selection.width <= CROP_MIN || selection.height <= CROP_MIN;

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t(copy.title)}
      description={t(copy.hint)}
      full
    >
      <div className="flex flex-col items-center gap-3">
        <button
          type="button"
          data-autofocus
          className="relative inline-block max-w-full cursor-crosshair touch-none select-none border-0 bg-transparent p-0 text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          aria-label={t(copy.area)}
          aria-describedby={`${hintId} ${sizeId}`}
          onKeyDown={onKeyDown}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
        >
          <img
            ref={imageRef}
            src={url ?? undefined}
            alt={t(copy.image)}
            decoding="async"
            draggable={false}
            onLoad={(event) => {
              const width = event.currentTarget.naturalWidth;
              const height = event.currentTarget.naturalHeight;
              setNatural({ width, height });
              setSelection(defaultSelection(width, height, aspect));
            }}
            onError={() => setFailed(true)}
            className="block max-h-[55vh] max-w-full rounded-control border border-divider object-contain"
          />
          {natural.width > 0 && !failed ? (
            <>
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-0 bg-scrim"
                style={{ height: percent(selection.y) }}
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 bg-scrim"
                style={{ height: percent(1 - selection.y - selection.height) }}
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute left-0 bg-scrim"
                style={{
                  top: percent(selection.y),
                  width: percent(selection.x),
                  height: percent(selection.height),
                }}
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute right-0 bg-scrim"
                style={{
                  top: percent(selection.y),
                  width: percent(1 - selection.x - selection.width),
                  height: percent(selection.height),
                }}
              />
              <span
                data-testid="crop-selection"
                className="pointer-events-auto absolute cursor-move border-2 border-primary bg-primary/10"
                style={{
                  left: percent(selection.x),
                  top: percent(selection.y),
                  width: percent(selection.width),
                  height: percent(selection.height),
                }}
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 w-px bg-surface/80"
                  style={{ left: '33.333%' }}
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 w-px bg-surface/80"
                  style={{ left: '66.666%' }}
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 h-px bg-surface/80"
                  style={{ top: '33.333%' }}
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 h-px bg-surface/80"
                  style={{ top: '66.666%' }}
                />
                {handles.map((handle) => (
                  <span
                    key={handle}
                    data-handle={handle}
                    aria-hidden="true"
                    className="pointer-events-auto absolute flex size-11 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full"
                    style={{
                      ...handlePosition[handle],
                      cursor:
                        handle === 'nw' || handle === 'se'
                          ? 'nwse-resize'
                          : handle === 'ne' || handle === 'sw'
                            ? 'nesw-resize'
                            : handle === 'n' || handle === 's'
                              ? 'ns-resize'
                              : 'ew-resize',
                    }}
                  >
                    <span className="pointer-events-none size-4 rounded-full border-2 border-surface bg-primary shadow-card" />
                  </span>
                ))}
              </span>
            </>
          ) : null}
        </button>
        <p
          id={sizeId}
          className="text-small text-text-muted"
          data-testid="crop-size"
        >
          {natural.width > 0 && !failed ? t('common.crop_size', pixels) : null}
        </p>
        {failed ? (
          <p role="alert" className="text-small text-danger">
            {t(copy.error)}
          </p>
        ) : (
          <button
            type="button"
            className={buttonQuiet}
            onClick={() =>
              setSelection(
                defaultSelection(natural.width, natural.height, aspect),
              )
            }
          >
            {t(copy.reset)}
          </button>
        )}
        <p
          id={hintId}
          className="max-w-[46ch] text-center text-small text-text-muted"
        >
          {t(copy.keys)}
        </p>
      </div>
      <DialogFooter>
        <button type="button" className={buttonQuiet} onClick={onClose}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={buttonPrimary}
          data-testid="crop-use"
          disabled={
            failed ||
            natural.width < 1 ||
            natural.height < 1 ||
            selectionTooSmall
          }
          onClick={confirm}
        >
          {t(copy.use)}
        </button>
      </DialogFooter>
    </Modal>
  );
}
