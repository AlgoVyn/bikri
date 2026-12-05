-- CORE-M1: a same-millisecond catalogue `last_cost` edit and a cross-till
-- field-merge/clock-skew edit must still advance `cost_changed_at`. The earlier
-- trigger only fired when `updated_at` moved forward, so a legitimate offline edit
-- could leave the freshness watermark at 0 and make later offline sales fail the
-- cost check forever. `applyOps` writes the explicit floor for same-millisecond
-- edits; this trigger covers the normal and backwards-timestamp cases.
DROP TRIGGER IF EXISTS products_last_cost_after_update;
CREATE TRIGGER products_last_cost_after_update
AFTER UPDATE OF last_cost ON products
FOR EACH ROW
WHEN NEW.last_cost IS NOT OLD.last_cost
  AND NEW.updated_at IS NOT OLD.updated_at
BEGIN
  UPDATE products
  SET cost_changed_at = MAX(
    cost_changed_at,
    COALESCE(NEW.updated_at, NEW.created_at),
    COALESCE(OLD.updated_at, 0)
  )
  WHERE tenant_id = NEW.tenant_id AND id = NEW.id;
END;

-- Backfill catalogue edits made before 0047. `0031` already repaired zero-movement
-- products whose average cost was 0 or equal to last_cost; this covers the remaining
-- edited case where the catalogue cost no longer matches the opening average.
UPDATE products
SET cost_changed_at = MAX(cost_changed_at, updated_at)
WHERE has_stock_movements = 0
  AND last_cost <> avg_cost
  AND cost_changed_at = 0;
