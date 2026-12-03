# Move object storage from MinIO to GCS

**Status (2026-12-03):** decided, not started. Owner: infra.

**Decision:** production and staging object storage moves from the in-cluster
MinIO to Google Cloud Storage, **reached over the S3 API**. MinIO is then
removed from the cluster. Local development keeps MinIO.

## Why

MinIO holds almost nothing, but it is sized for its worst day:

| | |
|---|---|
| Data stored (2026-12-03) | `fly` (prod exports) 2.3 GB, `media` 30 MB, `staging` and `media-staging` ~0 |
| Disk | 4 × 50 Gi `pd-balanced`, erasure-coded: ~100 GiB usable, **~$20/month** |
| Peak | 2026-11-28: a burst of exports took every drive from 4 to 48 GB, ~96 GB of ~100 usable. The 2-day lifecycle cleared it, but exports were a few GB from failing |
| Pods | 4 × (250m CPU, 512Mi) requested, plus the nightly media mirror |

MinIO's disks cannot shrink (resizing means destroy-and-restore,
`documentation/exports-storage.md` § "Distributed, since media"), and they
already proved too small once. GCS has no capacity to size: a 100 GB export
burst kept for 2 days costs about $0.13.

**What it saves:** ~$20/month of disk, ~1 vCPU and 2 GiB of memory requests
(relevant to any future node shrink, `planning/gcp-cost-reduction.md`), the
mirror CronJob, two public ingresses, and the capacity alert. New cost: under
$1/month of GCS storage. Download egress is billed either way.

## The approach: GCS behind the S3 API

`planning/media-abstraction.md` §4.1 rules that **no application component
depends on a cloud provider's SDK or identity system; storage is reached over
the S3 API and nothing else.** This plan keeps that rule. GCS's XML API is
S3-compatible when called with **HMAC keys**, so:

- **dashboard-server** (minio-js), **media-proxy** (minio-go) and the
  **exporter**'s `s3` backend (minio-py) change only configuration:
  `S3_ENDPOINT` / `S3_HOST` becomes `storage.googleapis.com`, and each gets an
  HMAC key pair in place of its MinIO key pair.
- The code stays vendor-neutral. Pointing it back at MinIO, or any other
  S3-compatible store, is again only configuration. That keeps the stack
  self-hostable on open source, which is why it is preferred over the GCS
  native SDK.
- The exporter's unused `google` backend (`GoogleStorageBackend`, which has no
  `generate_link` and no lifecycle) is **not** used. Delete it in this work so
  there is one backend, as §4.1 asks.

### What differs from MinIO

| Concern | MinIO today | GCS |
|---|---|---|
| Credentials | MinIO service accounts (`devops/minio/*-svcacct.sh`) | One GCP service account per role, each with an HMAC key; key secrets go to the same gitignored `.env` files and `devops/secrets.sh` |
| Per-bucket permissions | MinIO policy JSON (`devops/minio-media-*.json`) | Bucket IAM in Terraform. media-proxy must have **no list permission** (capability URLs); `roles/storage.objectViewer` includes list, so it gets a custom role with `storage.objects.get` only |
| Export expiry | The exporter applies a 2-day lifecycle rule itself (`_ensure_lifecycle`) | The S3 lifecycle call does not work against GCS. The rule moves to the bucket's Terraform (`age: 2` delete, abort incomplete multipart uploads after 1 day). The exporter needs a switch to skip `_ensure_lifecycle` and `make_bucket` (e.g. `S3_MANAGE_BUCKET=false`), defaulting to today's behaviour for MinIO |
| Export download links | Presigned via `storage-api.vlab.digital` | Presigned SigV4 URLs signed with the HMAC key, path-style `https://storage.googleapis.com/<bucket>/exports/…`. `isOwnedExportLink` (`dashboard-server/api/exports/exports.keys.js`) already handles path-style URLs; check it against a real one |
| Media URLs | `media.vlab.digital` → media-proxy → MinIO | **Unchanged.** media-proxy stays the only read path; only its backend moves. No published survey URL changes |
| Media backup | Nightly `gcloud storage rsync` MinIO → `vlab-research-media-backups` | See decision 2 |

## Buckets (Terraform, `infra/envs/prod`)

All in `europe-west1` (exports hold respondent data and stay in the EU),
uniform bucket-level access, public access prevention enforced,
`prevent_destroy`.

