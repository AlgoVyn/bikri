-- 28 Dec 2026 performance review L6: this index is an exact prefix of the
-- UNIQUE (tenant_id, session_id, attempt) constraint, so every restart/cap lookup
-- already uses that unique index. Local/operational table only; schema version unchanged.
DROP INDEX IF EXISTS owner_export_restarts_session;
