-- API-H3: cap cumulative refund restock movements per sale/product and index the
-- refund-return reference path used by the push lookup and the trigger. Server-authored
-- negative `entry_fix` rows (ref_type='refund') offset an over-refund race so net restock
-- stays bounded while the money event is still accepted as an over_refund conflict.
-- Index and trigger only; SCHEMA_VERSION and CLIENT_SCHEMA_VERSION stay 11.
CREATE INDEX stock_movements_refund_return
  ON stock_movements (tenant_id, ref_id, product_id, qty_delta_milli)
  WHERE reason_code = 'refund_return' AND ref_id IS NOT NULL;

CREATE TRIGGER stock_movements_refund_restock_cap
BEFORE INSERT ON stock_movements
WHEN NEW.reason_code = 'refund_return'
  AND NEW.qty_delta_milli > 0
  AND COALESCE((
    SELECT SUM(m.qty_delta_milli)
    FROM refunds r
    JOIN stock_movements m
      ON m.tenant_id = r.tenant_id
     AND m.ref_id = r.id
     AND m.ref_type = 'refund'
     AND (
       m.reason_code = 'refund_return'
       OR (m.reason_code = 'entry_fix' AND m.qty_delta_milli < 0)
     )
    WHERE r.tenant_id = NEW.tenant_id
      AND r.sale_id = (
        SELECT r2.sale_id FROM refunds r2
        WHERE r2.tenant_id = NEW.tenant_id AND r2.id = NEW.ref_id
      )
      AND m.product_id = NEW.product_id
  ), 0) + NEW.qty_delta_milli > COALESCE((
    SELECT SUM(sl.qty_milli)
    FROM sale_lines sl
    WHERE sl.tenant_id = NEW.tenant_id
      AND sl.sale_id = (
        SELECT r2.sale_id FROM refunds r2
        WHERE r2.tenant_id = NEW.tenant_id AND r2.id = NEW.ref_id
      )
      AND sl.product_id = NEW.product_id
  ), 0)
BEGIN
  SELECT RAISE(ABORT, 'constraint failed: refund restock exceeds sold quantity');
END;
