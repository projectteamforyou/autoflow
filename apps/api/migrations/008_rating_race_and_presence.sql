-- 1. Rating aggregate under concurrent votes. The trigger's UPDATE waited for a parallel vote on the same template, but
--    its sub-selects still ran on the snapshot taken before that vote committed, so the last writer stored a count and
--    sum without it. Lock the template first: the next statement in the function then sees every committed vote.
CREATE OR REPLACE FUNCTION atlas_ratings_aggregate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  tid text := COALESCE(NEW.template_id, OLD.template_id);
BEGIN
  PERFORM 1 FROM atlas_templates t WHERE t.id = tid FOR NO KEY UPDATE;
  UPDATE atlas_templates t
     SET rating_sum = COALESCE((SELECT sum(stars) FROM atlas_ratings r WHERE r.template_id = tid), 0),
         rating_count = (SELECT count(*) FROM atlas_ratings r WHERE r.template_id = tid)
   WHERE t.id = tid;
  RETURN NULL;
END;
$$;

-- Correct aggregates that already drifted.
UPDATE atlas_templates t
   SET rating_sum = a.s, rating_count = a.n
  FROM (SELECT x.id, COALESCE(sum(r.stars), 0)::int AS s, count(r.stars)::int AS n
          FROM atlas_templates x LEFT JOIN atlas_ratings r ON r.template_id = x.id GROUP BY x.id) a
 WHERE a.id = t.id AND (t.rating_sum, t.rating_count) IS DISTINCT FROM (a.s, a.n);

-- 2. stats_presence is a few hundred rows rewritten by every presence ping (~180,000 a day). The index on last_seen was
--    never worth reading at that size (the planner scans the table) and forced each ping to add index entries; without
--    it the update stays on its page (HOT).
DROP INDEX IF EXISTS stats_presence_seen_idx;
ALTER TABLE stats_presence SET (fillfactor = 50);

-- 3. Same columns as the front of the primary key (day, key).
DROP INDEX IF EXISTS stats_daily_day_idx;

-- 4. Housekeeping deletes email tokens by expiry (they were kept forever).
CREATE INDEX IF NOT EXISTS email_tokens_expires_idx ON email_tokens (expires_at);
