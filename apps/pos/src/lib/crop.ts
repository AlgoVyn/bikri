/** A crop area in source-image pixels. */
export type CropArea = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** A crop selection normalised to the visible image (0–1). */
export type CropSelection = CropArea;

export type CropHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

/** The smallest selection, as a fraction of the image width and height. */
export const CROP_MIN = 0.05;

const FULL: CropSelection = { x: 0, y: 0, width: 1, height: 1 };

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function normalise(selection: CropSelection): CropSelection {
  const x = Math.min(1 - CROP_MIN, clamp01(selection.x));
  const y = Math.min(1 - CROP_MIN, clamp01(selection.y));
  return {
    x,
    y,
    width: Math.max(CROP_MIN, Math.min(1 - x, selection.width)),
    height: Math.max(CROP_MIN, Math.min(1 - y, selection.height)),
  };
}

/**
 * Normalised height per unit of normalised width for a pixel aspect ratio. A square
 * selection on a 1200×800 photo has a normalised height 1.5× its width, because the
 * coordinates are relative to each image edge.
 */
function heightPerWidth(
  naturalWidth: number,
  naturalHeight: number,
  aspect: number,
): number {
  return naturalWidth / (aspect * naturalHeight);
}

/**
 * Minimum square width for a fixed-aspect crop. The normal minimum keeps both
 * sides at 5%, but an extreme panorama's largest square is already below that.
 * In that case allow shrinking down to one source pixel, matching the photo
 * dialog's own validity check.
 */
function minimumWidth(
  naturalWidth: number,
  maxWidth: number,
  heightRatio: number,
): number {
  const standard = Math.max(CROP_MIN, CROP_MIN / heightRatio);
  if (maxWidth >= standard) return Math.min(maxWidth, standard);
  const onePixel = naturalWidth > 0 ? 1 / naturalWidth : maxWidth;
  return Math.min(maxWidth, onePixel);
}

/** The initial selection: the whole image, or the largest centred crop of `aspect`. */
export function defaultSelection(
  naturalWidth: number,
  naturalHeight: number,
  aspect: number | null,
): CropSelection {
  if (!aspect || naturalWidth < 1 || naturalHeight < 1) return FULL;
  const imageAspect = naturalWidth / naturalHeight;
  if (imageAspect >= aspect) {
    const width = aspect / imageAspect;
    return { x: (1 - width) / 2, y: 0, width, height: 1 };
  }
  const height = imageAspect / aspect;
  return { x: 0, y: (1 - height) / 2, width: 1, height };
}

/** Clamp a requested pixel crop to the source image; null when it is unusable. */
export function clampCropArea(
  area: CropArea | undefined,
  naturalWidth: number,
  naturalHeight: number,
): CropArea | null {
  if (naturalWidth < 1 || naturalHeight < 1) return null;
  const source = area ?? {
    x: 0,
    y: 0,
    width: naturalWidth,
    height: naturalHeight,
  };
  if (
    !Number.isFinite(source.x) ||
    !Number.isFinite(source.y) ||
    !Number.isFinite(source.width) ||
    !Number.isFinite(source.height) ||
    source.width < 1 ||
    source.height < 1
  )
    return null;
  const x = Math.max(0, Math.min(naturalWidth - 1, Math.round(source.x)));
  const y = Math.max(0, Math.min(naturalHeight - 1, Math.round(source.y)));
  const width = Math.max(
    1,
    Math.min(naturalWidth - x, Math.round(source.width)),
  );
  const height = Math.max(
    1,
    Math.min(naturalHeight - y, Math.round(source.height)),
  );
  return { x, y, width, height };
}

