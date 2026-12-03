/*
 * Migration: Create native CockroachDB scheduled BACKUP for the chatroach database
 *
 * Replaces the legacy `dumper` CronJob (cockroach dump → gzip → gsutil) with a
 * native incremental BACKUP that writes to GCS, authenticated via GKE Workload
 * Identity (AUTH=implicit, no static keys).
 *
 * Prerequisites (must be in place before running):
 *   1. Workload Identity is enabled on cluster `toixo` and node pool `bigpool`
 *      uses `--workload-metadata=GKE_METADATA`.
 *   2. Bucket gs://vlab-research-crdb-backups exists in europe-west1 with
 *      90-day lifecycle delete (managed by Terraform: infra/envs/prod/).
 *   3. GSA cockroachdb-backup@toixotoixo.iam.gserviceaccount.com exists with
 *      roles/storage.objectAdmin on the bucket and a workloadIdentityUser
 *      binding to vprod/gbv-cockroachdb (Terraform).
 *   4. The chatroach KSA (`gbv-cockroachdb`) is annotated with
 *      iam.gke.io/gcp-service-account=cockroachdb-backup@... in
 *      devops/values/production.yaml AND helm upgrade has been run so the KSA
 *      object actually carries the annotation.
 *
 * Idempotent: CREATE SCHEDULE IF NOT EXISTS — re-running is a no-op.
 */

CREATE SCHEDULE IF NOT EXISTS chatroach_scheduled_backup
  FOR BACKUP DATABASE chatroach
  INTO 'gs://vlab-research-crdb-backups?AUTH=implicit'
  WITH revision_history
  RECURRING '@daily'
  FULL BACKUP ALWAYS
  WITH SCHEDULE OPTIONS
    first_run = 'now',
    on_execution_failure = 'retry',
    on_previous_running = 'wait';
