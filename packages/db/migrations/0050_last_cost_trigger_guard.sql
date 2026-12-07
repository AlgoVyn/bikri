-- PERF-H14: skip the redundant second UPDATE products in
-- products_last_cost_after_update when applyOps already wrote the up-to-date
-- cost_changed_at floor in the primary UPDATE.
DROP TRIGGER IF EXISTS products_last_cost_after_update;
CREATE TRIGGER products_last_cost_after_update
AFTER UPDATE OF last_cost ON products
FOR EACH ROW
WHEN NEW.last_cost IS NOT OLD.last_cost
  AND NEW.updated_at IS NOT OLD.updated_at
  AND NEW.cost_changed_at < MAX(
    COALESCE(NEW.updated_at, NEW.created_at),
    COALESCE(OLD.updated_at, 0)
  )
BEGIN
  UPDATE products
  SET cost_changed_at = MAX(
    cost_changed_at,
    COALESCE(NEW.updated_at, NEW.created_at),
    COALESCE(OLD.updated_at, 0)
  )
  WHERE tenant_id = NEW.tenant_id AND id = NEW.id;
END;