| Bucket | Replaces | Lifecycle | Soft delete | Writer | Reader |
|---|---|---|---|---|---|
| `vlab-research-exports` | MinIO `fly` | delete at 2 days | **off**: deleted exports are respondent data and should be gone | exporter (prod) | presigned links only |
| `vlab-research-exports-staging` | MinIO `staging` | delete at 2 days | off | exporter (staging) | presigned links only |
| `vlab-research-media` | MinIO `media` | none, permanent | 7 days (+ decision 2) | dashboard-server (prod) | media-proxy (prod), get only |
| `vlab-research-media-staging` | MinIO `media-staging` | none | 7 days | dashboard-server (staging) | media-proxy (staging), get only |

Service accounts: `exporter-prod`, `exporter-staging`, `media-writer-prod`,
`media-writer-staging`, `media-reader-prod`, `media-reader-staging`. None can
reach another's bucket, which keeps today's guarantee that nothing on the media
side can read exports. **The HMAC secrets are not created in Terraform** (they
would sit in the state bucket in plain text). A script in the style of
`devops/minio/media-svcacct.sh`, `devops/gcs-hmac.sh <role>`, creates a key with
`gcloud storage hmac create` and writes it straight into the gitignored `.env`.

## Steps

Staging goes first end to end; production repeats it.

1. **Prove the clients against GCS** (no cluster change). From a laptop, with a
   throwaway bucket and HMAC key, run each client's real operations:
   minio-py `fput_object` over the multipart threshold plus `get_presigned_url`
   (download the link with curl); minio-js `putObject` with Content-Type and
   Content-Disposition metadata; minio-go `GetObject` and `StatObject` reading
   that metadata back. Anything that fails here changes the plan before any
   environment does.
2. **Terraform** the four buckets, six service accounts, IAM and the custom
   get-only role. Create the HMAC keys with the script.
3. **Exporter change:** add the skip-bucket-management switch and delete
   `GoogleStorageBackend`. Release it.
4. **Staging exports:** point the vstag exporter at
   `vlab-research-exports-staging` (`exporter/.env-staging`, secrets, helm).
   Run each export type from the staging dashboard and download it.
5. **Staging media:** copy `media-staging` into GCS **with its metadata**
   (`gcloud storage rsync` from the S3 endpoint, as the mirror already does;
   check Content-Type and Content-Disposition on a sample afterwards). Switch
   vstag dashboard-server and media-proxy (`devops/values/staging.yaml`),
   upload one asset and fetch it and an old one through the staging media
   host, checking headers against `media-proxy/README.md` § "Headers it sets".
6. **Production exports:** same as step 4. Nothing to migrate: exports live
   2 days and their links 24 hours. Keep MinIO up at least 2 days so links
   handed out before the switch keep working.
7. **Production media:** announce a short upload freeze. Copy with metadata,
   switch dashboard-server and media-proxy, copy again to catch stragglers, and
   verify with a sample of real asset URLs from `media_asset` (every one must
   return 200 with the same Content-Type as before). Then lift the freeze.
8. **Remove MinIO** once production has run a week on GCS: the StatefulSet
   and its 4 PVCs, Services, the `storage-api` / `storage` ingresses, their
   NS1 DNS records, `minio-auth`, the ServiceMonitor, the MinIO capacity alert
   (`documentation/alerting.md` §10), the media mirror CronJob and its GSA, and
   `devops/minio/`. Keep a final snapshot of each PVC for 30 days.
9. **Docs:** rewrite `documentation/exports-storage.md` (backend, lifecycle,
   credentials), `documentation/backups.md` (media backup), `media-proxy/README.md`
   and `exporter/README.md` (configuration), and amend
   `planning/media-abstraction.md` §4.2. Docker Compose keeps MinIO for local
   development, and the docs say how to run any environment against MinIO.

Rollback at any step before 8 is configuration only: point `S3_ENDPOINT` back
at MinIO and restore the MinIO key pair. For media written after the switch,
copy GCS → MinIO first.

## Decisions needed

1. **Bucket names.** Proposed above; nothing depends on them yet.
2. **Media backup.** Today the mirror exists because MinIO held the only copy.
   In GCS, durability is no longer the risk; deletion is (dashboard-server can
   delete). Options:
   - **Object versioning** on `vlab-research-media`, keeping noncurrent versions
     for 90 days, plus soft delete. One bucket, no CronJob. Recommended.
   - Keep a nightly copy into `vlab-research-media-backups` with a separate
     identity, as now. Protects against a compromised project too, at the cost
     of keeping the CronJob.
3. **When.** Steps 1–3 are independent of everything else in flight. Media
   (steps 5 and 7) touches the send path through media-proxy: avoid doing it
   during a live study's send window.
