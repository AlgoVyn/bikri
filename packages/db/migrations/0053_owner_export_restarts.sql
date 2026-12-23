-- R17/F7 follow-up (23 Dec second review): persist consumed owner-export tokens and
-- their stored restart responses server-side. Each source token can restart once,
-- repeated submissions return the identical stored response even after later edits,
-- and the three-restart cap is enforced across the original export session. The table
-- is operational (tenant-scoped, deleted with the tenant/restore purge), not part of
-- shop snapshots or exports. SCHEMA_VERSION and CLIENT_SCHEMA_VERSION stay 11.
CREATE TABLE owner_export_restarts (
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  id            TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  attempt       INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  response_json TEXT NOT NULL CHECK (json_valid(response_json)),
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, session_id, attempt)
) STRICT;
CREATE INDEX owner_export_restarts_session
  ON owner_export_restarts (tenant_id, session_id);
CREATE INDEX owner_export_restarts_created
  ON owner_export_restarts (created_at);
