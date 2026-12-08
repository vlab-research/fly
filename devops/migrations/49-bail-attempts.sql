/*
 * Migration 49: per-person results of a bail run.
 *
 * bail_attempts holds one row per (userid, pageid) a run tried to send to,
 * written as the run goes. error is null on success. bail_events gains
 * users_targeted (matches left after the EXODUS_MAX_BAIL_USERS cap) and
 * finished_at (null while a run is unfinished or was interrupted).
 *
 * run_id has no ON DELETE action: bail_events is an audit log and nothing
 * deletes from it, so an attempted delete of a run that has attempts should
 * fail rather than silently drop them.
 *
 * Privileges: CockroachDB checks a foreign key as the writing user, so exodus
 * needs SELECT on bail_events (already held) to insert attempts, and UPDATE on
 * it to set finished_at. Readers mirror their grants on bail_events.
 *
 * Idempotent.
 */

ALTER TABLE chatroach.bail_events ADD COLUMN IF NOT EXISTS finished_at TIMESTAMPTZ;
ALTER TABLE chatroach.bail_events ADD COLUMN IF NOT EXISTS users_targeted INT;

CREATE TABLE IF NOT EXISTS chatroach.bail_attempts (
  run_id UUID NOT NULL REFERENCES chatroach.bail_events(id),
  userid STRING NOT NULL,
  pageid STRING NOT NULL,
  attempted_at TIMESTAMPTZ NOT NULL,
  error STRING,
  PRIMARY KEY (run_id, userid, pageid),
  INDEX idx_bail_attempts_userid (userid)
);

GRANT UPDATE ON TABLE chatroach.bail_events TO exodus;
GRANT SELECT, INSERT ON TABLE chatroach.bail_attempts TO exodus;
GRANT SELECT ON TABLE chatroach.bail_attempts TO chatreader;
GRANT SELECT ON TABLE chatroach.bail_attempts TO adopt;

-- Runs recorded before this migration are complete; without finished_at every
-- one would read as interrupted.
UPDATE chatroach.bail_events SET finished_at = timestamp
 WHERE event_type = 'execution' AND finished_at IS NULL;
