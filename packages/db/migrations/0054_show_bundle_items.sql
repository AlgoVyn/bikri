-- Shops can hide the individual items inside a bundle on all customer-facing
-- documents and shares while keeping the priced bundle header (screens/17, D-391).
-- Default 1 preserves the existing detailed bundle breakdown.
ALTER TABLE shop ADD COLUMN show_bundle_items INTEGER NOT NULL DEFAULT 1
  CHECK (show_bundle_items IN (0,1));

-- New wire field: the till and Worker must agree on schema 12.
UPDATE meta SET value = '12' WHERE key = 'schema_version';
