import { createFileRoute } from '@tanstack/react-router';
import { lazyRouteComponent } from '../../lib/lazyRouteComponent.ts';

const ProductFormPage = lazyRouteComponent(
  () => import('../../products/ProductForm.tsx'),
  'ProductFormPage',
);

export const Route = createFileRoute('/products/$id/edit')({
  component: Edit,
});

function Edit() {
  const { id } = Route.useParams();
  return <ProductFormPage key={id} editId={id} />;
}
