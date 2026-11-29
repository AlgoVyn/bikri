-- 0042_quote_history_guards.sql
--
-- CORE-M1 / CORE-L2 from the 2026-11-29 whole-codebase review: an operator
-- `/import` of a historical quotation must not trip the live `kind` of a
-- product that was converted after the line was quoted. Mirror the
-- `sale_lines` history predicate (`bundle_since`) and let the push checks
-- enforce the live kind on new edits. Also require a component product for a
-- bundle quotation line; without it the self/no-bundle probes evaluate NULL.

DROP TRIGGER quotation_lines_no_bundle_product_insert;
CREATE TRIGGER quotation_lines_no_bundle_product_insert
BEFORE INSERT ON quotation_lines
WHEN NEW.product_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM products p
    WHERE p.tenant_id = NEW.tenant_id
      AND p.id = NEW.product_id
      AND p.kind = 'bundle'
      AND COALESCE(p.bundle_since, p.updated_at) <= NEW.created_at
  )
BEGIN
  SELECT RAISE(ABORT, 'a bundle cannot be a quotation line');
END;

DROP TRIGGER quotation_lines_no_bundle_product_update;
CREATE TRIGGER quotation_lines_no_bundle_product_update
BEFORE UPDATE OF product_id ON quotation_lines
WHEN NEW.product_id IS NOT NULL
  AND NEW.product_id IS NOT OLD.product_id
  AND EXISTS (
    SELECT 1 FROM products p
    WHERE p.tenant_id = NEW.tenant_id
      AND p.id = NEW.product_id
      AND p.kind = 'bundle'
  )
BEGIN
  SELECT RAISE(ABORT, 'a bundle cannot be a quotation line');
END;

-- A bundle line without a component product cannot be validated by the push
-- checks (the self and no-bundle predicates become SQL NULL). `/import` must
-- reject it before it reaches a till.
CREATE TRIGGER quotation_lines_bundle_product_required_insert
BEFORE INSERT ON quotation_lines
WHEN NEW.bundle_id IS NOT NULL AND NEW.product_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a bundle quotation line needs a product');
END;

CREATE TRIGGER quotation_lines_bundle_product_required_update
BEFORE UPDATE ON quotation_lines
WHEN NEW.bundle_id IS NOT NULL AND NEW.product_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a bundle quotation line needs a product');
END;

-- `bundle_id` has no composite FK in 0036. Require a tenant-scoped product on
-- import; `checks/quotes.ts` still requires it to be a bundle on a live edit.
DROP TRIGGER quotation_lines_bundle_exists_insert;
CREATE TRIGGER quotation_lines_bundle_exists_insert
BEFORE INSERT ON quotation_lines
WHEN NEW.bundle_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM products p
    WHERE p.tenant_id = NEW.tenant_id
      AND p.id = NEW.bundle_id
  )
BEGIN
  SELECT RAISE(ABORT, 'quotation bundle_id is not a product');
END;

DROP TRIGGER quotation_lines_bundle_exists_update;
CREATE TRIGGER quotation_lines_bundle_exists_update
BEFORE UPDATE OF bundle_id ON quotation_lines
WHEN NEW.bundle_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM products p
    WHERE p.tenant_id = NEW.tenant_id
      AND p.id = NEW.bundle_id
  )
BEGIN
  SELECT RAISE(ABORT, 'quotation bundle_id is not a product');
END;
