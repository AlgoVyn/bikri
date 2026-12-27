-- 27 Dec 2026 review (CORE-H1, CORE-H2, CORE-M1, POS-H1): close the DB-level
-- gaps left by 0052. Trigger-only; SCHEMA_VERSION and CLIENT_SCHEMA_VERSION stay 12.
--
-- * `refund_return`/`void_return` rows must resolve to a same-tenant sale and be
--   positive restocks. Already-present `(tenant_id, id)` rows skip the cap trigger
--   so a lost-response restore chunk retry (`INSERT ... ON CONFLICT DO NOTHING`)
--   is a no-op instead of aborting in a BEFORE INSERT trigger.
-- * `corrects_id` is server-authored: it is only valid on a negative `entry_fix`
--   offset whose `ref_type` is `refund` or `void`.
-- * `sale_lines` bundle rows need a component product, and `bundle_id` must name
--   a product in the same tenant (the column deliberately has no composite FK).

DROP TRIGGER IF EXISTS stock_movements_restock_cap;
DROP TRIGGER IF EXISTS stock_movements_return_sign;
CREATE TRIGGER stock_movements_return_sign
BEFORE INSERT ON stock_movements
WHEN NEW.reason_code IN ('refund_return', 'void_return')
  AND NEW.qty_delta_milli < 0
BEGIN
  SELECT RAISE(ABORT, 'constraint failed: restock return must be positive');
END;

CREATE TRIGGER stock_movements_restock_cap
BEFORE INSERT ON stock_movements
WHEN NEW.reason_code IN ('refund_return', 'void_return')
  AND NEW.qty_delta_milli > 0
  AND NOT EXISTS (
    SELECT 1 FROM stock_movements e
    WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.id
  )
BEGIN
  SELECT RAISE(ABORT, 'constraint failed: restock return has no sale')
  WHERE (
    CASE NEW.reason_code
      WHEN 'refund_return' THEN (
        SELECT r.sale_id FROM refunds r
        WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.ref_id
      )
      WHEN 'void_return' THEN (
        SELECT v.sale_id FROM sale_voids v
        WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.ref_id
      )
    END
  ) IS NULL;

  SELECT RAISE(ABORT, 'constraint failed: refund restock exceeds sold quantity')
  WHERE COALESCE((
    SELECT SUM(m.qty_delta_milli)
    FROM refunds r CROSS JOIN stock_movements m
      ON m.tenant_id = r.tenant_id AND m.ref_id = r.id
     AND m.reason_code = 'refund_return'
     AND m.qty_delta_milli > 0
    WHERE r.tenant_id = NEW.tenant_id
      AND r.sale_id = (
        CASE NEW.reason_code
          WHEN 'refund_return' THEN (
            SELECT r2.sale_id FROM refunds r2
            WHERE r2.tenant_id = NEW.tenant_id AND r2.id = NEW.ref_id
          )
          WHEN 'void_return' THEN (
            SELECT v2.sale_id FROM sale_voids v2
            WHERE v2.tenant_id = NEW.tenant_id AND v2.id = NEW.ref_id
          )
        END
      )
      AND m.product_id = NEW.product_id
  ), 0)
  + COALESCE((
    SELECT SUM(m.qty_delta_milli)
    FROM refunds r CROSS JOIN stock_movements m
      ON m.tenant_id = r.tenant_id AND m.ref_type = 'refund' AND m.ref_id = r.id
     AND m.reason_code = 'entry_fix' AND m.qty_delta_milli < 0
    WHERE r.tenant_id = NEW.tenant_id
      AND r.sale_id = (
        CASE NEW.reason_code
          WHEN 'refund_return' THEN (
            SELECT r3.sale_id FROM refunds r3
            WHERE r3.tenant_id = NEW.tenant_id AND r3.id = NEW.ref_id
          )
          WHEN 'void_return' THEN (
            SELECT v3.sale_id FROM sale_voids v3
            WHERE v3.tenant_id = NEW.tenant_id AND v3.id = NEW.ref_id
          )
        END
      )
      AND m.product_id = NEW.product_id
  ), 0)
  + COALESCE((
    SELECT SUM(m.qty_delta_milli)
    FROM sale_voids v CROSS JOIN stock_movements m
      ON m.tenant_id = v.tenant_id AND m.ref_id = v.id
     AND m.reason_code = 'void_return'
     AND m.qty_delta_milli > 0
    WHERE v.tenant_id = NEW.tenant_id
      AND v.sale_id = (
        CASE NEW.reason_code
          WHEN 'refund_return' THEN (
            SELECT r4.sale_id FROM refunds r4
            WHERE r4.tenant_id = NEW.tenant_id AND r4.id = NEW.ref_id
          )
          WHEN 'void_return' THEN (
            SELECT v4.sale_id FROM sale_voids v4
            WHERE v4.tenant_id = NEW.tenant_id AND v4.id = NEW.ref_id
          )
        END
      )
      AND m.product_id = NEW.product_id
  ), 0)
  + COALESCE((
    SELECT SUM(m.qty_delta_milli)
    FROM sale_voids v CROSS JOIN stock_movements m
      ON m.tenant_id = v.tenant_id AND m.ref_type = 'void' AND m.ref_id = v.id
     AND m.reason_code = 'entry_fix' AND m.qty_delta_milli < 0
    WHERE v.tenant_id = NEW.tenant_id
      AND v.sale_id = (
        CASE NEW.reason_code
          WHEN 'refund_return' THEN (
            SELECT r5.sale_id FROM refunds r5
            WHERE r5.tenant_id = NEW.tenant_id AND r5.id = NEW.ref_id
          )
          WHEN 'void_return' THEN (
            SELECT v5.sale_id FROM sale_voids v5
            WHERE v5.tenant_id = NEW.tenant_id AND v5.id = NEW.ref_id
          )
        END
      )
      AND m.product_id = NEW.product_id
  ), 0)
  + NEW.qty_delta_milli > COALESCE((
    SELECT SUM(-s.qty_delta_milli)
    FROM stock_movements s
    WHERE s.tenant_id = NEW.tenant_id
      AND s.product_id = NEW.product_id
      AND s.reason_code = 'sale'
      AND s.qty_delta_milli < 0
      AND s.ref_id = (
        CASE NEW.reason_code
          WHEN 'refund_return' THEN (
            SELECT r6.sale_id FROM refunds r6
            WHERE r6.tenant_id = NEW.tenant_id AND r6.id = NEW.ref_id
          )
          WHEN 'void_return' THEN (
            SELECT v6.sale_id FROM sale_voids v6
            WHERE v6.tenant_id = NEW.tenant_id AND v6.id = NEW.ref_id
          )
        END
      )
  ), 0);
