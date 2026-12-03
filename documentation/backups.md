# Backups

## Overview

The `chatroach` database is backed up to Google Cloud Storage by **CockroachDB native scheduled BACKUP**: a full backup every week and an incremental every day, so a restore can reach any point in the last 35 days (`RESTORE FROM LATEST IN ...` restores the newest). CockroachDB authenticates to GCS via **GKE Workload Identity** — no static service-account key on disk.

| Env | Schedule | Bucket | Retention | Identity |
|---|---|---|---|---|
| Production (`vprod`) | full `@weekly`, incremental `@daily`, `revision_history` | `gs://vlab-research-crdb-backups` (europe-west1) | 42-day lifecycle delete (restores reach ≥ 35 days), 7-day soft delete | KSA `gbv-cockroachdb` → GSA `cockroachdb-backup@toixotoixo.iam.gserviceaccount.com` via WI |
| Staging (`vstag`) | not yet wired (deferred until staging CRDB is healthy) | will be `gs://vlab-research-crdb-backups-staging` | 90 days | will be `cockroachdb-backup-staging@` |

Each weekly full starts a collection at `gs://vlab-research-crdb-backups/<YYYY>/<MM>/<DD-HHMMSS.SS>/`; that week's incrementals are added to the newest collection. A collection contains a `BACKUP-LOCK-*` marker, a `data/` tree of SST files, and a `progress/` tree of checkpoints. Sizes here shrink as the index cleanup in [`cockroachdb-storage.md`](./cockroachdb-storage.md) proceeds. As of `2026-07-26` (after Tier 1 Phase 1) the `chatroach` logical total is **432.2 GiB**, dominated by `messages` at 378.6 GiB, `responses` at 38.6 GiB, `states` at 11.1 GiB. Before that cleanup it was ~672 GB logical / ~545 GB compressed in GCS, with `messages` at 624 GB.

### Replaces the legacy dumper

The previous `dumper` CronJob ran `cockroach dump chatroach` from a `cockroachdb/cockroach:v20.1.4` image, gzipped to `gs://vlab-research-backups/gbv-india/`, and authenticated with a static GCP service-account key (`gbv-dumper@`, mounted via the `gbv-dumper-keys` secret). It is being retired because:

- `cockroach dump` was removed in CRDB v23.1; the cluster runs v24.1.28. The deprecated wire-protocol path still works against newer servers but receives no fixes.
- Static GCP keys on disk are a security regression vs. Workload Identity.
- Native scheduled BACKUP gives PITR, restore-from-latest, and `SHOW BACKUP` introspection that gzipped SQL dumps don't.

**Retired 2026-07-21** — after confirming the native scheduled BACKUP is `ACTIVE` and landing daily (collections through `2026/07/21`). The IaC + live teardown is done; see **Dumper teardown** below for exactly what was removed and the residual GCP-side cleanup deferred to ~day 60.

## Where the schedule actually lives

`CREATE SCHEDULE FOR BACKUP` registers the schedule in CockroachDB's system tables. When it fires, the BACKUP job is executed by **the CockroachDB cluster itself** — one of the StatefulSet pods is elected as executor for that job. There is no separate scheduler identity. That's why annotating the StatefulSet's KSA (`gbv-cockroachdb`) is sufficient: the BACKUP job picks up the pod's ambient identity through the metadata server.

This is what `AUTH=implicit` in the `INTO` URL means: use ambient GKE/GCE metadata-server credentials. With Workload Identity, those credentials are the GSA token. No `CREDENTIALS=` URL parameter and no key file are involved.

**Gotcha**: `AUTH=implicit` does not work from outside the cluster. Running `cockroach sql` on a laptop and issuing `BACKUP INTO 'gs://...?AUTH=implicit'` will either fail (no metadata server) or use your laptop's `gcloud` identity (which lacks the bucket binding). For ad-hoc operations, `kubectl exec` into `gbv-cockroachdb-0` and use the in-pod `cockroach sql`.

## How the schedule gets created

Two pieces, kept deliberately separate:

