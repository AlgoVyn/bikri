/** Shared product-photo shape/key helpers (safe to import from the data layer). */
export type Photo = { blob: Blob; sha256: string; ext: 'webp' | 'jpg' };

/** Relative key stored in `products.image_key` (no tenant; the server adds `t/<tenant_id>/`). */
export function photoKey(
  productId: string,
  photo: Pick<Photo, 'sha256' | 'ext'>,
): string {
  return `products/${productId}/${photo.sha256}.${photo.ext}`;
}
