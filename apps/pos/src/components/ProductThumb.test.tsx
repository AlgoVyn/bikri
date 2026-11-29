import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb } from '../data/db.ts';
import { clearTenantFiles, putFile } from '../data/fileCache.ts';
import { ProductThumb } from './ProductThumb.tsx';

class FakeCache {
  readonly map = new Map<string, Response>();
  async put(url: string, response: Response) {
    this.map.set(url, response);
  }
  async match(url: string) {
    return this.map.get(url)?.clone();
  }
  async delete(url: string) {
    return this.map.delete(url);
  }
  async keys() {
    return [...this.map.keys()].map((url) => ({ url }));
  }
}

let cache: FakeCache;
beforeEach(() => {
  cache = new FakeCache();
  vi.stubGlobal('caches', { open: async () => cache });
  class FakeURL extends URL {
    static createObjectURL = vi.fn(() => 'blob:product-photo');
    static revokeObjectURL = vi.fn();
  }
  vi.stubGlobal('URL', FakeURL);
});

afterEach(async () => {
  cleanup();
  await clearTenantFiles('dev');
  closeDb();
  vi.unstubAllGlobals();
});

describe('ProductThumb', () => {
  it('falls back to the category monogram and reserves the same box', () => {
    render(<ProductThumb name="Phone case" imageKey={null} color="t2" />);
    expect(screen.getByText('PC')).toBeTruthy();
    expect(screen.queryByTestId('product-photo')).toBeNull();
  });

  it('loads a cached photo with intrinsic size and lazy/async attributes', async () => {
    await putFile('dev', 'products/p/photo.webp', new Blob(['photo']));
    render(
      <ProductThumb
        name="Phone case"
        imageKey="products/p/photo.webp"
        color="t2"
        size="row"
      />,
    );
    const img = await screen.findByTestId('product-photo');
    expect(img.getAttribute('width')).toBe('40');
    expect(img.getAttribute('height')).toBe('40');
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(img.getAttribute('decoding')).toBe('async');
    expect(img.getAttribute('alt')).toBe('');
  });

  it('shows a photo that arrives after the first miss without remounting', async () => {
    render(
      <ProductThumb
        name="Phone case"
        imageKey="products/p/late.webp"
        color="t2"
      />,
    );
    expect(await screen.findByText('PC')).toBeTruthy();
    expect(screen.queryByTestId('product-photo')).toBeNull();
    await putFile('dev', 'products/p/late.webp', new Blob(['late']));
    expect(await screen.findByTestId('product-photo')).toBeTruthy();
  });
});