1. **The KSA → GSA annotation** lives in `devops/values/production.yaml` under `cockroachdb.statefulset.serviceAccount.annotations`. This is what gives the StatefulSet pods the `cockroachdb-backup@` identity at the metadata-server layer. Helm-managed because it's chart configuration.

2. **The schedule itself** lives in `devops/migrations/prod/16-chatroach-weekly-full-backup.sql` and is applied like every other DB migration:

   ```bash
   ./devops/run-prod-migration.sh devops/migrations/prod/16-chatroach-weekly-full-backup.sql
   ```

   It's under `migrations/prod/` (not the top-level `migrations/`) because dev/test runs a single-node CRDB without GCS access — `CREATE SCHEDULE FOR BACKUP` validates the destination at create time and fails there. The bulk dev runners (`Makefile` `test-db`, `scripts/bootstrap-fly.sh`) glob `migrations/*.sql` and skip the subdirectory. See `devops/migrations/prod/README.md` for the full convention.

   Migration 16 creates schedule `chatroach_backup` (`CREATE SCHEDULE IF NOT EXISTS`, which registers two schedules: the weekly full and the daily incremental) and then drops migration 15's daily-full `chatroach_scheduled_backup`. Re-running it is a no-op. To change the schedule, write a new migration that creates the replacement first and drops the old label second, so a failed create leaves the old one running. Because the bucket already holds backups, a new schedule needs the `ignore_existing_backups` option.

   The bucket's lifecycle age (`retention_days` in `infra/envs/prod/main.tf`) must stay at least a week longer than the restore window you want, because a full is needed by the six incrementals after it.

This keeps schedule SQL alongside other DB schema changes (in `devops/migrations/`) instead of buried in a chart's `init.provisioning` block. Schedule changes get the same review and runner as any other migration.

## GCP-side resources (Terraform)

Managed by Terraform under `infra/envs/prod/`:

| Resource | Identifier |
|---|---|
| GCS bucket | `gs://vlab-research-crdb-backups` (europe-west1, 42-day lifecycle delete, uniform bucket-level access) |
| GCP service account | `cockroachdb-backup@toixotoixo.iam.gserviceaccount.com` |
| Bucket IAM binding | `roles/storage.objectAdmin` on the bucket → GSA (`google_storage_bucket_iam_member`, non-authoritative) |
| Workload Identity binding | `roles/iam.workloadIdentityUser` on the GSA → `serviceAccount:toixotoixo.svc.id.goog[vprod/gbv-cockroachdb]` |

State lives in `gs://vlab-research-tfstate`, prefix `envs/prod`. See `infra/README.md` for apply order, the IAM-resource-trap warning (`_iam_member` only — never `_binding` or `_policy`), and how to add a staging stack later.

**Not managed by Terraform**:

- **Cluster Workload Identity bootstrap** — cluster-level `--workload-pool=toixotoixo.svc.id.goog` and node-pool `--workload-metadata=GKE_METADATA` were enabled by hand on cluster `toixo` (region `europe-west1-b`). The node-pool flag triggers a rolling node recreation, which is why this step is out-of-band. Verify with:
  ```bash
  gcloud container clusters describe toixo --region=europe-west1-b --project=toixotoixo \
    --format='value(workloadIdentityConfig.workloadPool)'
  # → toixotoixo.svc.id.goog
  gcloud container node-pools describe bigpool --cluster=toixo --region=europe-west1-b --project=toixotoixo \
    --format='value(config.workloadMetadataConfig.mode)'
  # → GKE_METADATA
  ```
- **The KSA annotation on `gbv-cockroachdb`** — that's Helm chart configuration (`devops/values/production.yaml`), applied via `helm upgrade`. TF could in principle manage it, but the chart owns the KSA's lifecycle.
- **The legacy `gs://vlab-research-backups` bucket** — stays out of TF; manual deletion ~60 days after dumper retirement.

## Restoring a backup

### List available backups

