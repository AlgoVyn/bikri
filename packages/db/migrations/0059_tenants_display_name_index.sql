-- 28 Dec 2026 performance review (L8): the operator tenant list sorts by display_name;
-- index it instead of building a temporary B-tree over every tenant.
CREATE INDEX IF NOT EXISTS tenants_display_name ON tenants (display_name);
