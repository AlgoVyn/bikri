-- R01/R03 (23 Dec review) + F2 follow-up: one restock cap shared by refund_return and
-- void_return, based on the sale's actual negative stock movements, plus a link from
-- server-authored correcting rows to the movement they offset so restore recovery can
-- exclude/recompute them without discarding manual adjustments. The incoming refund or
-- void document is resolved to its sale once and each document kind is summed through
-- partial indexes (never a full tenant stock_movements scan). Trigger/schema-additive
-- only; SCHEMA_VERSION and CLIENT_SCHEMA_VERSION stay 11.
ALTER TABLE stock_movements ADD COLUMN corrects_id TEXT;

-- Partial indexes for the new void-return and negative correction branches of the
-- shared trigger/lookup. Normal sale and refund movements are unchanged.
CREATE INDEX stock_movements_void_return
  ON stock_movements (tenant_id, ref_id, product_id, qty_delta_milli)
  WHERE reason_code = 'void_return' AND ref_id IS NOT NULL;
CREATE INDEX stock_movements_restock_correction
  ON stock_movements (tenant_id, ref_type, ref_id, product_id, qty_delta_milli)
  WHERE reason_code = 'entry_fix' AND qty_delta_milli < 0;

DROP TRIGGER IF EXISTS stock_movements_refund_restock_cap;
DROP TRIGGER IF EXISTS stock_movements_restock_cap;
CREATE TRIGGER stock_movements_restock_cap
BEFORE INSERT ON stock_movements
WHEN NEW.reason_code IN ('refund_return', 'void_return')
  AND NEW.qty_delta_milli > 0
  AND (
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
  ) IS NOT NULL
  AND COALESCE((
    SELECT SUM(m.qty_delta_milli)
    FROM refunds r CROSS JOIN stock_movements m
      ON m.tenant_id = r.tenant_id AND m.ref_id = r.id
     AND m.reason_code = 'refund_return'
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
  ), 0)
BEGIN
  SELECT RAISE(ABORT, 'constraint failed: refund restock exceeds sold quantity');
END;
