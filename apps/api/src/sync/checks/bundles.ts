/**
 * Bundle sale and recipe checks (07 §6.2, D-229): split from applyOpsCheck so the
 * component-line, whole-bundle and recipe rules have one home. Called by `checkOp`.
 */
import type { Permission } from '@bikri/core';
import {
  type BundleItemRow,
  changedField,
  changedValue,
  key,
  type Lookups,
  overrideForLine,
  type ProductLookupRow,
  Reject,
} from '../applyOpsShared.ts';
import type { PushOp } from '../opSchema.ts';
import { deviceKnewAt } from './freshness.ts';

type BundleGroupIndex = {
  bundleItemsById: Map<string, PushOp>;
  bundleIdsByItemId: Map<string, Set<string>>;
  productsById: Map<string, PushOp>;
  productDeletes: Set<string>;
  recipesLook?: Lookups;
  recipes: Map<string, Map<string, number>>;
};

const bundleGroupIndexes = new WeakMap<readonly PushOp[], BundleGroupIndex>();

function bundleIndexFor(group: PushOp[]): BundleGroupIndex {
  let index = bundleGroupIndexes.get(group);
  if (index !== undefined) return index;
  const bundleItemsById = new Map<string, PushOp>();
  const productsById = new Map<string, PushOp>();
  const productDeletes = new Set<string>();
  for (const candidate of group) {
    if (candidate.tbl === 'bundle_items') {
      const id =
        candidate.kind === 'delete'
          ? String(candidate.row_id ?? '')
          : String(candidate.row?.id ?? '');
      if (id !== '') bundleItemsById.set(id, candidate);
      continue;
    }
    if (candidate.tbl === 'products') {
      if (candidate.kind === 'delete') {
        if (typeof candidate.row_id === 'string')
          productDeletes.add(candidate.row_id);
      } else if (
        typeof candidate.row?.id === 'string' &&
        !productsById.has(candidate.row.id)
      ) {
        productsById.set(candidate.row.id, candidate);
      }
    }
  }
  index = {
    bundleItemsById,
    bundleIdsByItemId: new Map(),
    productsById,
    productDeletes,
    recipes: new Map(),
  };
  bundleGroupIndexes.set(group, index);
  return index;
}

/**
 * The product state a same-group `products` op leaves (API-H2). `planOp` writes only
 * `changed_fields` for an existing master row, so the raw `op.row` must never carry an
 * unwritten `price`/`kind`/`track_stock` into a sale check in the same push. A stored
 * soft-delete is preserved; a product created by this push writes every supplied column.
 */
export function pushedProduct(
  look: Lookups,
  group: PushOp[],
  id: string,
): ProductLookupRow | undefined {
  const op = bundleIndexFor(group).productsById.get(id);
  if (!op?.row) return undefined;
  const stored = look.products.get(id);
  if (!stored) {
    const createdAt = Number(op.row.created_at ?? op.row.updated_at ?? 0);
    const updatedAt = Number(op.row.updated_at ?? op.row.created_at ?? 0);
    const kind = String(op.row.kind ?? 'simple');
    return {
      price: Number(op.row.price ?? 0),
      avg_cost: Number(op.row.last_cost ?? 0),
      last_cost: Number(op.row.last_cost ?? 0),
      track_stock: Number(op.row.track_stock ?? 0),
      updated_at: updatedAt,
      kind,
      bundle_since: kind === 'bundle' ? updatedAt || createdAt : null,
      deleted_at:
        op.row.deleted_at === null || op.row.deleted_at === undefined
          ? null
          : Number(op.row.deleted_at),
      pushed: true,
    };
  }
  const pick = <K extends keyof ProductLookupRow>(
    field: K,
  ): ProductLookupRow[K] => changedValue(op, field, stored[field]);
  const updatedAt = Number(op.row.updated_at ?? stored.updated_at);
  const kind = String(pick('kind'));
  return {
    price: Number(pick('price')),
    // `avg_cost` is server-managed and never written from a client row.
    avg_cost: stored.avg_cost,
    last_cost: Number(pick('last_cost')),
    track_stock: Number(pick('track_stock')),
    // `planOp` always writes updated_at for an existing row.
    updated_at: updatedAt,
    kind,
    bundle_since:
      kind === 'bundle'
        ? stored.kind === 'bundle'
          ? stored.bundle_since
          : updatedAt
        : null,
    deleted_at: stored.deleted_at ?? (pick('deleted_at') as number | null),
    pushed: true,
  };
}

