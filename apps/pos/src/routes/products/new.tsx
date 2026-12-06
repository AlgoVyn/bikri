import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

const ProductFormPage = lazyRouteComponent(
  () => import('../../products/ProductForm.tsx'),
  'ProductFormPage',
);

export const Route = createFileRoute('/products/new')({
  validateSearch: (
    search: Record<string, unknown>,
  ): { duplicate?: string; barcode?: string } => ({
    duplicate:
      typeof search.duplicate === 'string' ? search.duplicate : undefined,
    barcode: typeof search.barcode === 'string' ? search.barcode : undefined,
  }),
  component: NewProduct,
});

function NewProduct() {
  const { duplicate, barcode } = Route.useSearch();
  return (
    <ProductFormPage
      key={duplicate ?? barcode ?? 'new'}
      duplicateOf={duplicate}
      barcode={barcode}
    />
  );
}