/** Drag to draw a fresh selection from `start` to `point`. */
export function drawSelection(
  start: { x: number; y: number },
  point: { x: number; y: number },
  naturalWidth: number,
  naturalHeight: number,
  aspect: number | null,
): CropSelection {
  if (!aspect) {
    return normalise({
      x: Math.min(start.x, point.x),
      y: Math.min(start.y, point.y),
      width: Math.abs(point.x - start.x),
      height: Math.abs(point.y - start.y),
    });
  }
  const k = heightPerWidth(naturalWidth, naturalHeight, aspect);
  const dirX = point.x >= start.x ? 1 : -1;
  const dirY = point.y >= start.y ? 1 : -1;
  const availableWidth = dirX > 0 ? 1 - start.x : start.x;
  const availableHeight = dirY > 0 ? 1 - start.y : start.y;
  const maxWidth = Math.min(availableWidth, availableHeight / k);
  const minWidth = minimumWidth(naturalWidth, maxWidth, k);
  const wanted = Math.max(
    Math.abs(point.x - start.x),
    Math.abs(point.y - start.y) / k,
  );
  const width = Math.min(Math.max(wanted, minWidth), maxWidth);
  const height = width * k;
  return {
    x: dirX > 0 ? start.x : start.x - width,
    y: dirY > 0 ? start.y : start.y - height,
    width,
    height,
  };
}

/** Move a selection without resizing it. */
export function moveSelection(
  selection: CropSelection,
  dx: number,
  dy: number,
): CropSelection {
  return {
    ...selection,
    x: Math.min(1 - selection.width, Math.max(0, selection.x + dx)),
    y: Math.min(1 - selection.height, Math.max(0, selection.y + dy)),
  };
}

/** Resize from a handle, optionally keeping a fixed pixel aspect ratio. */
export function resizeSelection(
  initial: CropSelection,
  handle: CropHandle,
  point: { x: number; y: number },
  naturalWidth: number,
  naturalHeight: number,
  aspect: number | null,
): CropSelection {
  if (!aspect) {
    let left = initial.x;
    let top = initial.y;
    let right = initial.x + initial.width;
    let bottom = initial.y + initial.height;
    if (handle.includes('w'))
      left = Math.min(right - CROP_MIN, Math.max(0, point.x));
    if (handle.includes('e'))
      right = Math.max(left + CROP_MIN, Math.min(1, point.x));
    if (handle.includes('n'))
      top = Math.min(bottom - CROP_MIN, Math.max(0, point.y));
    if (handle.includes('s'))
      bottom = Math.max(top + CROP_MIN, Math.min(1, point.y));
    return normalise({
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    });
  }
  const k = heightPerWidth(naturalWidth, naturalHeight, aspect);
  const anchorX = handle.includes('w') ? initial.x + initial.width : initial.x;
  const anchorY = handle.includes('n') ? initial.y + initial.height : initial.y;
  const availableWidth = handle.includes('w') ? anchorX : 1 - anchorX;
  const availableHeight = handle.includes('n') ? anchorY : 1 - anchorY;
  const maxWidth = Math.min(availableWidth, availableHeight / k);
  const minWidth = minimumWidth(naturalWidth, maxWidth, k);
  const dx = handle.includes('w') ? anchorX - point.x : point.x - anchorX;
  const dy = handle.includes('n') ? anchorY - point.y : point.y - anchorY;
  const width = Math.min(Math.max(dx, dy / k, minWidth), maxWidth);
  const height = width * k;
  return {
    x: handle.includes('w') ? anchorX - width : anchorX,
    y: handle.includes('n') ? anchorY - height : anchorY,
    width,
    height,
  };
}

/** Keyboard resize (Shift + arrow): grow from the top-start corner. */
export function resizeSelectionByKeys(
  selection: CropSelection,
  dw: number,
  dh: number,
  naturalWidth: number,
  naturalHeight: number,
  aspect: number | null,
): CropSelection {
  if (!aspect)
    return normalise({
      ...selection,
      width: selection.width + dw,
      height: selection.height + dh,
    });
  const k = heightPerWidth(naturalWidth, naturalHeight, aspect);
  const maxWidth = Math.min(1 - selection.x, (1 - selection.y) / k);
  const minWidth = minimumWidth(naturalWidth, maxWidth, k);
  const width = dw !== 0 ? selection.width + dw : selection.width + dh / k;
  const next = Math.min(Math.max(width, minWidth), maxWidth);
  return { ...selection, width: next, height: next * k };
}