```bash
kubectl exec -it gbv-cockroachdb-0 -n vprod -- \
  /cockroach/cockroach sql --insecure --host=gbv-cockroachdb-public \
  --execute="SHOW BACKUPS IN 'gs://vlab-research-crdb-backups?AUTH=implicit';"
```

### Inspect the latest backup

```bash
kubectl exec -it gbv-cockroachdb-0 -n vprod -- \
  /cockroach/cockroach sql --insecure --host=gbv-cockroachdb-public \
  --execute="SHOW BACKUP LATEST IN 'gs://vlab-research-crdb-backups?AUTH=implicit';"
```

### Restore into a side database (non-destructive)

Whole DB:

```sql
RESTORE DATABASE chatroach
  FROM LATEST IN 'gs://vlab-research-crdb-backups?AUTH=implicit'
  WITH new_db_name = 'chatroach_restore_test';

SELECT count(*) FROM chatroach_restore_test.<largest_table>;
DROP DATABASE chatroach_restore_test CASCADE;
```

Cheap drill (one small table — useful for routine "are bytes restorable" checks):

```sql
DROP DATABASE IF EXISTS chatroach_restore_test CASCADE;
CREATE DATABASE chatroach_restore_test;
RESTORE TABLE chatroach.users
  FROM LATEST IN 'gs://vlab-research-crdb-backups?AUTH=implicit'
  WITH into_db = 'chatroach_restore_test';
SELECT count(*) FROM chatroach_restore_test.users;
DROP DATABASE chatroach_restore_test CASCADE;
```

Restoring an arbitrary single table often hits foreign-key references to siblings that aren't being restored; pass `skip_missing_foreign_keys` to bypass:

```sql
RESTORE TABLE chatroach.credentials
  FROM LATEST IN 'gs://vlab-research-crdb-backups?AUTH=implicit'
  WITH into_db = 'chatroach_restore_test', skip_missing_foreign_keys;
```

`users` happens to have no out-FK so it's the easiest standalone drill target.

### Restore over the live database (destructive — coordinate first)

```sql
DROP DATABASE chatroach CASCADE;        -- ⚠️ destructive
RESTORE DATABASE chatroach FROM LATEST IN 'gs://vlab-research-crdb-backups?AUTH=implicit';
```

Don't do this without coordination — the app's running connections will fail.

### Point-in-time restore

`revision_history` is enabled, so PITR is available within CockroachDB's GC TTL window:

```sql
RESTORE DATABASE chatroach FROM LATEST IN 'gs://vlab-research-crdb-backups?AUTH=implicit'
  AS OF SYSTEM TIME '2026-01-15 12:00:00';
```

## Disabling / pausing the schedule

```sql
PAUSE SCHEDULES SELECT id FROM [SHOW SCHEDULES] WHERE label = 'chatroach_scheduled_backup';
RESUME SCHEDULES SELECT id FROM [SHOW SCHEDULES] WHERE label = 'chatroach_scheduled_backup';
DROP SCHEDULES SELECT id FROM [SHOW SCHEDULES] WHERE label = 'chatroach_scheduled_backup';  -- last resort
```

The schedule lives in CRDB's system tables, not in Helm. Removing the `init.provisioning` block from values **does not** remove the schedule — you must `DROP SCHEDULES` it manually.

## Adding staging

When staging CockroachDB is healthy:

1. Create `infra/envs/staging/` mirroring `infra/envs/prod/`. See `infra/README.md`.
2. Apply: creates `cockroachdb-backup-staging@` GSA, `gs://vlab-research-crdb-backups-staging`, IAM, and WI binding for `vstag/gbv-cockroachdb`.
3. Add the `serviceAccount.annotations` block to `devops/values/staging.yaml` under `cockroachdb.statefulset.serviceAccount` (same shape as `production.yaml`, different GSA email).
4. `helm upgrade gbv vlab -f values/staging.yaml -n vstag`.
5. Add a parallel migration `devops/migrations/prod/16-chatroach-scheduled-backup-staging.sql` (or run the existing prod SQL adapted to the staging bucket URL) and apply via `run-prod-migration.sh` against `vstag` — the runner currently hard-codes `vprod`, so adapt the script or run the SQL by hand against `vstag`.
6. Drop the staging `dumper:` block and the `gbv-dumper-keys` secret in the same teardown shape as prod.

