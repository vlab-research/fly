/*
 * Migration: weekly full + daily incremental BACKUP for chatroach
 *
 * Replaces migration 15's schedule (a full backup every day). A full is
 * ~104 GiB and takes 2.5–3 hours of cluster load; an incremental carries only
 * the day's changes. Restores reach back at least 35 days: the bucket's
 * lifecycle deletes objects at 42 days (infra/envs/prod), and a full must
 * outlive the six incrementals that depend on it.
 *
 * first_run is pinned to the next 00:00 UTC so the first full replaces the
 * daily full that migration 15 would have taken then. The incremental schedule
 * waits for that full to finish. ignore_existing_backups is required because
 * migration 15's fulls are already in the bucket; the new ones sit beside them.
 *
 * The CREATE runs before the DROP: cockroach sql stops at the first error, so
 * a failed CREATE leaves migration 15's schedule in place rather than none.
 * Idempotent: the CREATE is IF NOT EXISTS and the DROP matches only
 * migration 15's label, so re-running is a no-op.
 */

CREATE SCHEDULE IF NOT EXISTS chatroach_backup
  FOR BACKUP DATABASE chatroach
  INTO 'gs://vlab-research-crdb-backups?AUTH=implicit'
  WITH revision_history
  RECURRING '@daily'
  FULL BACKUP '@weekly'
  WITH SCHEDULE OPTIONS
    first_run = '2026-12-02 00:00:00+00',
    on_execution_failure = 'retry',
    on_previous_running = 'wait',
    ignore_existing_backups;

DROP SCHEDULES SELECT id FROM [SHOW SCHEDULES] WHERE label = 'chatroach_scheduled_backup';
