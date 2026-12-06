-- Sessions expire after 90 idle days; last_seen_at (ms epoch) is when one was last used.
ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER;
-- Existing sessions count as seen now, so nobody is signed out by the deploy itself.
UPDATE sessions SET last_seen_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000;
