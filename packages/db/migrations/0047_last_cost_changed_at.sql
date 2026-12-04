-- API-M3: a direct `products.last_cost` edit on an untracked product must advance
-- `cost_changed_at`. Otherwise an offline sale that predates the edit looks like a
-- stale snapshot the till had already pulled, and is rejected forever. Stock-movement
-- triggers already set the same field from their movement timestamp; this trigger only
-- adds the catalogue-edit path.
CREATE TRIGGER products_last_cost_after_update
AFTER UPDATE OF last_cost ON products
FOR EACH ROW
WHEN NEW.last_cost IS NOT OLD.last_cost
  AND NEW.updated_at > OLD.updated_at
BEGIN
  UPDATE products
  SET cost_changed_at = MAX(cost_changed_at, COALESCE(NEW.updated_at, NEW.created_at))
  WHERE tenant_id = NEW.tenant_id AND id = NEW.id;
END;