## Dumper teardown

**Done 2026-07-21.** Precondition met: native scheduled BACKUP `ACTIVE`, daily
collections landing (through `2026/07/21`). What was removed:

1. ✅ Deleted the `dumper:` block from `devops/values/production.yaml` (replaced
   with a retirement comment).
2. ✅ Dropped the `dumper` dependency from `devops/vlab/Chart.yaml`, ran
   `helm dependency update` (Chart.lock regenerated), deleted
   `devops/vlab/charts/dumper-0.0.3.tgz`.
3. ✅ Live resources removed directly via `kubectl` (the CronJob, its Jobs/pods
   including one mid-run, **and the 4 leaked 200 Gi `*-dumper-scratch` PVCs =
   800 Gi reclaimed**). NB: the formal `helm upgrade gbv vlab -f
   values/production.yaml -n vprod` was intentionally **not** run in the same
   pass because `production.yaml` carried unrelated pending changes (replybot
   bump); run it with the next deploy to reconcile Helm's release state.
4. ✅ `kubectl delete secret gbv-dumper-keys -n vprod`.
5. ✅ N/A — `devops/accounts.sh` no longer references `gbv-dumper-keys` (already
   clean; the secret was a pre-existing out-of-band artifact).

Residual GCP-side cleanup (deferred, harmless in the meantime):

6. The legacy `gbv-dumper@toixotoixo.iam.gserviceaccount.com` GSA still has
   `objectAdmin` + `objectCreator` on `gs://vlab-research-backups`. Once the
   legacy bucket is gone (~day 60), delete the GSA with
   `gcloud iam service-accounts delete`.
7. Archive the sibling `vlab-research/dumper` repo with a README pointer here.
8. ~Day 60 — when nobody has needed a legacy SQL dump for ~30 days —
   `gcloud storage rm -r gs://vlab-research-backups/gbv-india/`.

## Media backup (MinIO -> GCS)

The MinIO `media` bucket holds researcher-uploaded assets, and we hold the only
copy (`exports-storage.md`). It is copied nightly into
`gs://vlab-research-media-backups` by the `minio-media-mirror` CronJob
(`devops/backup/minio-media-mirror.yaml`). Staging's `media-staging` bucket is
not backed up; its uploads are disposable.

| | |
|---|---|
| Schedule | `0 3 * * *` UTC |
| Mechanism | `gcloud storage rsync --recursive s3://media gs://vlab-research-media-backups`, then a check that every source key exists at the target; the run fails otherwise |
| Source identity | MinIO `media-backup` service account (Get + List on `media`). Keys in the `minio-media-mirror` secret, from the gitignored `devops/backup/.env-media-mirror`, written by `devops/minio/media-svcacct.sh production` |
| Target identity | KSA `minio/minio-media-mirror` → GSA `media-backup@toixotoixo.iam.gserviceaccount.com` via Workload Identity. `roles/storage.objectUser` and `roles/storage.legacyBucketReader` on this bucket only. No GCS key exists anywhere |
| Bucket | `europe-west1`, uniform bucket-level access, public access prevention enforced, versioned. Noncurrent versions are deleted after 30 days; there is no age-based delete. Terraform `prevent_destroy` |
| Deletes | Not propagated. An asset deleted in MinIO stays in the backup |
| Alerting | The generic `CronJobRepeatedlyFailing` / `CronJobNotSucceeding` rules (`devops/alerts/templates/cronjob-health.yaml`) cover it |
| Terraform | `infra/modules/media-backup`, composed in `infra/envs/prod/main.tf` |

### Object metadata must survive the copy

media-proxy serves `Content-Type` and `Content-Disposition` from **object
metadata**, not from the database, so a backup that keeps the bytes but drops
the metadata restores every file with the wrong headers and no original
filename.

