-- 0044_customer_contact_name.sql
--
-- Optional person to call for a company customer. `name` remains the
-- account/display name (the company name for a business), so existing rows keep
-- their meaning and old clients can still create/update customers without it.

ALTER TABLE customers ADD COLUMN contact_name TEXT NOT NULL DEFAULT ''
  CHECK (length(contact_name) <= 60);

UPDATE meta SET value = '11' WHERE key = 'schema_version';