/**
 * The recipe-row state this push actually leaves. `planOp` writes only `changed_fields`
 * for an existing master row and never clears a stored non-null `deleted_at`, so the raw
 * op row must not be used to decide whether a row is active or which component it points
 * at. A new row (`base_rev = 0`) writes every supplied column.
 */
export function effectiveBundleItem(
  look: Lookups,
  group: PushOp[],
  id: string,
): BundleItemRow | undefined {
  const stored = look.bundleItemRows.get(id);
  const pushed = bundleIndexFor(group).bundleItemsById.get(id);
  if (pushed === undefined) return stored;
  if (pushed.kind === 'delete') {
    return stored === undefined
      ? undefined
      : {
          ...stored,
          deleted_at:
            stored.deleted_at ?? Number(pushed.created_at ?? Date.now()),
        };
  }
  const row = pushed.row;
  if (row === undefined) return stored;
  if (stored === undefined) {
    return {
      id,
      bundle_id: String(row.bundle_id ?? ''),
      component_product_id: String(row.component_product_id ?? ''),
      qty_milli: Number(row.qty_milli ?? 0),
      sort_order: Number(row.sort_order ?? 0),
      updated_at: Number(row.updated_at ?? row.created_at ?? 0),
      deleted_at: row.deleted_at == null ? null : Number(row.deleted_at),
    };
  }
  const pick = (field: keyof BundleItemRow): unknown =>
    changedValue(pushed, field, stored[field]);
  return {
    ...stored,
    bundle_id: String(pick('bundle_id')),
    component_product_id: String(pick('component_product_id')),
    qty_milli: Number(pick('qty_milli')),
    sort_order: Number(pick('sort_order')),
    updated_at: Number(row.updated_at ?? stored.updated_at),
    // A stored soft delete is never resurrected; `deleted_at` only becomes non-null
    // when the op explicitly writes it.
    deleted_at:
      stored.deleted_at ??
      (changedField(pushed, 'deleted_at') && row.deleted_at != null
        ? Number(row.deleted_at)
        : null),
  };
}

/** Active component ids of a bundle after the recipe ops in this push. */
export function activeBundleComponents(
  look: Lookups,
  group: PushOp[],
  bundleId: string,
): Set<string> {
  return new Set(activeBundleRecipe(look, group, bundleId).keys());
}

/**
 * Active recipe of a bundle after the recipe ops in this push: component product id →
 * quantity per bundle. A delete has no row payload, so it is resolved through the stored
 * row (which used to be dead code and made a 20→20 swap count 21).
 */
export function activeBundleRecipe(
  look: Lookups,
  group: PushOp[],
  bundleId: string,
): Map<string, number> {
  const index = bundleIndexFor(group);
  if (index.recipesLook !== look) {
    // Re-index per lookup snapshot: `applyBundleChanges` mutates `look` between
    // groups, and tests may also pass a fresh `look` with the same `group`.
    index.recipesLook = look;
    index.recipes.clear();
    index.bundleIdsByItemId.clear();
    for (const id of index.bundleItemsById.keys()) {
      const previous = look.bundleItemRows.get(id);
      const state = effectiveBundleItem(look, group, id);
      const addFor = (targetBundleId: string | undefined) => {
        if (!targetBundleId) return;
        let ids = index.bundleIdsByItemId.get(targetBundleId);
        if (ids === undefined) {
          ids = new Set();
          index.bundleIdsByItemId.set(targetBundleId, ids);
        }
        ids.add(id);
      };
      addFor(previous?.bundle_id);
      addFor(state?.bundle_id);
    }
  }
  const cached = index.recipes.get(bundleId);
  if (cached !== undefined) return cached;

  const recipe = new Map<string, number>();
  for (const item of look.bundleRecipes.get(bundleId) ?? [])
    if (item.deleted_at === null)
      recipe.set(item.component_product_id, item.qty_milli);
  for (const id of index.bundleIdsByItemId.get(bundleId) ?? []) {
    const previous = look.bundleItemRows.get(id);
    const state = effectiveBundleItem(look, group, id);
    if (
      previous !== undefined &&
      previous.bundle_id === bundleId &&
      (state === undefined ||
        state.bundle_id !== bundleId ||
        state.component_product_id !== previous.component_product_id ||
        state.deleted_at !== null)
    )
      recipe.delete(previous.component_product_id);
    if (state === undefined || state.bundle_id !== bundleId) continue;
    if (state.deleted_at !== null) recipe.delete(state.component_product_id);
    else recipe.set(state.component_product_id, state.qty_milli);
  }
  index.recipes.set(bundleId, recipe);
  return recipe;
}

