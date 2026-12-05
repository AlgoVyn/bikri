import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buttonPrimary, buttonQuiet } from './classes.ts';
import { DialogFooter } from './DialogFooter.tsx';
import { Modal } from './Modal.tsx';

export type LogoCrop = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type Selection = { x: number; y: number; width: number; height: number };
type Handle = 'nw' | 'ne' | 'sw' | 'se';

const FULL: Selection = { x: 0, y: 0, width: 1, height: 1 };
const MIN = 0.05;
const KEY_STEP = 0.02;
const clamp = (value: number) => Math.min(1, Math.max(0, value));

function normalise(selection: Selection): Selection {
  const x = Math.min(1 - MIN, clamp(selection.x));
  const y = Math.min(1 - MIN, clamp(selection.y));
  return {
    x,
    y,
    width: Math.max(MIN, Math.min(1 - x, selection.width)),
    height: Math.max(MIN, Math.min(1 - y, selection.height)),
  };
}

function moveSelection(
  selection: Selection,
  dx: number,
  dy: number,
): Selection {
  return {
    ...selection,
    x: Math.min(1 - selection.width, Math.max(0, selection.x + dx)),
    y: Math.min(1 - selection.height, Math.max(0, selection.y + dy)),
  };
}

function resizeSelection(
  selection: Selection,
  dw: number,
  dh: number,
): Selection {
  return normalise({
    ...selection,
    width: selection.width + dw,
    height: selection.height + dh,
  });
}