`gcloud storage` carries both headers from S3 into GCS. **rclone does not**: its
GCS backend has no metadata support, so an rclone copy in either direction loses
`Content-Disposition`. Use `gcloud storage` for backup and for restore. After any
change to the job, check that both fields are present:

```bash
gcloud storage objects describe gs://vlab-research-media-backups/a/<uuid> \
  --format='yaml(content_type,content_disposition)'
```

### Checking it is running

```bash
kubectl get cronjob minio-media-mirror -n minio
kubectl get jobs -n minio -l app.kubernetes.io/name=minio-media-mirror
kubectl logs -n minio job/<job-name> | tail -3   # "source objects: N  target objects: N"
```

For an ad-hoc run: `kubectl create job --from=cronjob/minio-media-mirror <name> -n minio`.

### Restore

**Not yet rehearsed** — the rehearsal in `planning/media-backup.md` §4 is still
outstanding, and until it passes this is an untested backup. The intended path is
the reverse copy with the same tool, from a pod running as `minio/minio-media-mirror`
(for GCS read) with a MinIO credential that can write the target bucket:
`gcloud storage rsync --recursive gs://vlab-research-media-backups s3://<bucket>`.

## Verification

### Workload Identity is wired up correctly

```bash
kubectl run wi-test --rm -i --restart=Never -n vprod \
  --overrides='{"spec":{"serviceAccountName":"gbv-cockroachdb"}}' \
  --image=google/cloud-sdk:slim --pod-running-timeout=5m -- \
  bash -c "gcloud auth list && gcloud storage ls gs://vlab-research-crdb-backups/"
```

Active identity should print `cockroachdb-backup@toixotoixo.iam.gserviceaccount.com`. If it shows the node's default Compute SA (`<projectnumber>-compute@developer.gserviceaccount.com`), the node pool's `workloadMetadataConfig.mode` is not `GKE_METADATA` — see the GCP-side resources section. If it returns `AccessDeniedException` on the bucket, the IAM binding hasn't applied — re-check `infra/envs/prod` state.

(Note: `kubectl run --serviceaccount=` does not exist; the JSON `--overrides=` form above is the correct way to pin a KSA on a one-off pod.)

### Schedule is registered

```bash
kubectl exec -it gbv-cockroachdb-0 -n vprod -- \
  /cockroach/cockroach sql --insecure --host=gbv-cockroachdb-public --database=chatroach \
  --execute="SELECT id, label, schedule_status, next_run, recurrence FROM [SHOW SCHEDULES] WHERE label = 'chatroach_backup';"
```

Expect two rows: `@weekly` (the full) and `@daily` (the incremental), both `ACTIVE`. Until the first full of a new schedule finishes, the incremental shows `PAUSED: Waiting for initial backup to complete`.

### Backups are landing

```bash
gcloud storage ls -r gs://vlab-research-crdb-backups/ | head -20
gcloud storage du -s gs://vlab-research-crdb-backups
```

Expect a `<YYYY>/<MM>/<DD-HHMMSS.SS>/` collection layout (not flat `.sql.gz` files), with about six collections (one per weekly full) at steady state, each a ~104 GiB full plus its incrementals.

To inspect the latest backup's contents from inside the cluster:

```bash
kubectl exec -it gbv-cockroachdb-0 -n vprod -- \
  /cockroach/cockroach sql --insecure --host=gbv-cockroachdb-public --database=chatroach \
  --execute="SELECT object_name, object_type, size_bytes, rows FROM [SHOW BACKUP LATEST IN 'gs://vlab-research-crdb-backups?AUTH=implicit'] WHERE object_type = 'table' ORDER BY size_bytes DESC;"
```

### Restore drill (recommended quarterly)

A backup that hasn't been restored isn't a backup. The `users`-table drill in **Restoring a backup → Cheap drill** above takes seconds and proves the bytes-on-disk are restorable end-to-end. Run it on a recurring schedule, or after any infra change that touches IAM, WI, or the bucket.