END;

DROP TRIGGER IF EXISTS stock_movements_corrects_id_guard;
CREATE TRIGGER stock_movements_corrects_id_guard
BEFORE INSERT ON stock_movements
WHEN NEW.corrects_id IS NOT NULL
  AND NOT (
    NEW.reason_code = 'entry_fix'
    AND NEW.qty_delta_milli < 0
    AND NEW.ref_type IS NOT NULL
    AND NEW.ref_type IN ('refund', 'void')
    AND NEW.ref_id IS NOT NULL AND NEW.ref_id <> ''
    AND length(NEW.corrects_id) BETWEEN 1 AND 64
  )
BEGIN
  SELECT RAISE(ABORT, 'constraint failed: invalid stock correction reference');
END;

DROP TRIGGER IF EXISTS sale_lines_bundle_product_required_insert;
DROP TRIGGER IF EXISTS sale_lines_bundle_product_required_update;
CREATE TRIGGER sale_lines_bundle_product_required_insert
BEFORE INSERT ON sale_lines
WHEN NEW.bundle_id IS NOT NULL AND NEW.product_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a bundle sale line needs a product');
END;
CREATE TRIGGER sale_lines_bundle_product_required_update
BEFORE UPDATE ON sale_lines
WHEN NEW.bundle_id IS NOT NULL AND NEW.product_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a bundle sale line needs a product');
END;

DROP TRIGGER IF EXISTS sale_lines_bundle_exists_insert;
DROP TRIGGER IF EXISTS sale_lines_bundle_exists_update;
CREATE TRIGGER sale_lines_bundle_exists_insert
BEFORE INSERT ON sale_lines
WHEN NEW.bundle_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM products p
    WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.bundle_id
  )
BEGIN
  SELECT RAISE(ABORT, 'sale_lines bundle_id is not a product');
END;
CREATE TRIGGER sale_lines_bundle_exists_update
BEFORE UPDATE ON sale_lines
WHEN NEW.bundle_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM products p
    WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.bundle_id
  )
BEGIN
  SELECT RAISE(ABORT, 'sale_lines bundle_id is not a product');
END;
