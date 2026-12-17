-- Usage funnel and session length (still anonymous: a random per-tab id, no IP, account or device data).
-- first_seen: when this visible stretch of a tab started; the duration is recorded as a bucket count when it ends.
ALTER TABLE stats_presence ADD COLUMN first_seen timestamptz;
UPDATE stats_presence SET first_seen = last_seen;
ALTER TABLE stats_presence ALTER COLUMN first_seen SET NOT NULL;
ALTER TABLE stats_presence ALTER COLUMN first_seen SET DEFAULT now();
-- The admin dashboard reads stats_daily by day range.
CREATE INDEX IF NOT EXISTS stats_daily_day_idx ON stats_daily (day);
