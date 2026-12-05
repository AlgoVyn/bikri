-- API-M1: keep the previous completed-pull watermark in addition to `last_seen_at`.
-- A tampered client can claim a sale happened just before the latest pull; the
-- previous pull proves which values it already had at that point. Null on existing
-- rows falls back to the old `last_seen_at` behaviour until the next pull.
ALTER TABLE devices ADD COLUMN prev_seen_at INTEGER;
