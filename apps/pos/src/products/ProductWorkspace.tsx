import { MasterDetail } from '../components/MasterDetail.tsx';
import type { StockFilter } from '../data/catalog.ts';
import { AreaStrings } from '../i18n/areas.tsx';
import { ProductDetailPage } from './ProductDetail.tsx';
import { ProductList } from './ProductList.tsx';

/** Products list + detail side by side on desktop (screens/08/09). */
function ProductWorkspaceContent({
  id,
  adjust = false,
  initialStock,
}: {
  id?: string;
  adjust?: boolean;
  initialStock?: StockFilter;
}) {
  return (
    <MasterDetail
      master={
        <ProductList
          embedded={id !== undefined}
          detailOpen={id !== undefined}
          selectedId={id}
          initialStock={initialStock}
        />
      }
      detail={
        id ? (
          <ProductDetailPage
            key={`${id}:${adjust}`}
            id={id}
            adjust={adjust}
            embedded
          />
        ) : undefined
      }
      showDetail={id !== undefined}
      masterTestId="products-master"
      detailTestId="products-detail"
    />
  );
}

export function ProductWorkspace(
  props: Parameters<typeof ProductWorkspaceContent>[0],
) {
  return (
    <AreaStrings area="office">
      <ProductWorkspaceContent {...props} />
    </AreaStrings>
  );
}