/** Pick the visible area of a logo upload before it is resized and dithered. */
export function LogoCropDialog({
  open,
  file,
  onClose,
  onConfirm,
}: {
  open: boolean;
  file: File | null;
  onClose: () => void;
  onConfirm: (crop: LogoCrop) => void;
}) {
  const { t } = useTranslation();
  const hintId = useId();
  const imageRef = useRef<HTMLImageElement>(null);
  const drag = useRef<{
    mode: 'new' | Handle;
    startX: number;
    startY: number;
    initial: Selection;
  } | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [selection, setSelection] = useState<Selection>(FULL);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open || !file) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(file);
    setUrl(next);
    setSelection(FULL);
    setNatural({ width: 0, height: 0 });
    setFailed(false);
    return () => URL.revokeObjectURL(next);
  }, [file, open]);

  if (file === null) return null;

  const point = (event: React.PointerEvent<HTMLElement>) => {
    const image = imageRef.current;
    if (!image) return { x: 0, y: 0 };
    const rect = image.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return { x: 0, y: 0 };
    return {
      x: clamp((event.clientX - rect.left) / rect.width),
      y: clamp((event.clientY - rect.top) / rect.height),
    };
  };

  const onDown = (event: React.PointerEvent<HTMLElement>) => {
    const handle = (event.target as HTMLElement).dataset.handle as
      | Handle
      | undefined;
    const at = point(event);
    drag.current = {
      mode: handle ?? 'new',
      startX: at.x,
      startY: at.y,
      initial: selection,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    if (!handle) {
      setSelection({ x: at.x, y: at.y, width: 0, height: 0 });
    }
  };

  const onMove = (event: React.PointerEvent<HTMLElement>) => {
    const active = drag.current;
    if (!active) return;
    const at = point(event);
    if (active.mode === 'new') {
      const x = Math.min(active.startX, at.x);
      const y = Math.min(active.startY, at.y);
      setSelection(
        normalise({
          x,
          y,
          width: Math.abs(at.x - active.startX),
          height: Math.abs(at.y - active.startY),
        }),
      );
      return;
    }
    const left = active.initial.x;
    const top = active.initial.y;
    const right = left + active.initial.width;
    const bottom = top + active.initial.height;
    const next = { ...active.initial };
    if (active.mode === 'nw' || active.mode === 'sw') {
      const edge = Math.min(at.x, right - MIN);
      next.x = edge;
      next.width = right - edge;
    }
    if (active.mode === 'ne' || active.mode === 'se') {
      const edge = Math.max(at.x, left + MIN);
      next.width = edge - left;
    }
    if (active.mode === 'nw' || active.mode === 'ne') {
      const edge = Math.min(at.y, bottom - MIN);
      next.y = edge;
      next.height = bottom - edge;
    }
    if (active.mode === 'sw' || active.mode === 'se') {
      const edge = Math.max(at.y, top + MIN);
      next.height = edge - top;
    }
    setSelection(normalise(next));
  };

  const onUp = (event: React.PointerEvent<HTMLElement>) => {
    if (!drag.current) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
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
        ? resizeSelection(current, dw, dh)
        : moveSelection(current, dx, dy),
    );
  };

  const confirm = () => {
    if (natural.width < 1 || natural.height < 1) return;
    const area = normalise(selection);
    onConfirm({
      x: Math.round(area.x * natural.width),
      y: Math.round(area.y * natural.height),
      width: Math.max(1, Math.round(area.width * natural.width)),
      height: Math.max(1, Math.round(area.height * natural.height)),
    });
  };

  const percent = (value: number) => `${value * 100}%`;
  const handles: Handle[] = ['nw', 'ne', 'sw', 'se'];
  const handlePosition: Record<Handle, { left: string; top: string }> = {
    nw: { left: percent(selection.x), top: percent(selection.y) },
    ne: {
      left: percent(selection.x + selection.width),
      top: percent(selection.y),
    },
    sw: {
      left: percent(selection.x),
      top: percent(selection.y + selection.height),
    },
    se: {
      left: percent(selection.x + selection.width),
      top: percent(selection.y + selection.height),
    },
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('setup.logo_crop_title')}
      description={t('setup.logo_crop_hint')}
      wide
    >
      <div className="flex flex-col items-center gap-3">
        <button
          type="button"
          className="relative inline-block max-w-full cursor-crosshair touch-none select-none border-0 bg-transparent p-0 text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          aria-label={t('setup.logo_crop_area')}
          aria-describedby={hintId}
          onKeyDown={onKeyDown}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
        >
          <img
            ref={imageRef}
            src={url ?? undefined}
            alt={t('setup.logo_crop_image')}
            draggable={false}
            onLoad={(event) =>
              setNatural({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              })
            }
            onError={() => setFailed(true)}
            className="block max-h-[55vh] max-w-full rounded-control border border-divider object-contain"
          />
          {natural.width > 0 && !failed ? (
            <span
              className="pointer-events-none absolute border-2 border-primary bg-primary/10"
              style={{
                left: percent(selection.x),
                top: percent(selection.y),
                width: percent(selection.width),
                height: percent(selection.height),
              }}
            >
              {handles.map((handle) => (
                <span
                  key={handle}
                  data-handle={handle}
                  aria-hidden="true"
                  className="pointer-events-auto absolute size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-surface bg-primary shadow-card"
                  style={{
                    ...handlePosition[handle],
                    cursor:
                      handle === 'nw' || handle === 'se'
                        ? 'nwse-resize'
                        : 'nesw-resize',
                  }}
                />
              ))}
            </span>
          ) : null}
        </button>
        {failed ? (
          <p role="alert" className="text-small text-danger">
            {t('setup.errors.logo')}
          </p>
        ) : (
          <button
            type="button"
            className={buttonQuiet}
            onClick={() => setSelection(FULL)}
          >
            {t('setup.logo_crop_reset')}
          </button>
        )}
        <p
          id={hintId}
          className="max-w-[42ch] text-center text-small text-text-muted"
        >
          {t('setup.logo_crop_keys')}
        </p>
      </div>
      <DialogFooter>
        <button type="button" className={buttonQuiet} onClick={onClose}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={buttonPrimary}
          disabled={
            failed ||
            natural.width < 1 ||
            natural.height < 1 ||
            selection.width <= MIN ||
            selection.height <= MIN
          }
          onClick={confirm}
        >
          {t('setup.logo_crop_use')}
        </button>
      </DialogFooter>
    </Modal>
  );
}
