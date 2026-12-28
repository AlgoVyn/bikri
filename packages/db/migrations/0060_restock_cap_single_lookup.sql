-- 28 Dec 2026 performance review (M15): resolve the refund/void sale id once through a
-- materialised CTE instead of repeating the same `CASE NEW.reason_code` lookup in all
-- six restock-cap subqueries. Behaviour is unchanged; SCHEMA_VERSION stays 12.

DROP TRIGGER IF EXISTS stock_movements_restock_cap;
CREATE TRIGGER stock_movements_restock_cap
BEFORE INSERT ON stock_movements
WHEN NEW.reason_code IN ('refund_return', 'void_return')
  AND NEW.qty_delta_milli > 0
  AND NOT EXISTS (
    SELECT 1 FROM stock_movements e
    WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.id
  )
BEGIN
  WITH doc AS (
    SELECT CASE NEW.reason_code
      WHEN 'refund_return' THEN (
        SELECT r.sale_id FROM refunds r
        WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.ref_id
      )
      WHEN 'void_return' THEN (
        SELECT v.sale_id FROM sale_voids v
        WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.ref_id
      )
    END AS sale_id
  )
  SELECT CASE
    WHEN (SELECT sale_id FROM doc) IS NULL
      THEN RAISE(ABORT, 'constraint failed: restock return has no sale')
    WHEN (
      COALESCE((
        SELECT SUM(m.qty_delta_milli)
        FROM refunds r CROSS JOIN stock_movements m
          ON m.tenant_id = r.tenant_id AND m.ref_id = r.id
         AND m.reason_code = 'refund_return'
         AND m.qty_delta_milli > 0
        WHERE r.tenant_id = NEW.tenant_id
          AND r.sale_id = (SELECT sale_id FROM doc)
          AND m.product_id = NEW.product_id
      ), 0)
      + COALESCE((
        SELECT SUM(m.qty_delta_milli)
        FROM refunds r CROSS JOIN stock_movements m
          ON m.tenant_id = r.tenant_id AND m.ref_type = 'refund'
         AND m.ref_id = r.id
         AND m.reason_code = 'entry_fix' AND m.qty_delta_milli < 0
        WHERE r.tenant_id = NEW.tenant_id
          AND r.sale_id = (SELECT sale_id FROM doc)
          AND m.product_id = NEW.product_id
      ), 0)
      + COALESCE((
        SELECT SUM(m.qty_delta_milli)
        FROM sale_voids v CROSS JOIN stock_movements m
          ON m.tenant_id = v.tenant_id AND m.ref_id = v.id
         AND m.reason_code = 'void_return'
         AND m.qty_delta_milli > 0
        WHERE v.tenant_id = NEW.tenant_id
          AND v.sale_id = (SELECT sale_id FROM doc)
          AND m.product_id = NEW.product_id
      ), 0)
      + COALESCE((
        SELECT SUM(m.qty_delta_milli)
        FROM sale_voids v CROSS JOIN stock_movements m
          ON m.tenant_id = v.tenant_id AND m.ref_type = 'void'
         AND m.ref_id = v.id
         AND m.reason_code = 'entry_fix' AND m.qty_delta_milli < 0
        WHERE v.tenant_id = NEW.tenant_id
          AND v.sale_id = (SELECT sale_id FROM doc)
          AND m.product_id = NEW.product_id
      ), 0)
      + NEW.qty_delta_milli
    ) > COALESCE((
      SELECT SUM(-s.qty_delta_milli)
      FROM stock_movements s
      WHERE s.tenant_id = NEW.tenant_id
        AND s.product_id = NEW.product_id
        AND s.reason_code = 'sale'
        AND s.qty_delta_milli < 0
        AND s.ref_id = (SELECT sale_id FROM doc)
    ), 0)
      THEN RAISE(ABORT, 'constraint failed: refund restock exceeds sold quantity')
  END;
END;