/** True when the product is deleted in this push or already deleted in D1. */
export function productDeletedInGroup(
  look: Lookups,
  group: PushOp[],
  productId: string,
): boolean {
  return (
    look.bundleDeleted.has(productId) ||
    bundleIndexFor(group).productDeletes.has(productId) ||
    look.current.get(key('products', productId))?.deleted_at != null
  );
}

const BUNDLE_FIELDS = [
  'bundle_id',
  'bundle_group',
  'bundle_name',
  'bundle_qty',
  'bundle_price',
  'bundle_discount',
  'bundle_component_qty_milli',
] as const;

/**
 * Bundle sale groups (04 §5): component lines only, all six fields set together,
 * same snapshot per group, quantity identity and group total. A fresh sale must match
 * the current recipe and bundle price; a stale/offline or reissued sale keeps its snapshot.
 */
export function checkBundleSaleGroups(
  look: Lookups,
  group: PushOp[],
  sale: Record<string, unknown>,
  lines: Record<string, unknown>[],
  entryAt: number,
  deviceSeenAt: number,
  devicePrevSeenAt: number,
  deviceEnrolledAt: number,
  allowed: (permission: Permission) => boolean,
): void {
  const n = (value: unknown) => Number(value ?? 0);
  const groups = new Map<string, Record<string, unknown>[]>();
  let bundleDiscountTotal = 0;
  for (const line of lines) {
    const set = BUNDLE_FIELDS.filter(
      (field) => line[field] !== null && line[field] !== undefined,
    ).length;
    if (set === 0) continue;
    if (set !== BUNDLE_FIELDS.length) throw new Reject('CONSTRAINT_FAILED');
    const bundleId = String(line.bundle_id);
    const bundleGroup = String(line.bundle_group);
    if (!bundleId || !bundleGroup || bundleId === line.product_id)
      throw new Reject('CONSTRAINT_FAILED');
    const groupLines = groups.get(bundleGroup);
    if (groupLines) groupLines.push(line);
    else groups.set(bundleGroup, [line]);
  }
  // A Void & Reissue may keep, remove, re-quantify or re-discount a bundle from the
  // replaced bill. A bundle that was not in the replaced bill (or whose recipe/price
  // changed) is a fresh sale and must pass the normal recipe/list-price checks.
  const replaced = sale.replaces_sale_id
    ? replacedBundleSnapshots(look, String(sale.replaces_sale_id))
    : [];
  const usedReplaced = new Set<number>();
  for (const bundleLines of groups.values()) {
    const first = bundleLines[0];
    if (!first) continue;
    const bundleId = String(first.bundle_id);
    const bundleQty = n(first.bundle_qty);
    const bundlePrice = n(first.bundle_price);
    const bundleDiscount = n(first.bundle_discount);
    const bundleName = String(first.bundle_name ?? '');
    bundleDiscountTotal += bundleDiscount * bundleQty;
    if (
      !Number.isSafeInteger(bundleQty) ||
      bundleQty <= 0 ||
      !Number.isSafeInteger(bundlePrice) ||
      bundlePrice < 0 ||
      !Number.isSafeInteger(bundleDiscount) ||
      bundleDiscount < 0 ||
      bundleDiscount > bundlePrice ||
      bundleName.length < 1 ||
      bundleName.length > 80
    )
      throw new Reject('CONSTRAINT_FAILED');
    let net = 0;
    const components = new Map<string, number>();
    for (const line of bundleLines) {
      if (
        line.bundle_id !== bundleId ||
        line.bundle_group !== first.bundle_group ||
        line.bundle_name !== first.bundle_name ||
        n(line.bundle_qty) !== bundleQty ||
        n(line.bundle_price) !== bundlePrice ||
        n(line.bundle_discount) !== bundleDiscount
      )
        throw new Reject('CONSTRAINT_FAILED');
      const perBundle = n(line.bundle_component_qty_milli);
      if (
        !Number.isSafeInteger(perBundle) ||
        perBundle <= 0 ||
        n(line.qty_milli) !== perBundle * bundleQty
      )
        throw new Reject('CONSTRAINT_FAILED');
      const productId = String(line.product_id ?? '');
      if (!productId || components.has(productId))
        throw new Reject('CONSTRAINT_FAILED');
      components.set(productId, perBundle);
      net += n(line.net);
    }
    if (net !== (bundlePrice - bundleDiscount) * bundleQty)
      throw new Reject('CONSTRAINT_FAILED');

    const matched = replaced.findIndex(
      (snapshot, index) =>
        !usedReplaced.has(index) &&
        snapshot.bundleId === bundleId &&
        snapshot.bundleName === bundleName &&
        snapshot.bundlePrice === bundlePrice &&
        sameComponents(snapshot.components, components),
    );
    if (matched >= 0) {
      usedReplaced.add(matched);
      continue;
    }

    const pushed = pushedProduct(look, group, bundleId);
    const product = pushed ?? look.products.get(bundleId);
    if (!product || String(product.kind ?? 'simple') !== 'bundle')
      throw new Reject('CONSTRAINT_FAILED');

    // API-M2: the recipe is fresh only when every stored row of it (including one that
    // was soft-deleted) was already visible to this device and does not postdate the sale.
    // Otherwise the snapshot the till sold is authoritative, exactly like the product row.
    const recipeSeen = (look.bundleRecipeHistory.get(bundleId) ?? []).every(
      (item) =>
        deviceKnewAt(
          Math.max(item.updated_at, item.deleted_at ?? 0),
          entryAt,
          deviceSeenAt,
          deviceEnrolledAt,
          devicePrevSeenAt,
        ),
    );
    const pushedInPush =
      pushed !== undefined || (product as { pushed?: boolean }).pushed === true;
    const fresh =
      recipeSeen &&
      (pushedInPush ||
        deviceKnewAt(
          Number(product.updated_at),
          entryAt,
          deviceSeenAt,
          deviceEnrolledAt,
          devicePrevSeenAt,
        ));
    // A non-matched reissue (changed price/recipe, or a bundle added to a non-bundle
    // bill) must pass the current checks even when the device's recipe copy is stale;
    // otherwise a cashier could bypass the price floor by changing the snapshot.
    if (fresh || sale.replaces_sale_id) {
      if (
        bundlePrice < Number(product.price) &&
        !allowed('catalog.edit') &&
        !bundleLines.some((line) =>
          overrideForLine(
            look,
            group,
            'sales',
            String(sale.id),
            String(line.id),
            bundlePrice,
          ),
        )
      )
        throw new Reject('FORBIDDEN');
      // The recipe after this push's own recipe ops, not only the stored one: creating a
      // bundle and selling it in one push must see the new components (API-M2).
      const recipe = activeBundleRecipe(look, group, bundleId);
      if (recipe.size < 1 || recipe.size > 20)
        throw new Reject('CONSTRAINT_FAILED');
      if (recipe.size !== components.size)
        throw new Reject('CONSTRAINT_FAILED');
      for (const [productId, qty] of recipe) {
        if (components.get(productId) !== qty)
          throw new Reject('CONSTRAINT_FAILED');
      }
    }
  }
  if (
    sale.bundle_discount_total !== undefined &&
    n(sale.bundle_discount_total) !== bundleDiscountTotal
  )
    throw new Reject('CONSTRAINT_FAILED');
}

