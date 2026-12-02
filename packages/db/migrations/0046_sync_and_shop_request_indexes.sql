-- L18: skip the product lookup when a quote-line update writes the same bundle_id,
-- and give the unfiltered operator request list its own created_at index.
DROP TRIGGER quotation_lines_bundle_exists_update;
CREATE TRIGGER quotation_lines_bundle_exists_update
BEFORE UPDATE OF bundle_id ON quotation_lines
WHEN NEW.bundle_id IS NOT NULL
  AND NEW.bundle_id IS NOT OLD.bundle_id
  AND NOT EXISTS (
    SELECT 1 FROM products p
    WHERE p.tenant_id = NEW.tenant_id
      AND p.id = NEW.bundle_id
  )
BEGIN
  SELECT RAISE(ABORT, 'quotation bundle_id is not a product');
END;

CREATE INDEX shop_requests_created_at ON shop_requests (created_at);
