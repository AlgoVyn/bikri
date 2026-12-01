-- M18/H14: a bundle conversion must know whether the product ever had a stock
-- movement. `stock_movements` has no `(tenant_id, product_id)` index since 0021, so
-- the trigger scanned the whole tenant. Keep a flag on `products`, maintained by the
-- existing movement trigger (one UPDATE, no extra rows written), and check it in the
-- bundle guard instead.
ALTER TABLE products
  ADD COLUMN has_stock_movements INTEGER NOT NULL DEFAULT 0
  CHECK (has_stock_movements IN (0, 1));

UPDATE products
SET has_stock_movements = 1
WHERE (tenant_id, id) IN (
  SELECT tenant_id, product_id FROM stock_movements
);

DROP TRIGGER products_stock_after_movement;
CREATE TRIGGER products_stock_after_movement
AFTER INSERT ON stock_movements
BEGIN
  UPDATE products
  SET
    on_hand_milli = on_hand_milli + NEW.qty_delta_milli,
    has_stock_movements = 1,
    cost_changed_at = CASE
      WHEN NEW.qty_delta_milli > 0
        AND NEW.unit_cost IS NOT NULL
        AND NEW.unit_cost >= 0
        AND NEW.reason_code IN (
          'opening', 'purchase', 'received_godown', 'received_local', 'received_other'
        )
        THEN MAX(cost_changed_at, NEW.created_at)
      ELSE cost_changed_at
    END
  WHERE tenant_id = NEW.tenant_id AND id = NEW.product_id;
END;

DROP TRIGGER products_bundle_stock_movements;
CREATE TRIGGER products_bundle_stock_movements
BEFORE UPDATE OF kind ON products
WHEN NEW.kind = 'bundle'
  AND OLD.kind <> 'bundle'
  AND (OLD.on_hand_milli <> 0 OR OLD.has_stock_movements <> 0)
BEGIN
  SELECT RAISE(ABORT, 'a bundle cannot have a stock movement');
END;
