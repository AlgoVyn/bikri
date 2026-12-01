-- 0043_quote_bundle_update_trigger.sql
--
-- CORE-L2 from the 2026-12-01 whole-codebase review: the 0042
-- `quotation_lines_bundle_product_required_update` trigger had no `OF` list, so it
-- fired on every update. A legacy row imported before 0042 with `bundle_id` set and
-- `product_id` NULL could not even be soft-deleted. Narrow it to the two columns the
-- rule is about.

DROP TRIGGER quotation_lines_bundle_product_required_update;
CREATE TRIGGER quotation_lines_bundle_product_required_update
BEFORE UPDATE OF bundle_id, product_id ON quotation_lines
WHEN NEW.bundle_id IS NOT NULL AND NEW.product_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a bundle quotation line needs a product');
END;