function sameComponents(
  left: Map<string, number>,
  right: Map<string, number>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [productId, qty] of left)
    if (right.get(productId) !== qty) return false;
  return true;
}

/**
 * Bundle snapshots of the replaced bill, keyed by the bundle identity and the component
 * quantities per bundle. Quantity and discount differences are deliberately not part of
 * the identity: a reissue may re-quantify or re-discount an unchanged bundle.
 */
function replacedBundleSnapshots(
  look: Lookups,
  replacedId: string,
): {
  bundleId: string;
  bundleName: string;
  bundlePrice: number;
  components: Map<string, number>;
}[] {
  const byGroup = new Map<string, Record<string, unknown>[]>();
  for (const line of look.saleLinesBySale.get(replacedId) ?? []) {
    if (typeof line.bundle_group !== 'string') continue;
    const rows = byGroup.get(line.bundle_group);
    if (rows) rows.push(line as unknown as Record<string, unknown>);
    else
      byGroup.set(line.bundle_group, [
        line as unknown as Record<string, unknown>,
      ]);
  }
  const out = [];
  for (const lines of byGroup.values()) {
    const first = lines[0];
    if (!first) continue;
    const components = new Map<string, number>();
    for (const line of lines) {
      const productId = String(line.product_id ?? '');
      const perBundle = Number(line.bundle_component_qty_milli ?? 0);
      if (!productId || perBundle <= 0) continue;
      components.set(productId, perBundle);
    }
    if (components.size === 0) continue;
    out.push({
      bundleId: String(first.bundle_id),
      bundleName: String(first.bundle_name ?? ''),
      bundlePrice: Number(first.bundle_price ?? 0),
      components,
    });
  }
  return out;
}

/** The replacement bill's bundle groups, same bundle and same snapshot as the replaced bill. */
