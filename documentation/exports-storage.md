# Export Storage & Retention

CSV exports (full messages, chat logs, response exports — see
`full-messages-export.md` and `exporter/README.md`) are written to object storage under an `exports/`
prefix, gzip-compressed (see "Compression" below). In production the backend is a single-node MinIO (S3-compatible); the
exporter selects the backend via the `STORAGE_BACKEND` env var
(`google` → GCS, `s3` → MinIO, unset → dev no-op). See
`exporter/exporter/storage.py`.

## Request and status contract

Exports are initiated via `POST /api/v1/exports?survey=<name>` with the survey name as a query parameter.
The response body structure and status polling shape depend on the export type.

### Request bodies by export type

All requests are `POST /api/v1/exports?survey=<name>` and return `201 { status: "success", export_id: <uuid> }`.

#### `responses` (no `export_type`)

```json
{
  "pivot": boolean,
  "keep_final_answer": boolean,
  "drop_duplicated_users": boolean,
  "add_duration": boolean,
  "drop_users_without": string,
  "response_value": "response" | "translated_response",
  "metadata": [string]
}
```

When `export_type` is omitted, the export defaults to `"responses"` — one row per response event.
`metadata` is a **list of metadata keys** to project into columns (the UI splits a
comma-separated string); `response_value` is required when `pivot` is true.

#### `chat_log`

```json
{
  "export_type": "chat_log",
  "include_metadata": boolean,
  "include_raw_payload": boolean
}
```

A curated, deduplicated record of user-visible message exchanges. Both flags
default to `false` (`ChatLogExportOptions` in `exporter/exporter/main.py`;
`dashboard-client/src/containers/CreateChatLogExport`). An earlier revision of
this section listed the `responses` keys here; the exporter ignores them for
this type.

#### `full_messages`

```json
{
  "export_type": "full_messages",
  "event_groups": ["conversation", "referrals", "bails", "payments", "external_tracking", "retries", "system", "other"],
  "include_raw_json": boolean,
  "start_time": "2026-08-14T00:00:00Z",
  "end_time": "2026-08-15T00:00:00Z"
}
```

The raw stream of all classified events. Time bounds are optional; both default to unbounded. For details on the event classification model, see `documentation/full-messages-export.md`.

### Status response: `GET /exports/status` and `/exports/status/survey?survey=<name>`

Both endpoints return an array of export status rows, most recent first. Each row represents a single export attempt:

```json
[
  {
    "id": "550e8400-...",
    "user_id": "<email>",
    "survey_id": "<survey name>",
    "status": "Completed",
    "export_link": "https://storage.example.com/exports/...",
    "source": "responses",
    "options": { "pivot": true, ... },
    "updated": "2026-08-14T12:30:45.123Z",
    "retry_count": 0,
    "locked_at": null,
    "metadata": { ... }
  }
]
```

| Field | Type | Notes |
|-------|------|-------|
| `id` | UUID | Unique export id, returned by the `POST` and used to track this export across resubmissions |
| `user_id` | string | Caller's email |
| `survey_id` | string | Survey name |
| `status` | enum | One of: `Requested`, `Processing`, `Finished`, `Failed` (`exporter/exporter/main.py`, `exporter.py#set_export_status`). An export remains `Requested` until a worker claims it, is `Processing` while it runs, and ends `Finished` or `Failed`. There is no `Completed`. |
| `export_link` | string | Presigned S3 download URL when `status === "Finished"`. The URL is valid for **24 hours** after the export finishes. Before completion or on failure, this is a placeholder like `"Not Found"`. |
| `source` | string | The export type: `"responses"`, `"chat_log"`, or `"full_messages"` |
| `options` | object | The request body (minus `export_type`) stored as-is for audit and resumption |
| `updated` | timestamp | Last update time; used to identify stale exports for pruning |
| `retry_count` | integer | Number of times the exporter has retried this export (normally 0 unless a transient failure occurred) |
| `locked_at` | timestamp or null | When the exporter locked this row to begin processing; cleared when the status updates. Helps detect stalled jobs. |
| `metadata` | object | Progress counters (`users`, `batches`, `rows`, ...). `error` is set only once the export is `Failed`; a retry is `Requested` again with the previous attempt's `error` removed. |

**Polling behavior:** Exports are async: the exporter polls `export_status` for `Requested` rows (`exporter/exporter/main.py`, migration 16); nothing is published to Kafka. Callers should poll `/exports/status` or `/exports/status/survey` every few seconds until the export reaches a terminal status (`Finished` or `Failed`) and the `export_link` is valid. A `Finished` export's presigned URL is valid for 24 hours, so downloads must happen within that window.

**Agents:** the same contract is exposed as the MCP tools `start_export`
(options validated per `export_type` against the exporter's option models) and
`list_exports` (rows projected, `export_link` null until `Finished`); both go
through `api/exports/exports.service.js`, as the REST controller does. See
`documentation/agent-api.md` §9 "Data tools".

## Object keys are scoped by owner

Every export object is written at

```
exports/<owner prefix>/<survey_name><artifact>.csv.gz
```

where `<owner prefix>` is the first 16 hex characters of `sha256(email)` of the
researcher who requested it (`export_status.user_id`), and `<artifact>` is
empty for `responses`, `_chat_log` for `chat_log`, and
`_full_messages[_<start>_to_<end>]` for `full_messages`. The keys are built by
pure functions in `exporter/exporter/keys.py`.

**Why the owner is in the key.** `survey_name` is unique per researcher, not
globally (in production `default` alone has 8 owners). When keys were
`exports/<survey_name>*.csv`, two researchers exporting surveys with the same
name wrote the same object, and the earlier one's presigned link, still valid
for 7 hours, served the later one's respondent data (VIR-23,
`planning/exporter-key-collision.md`). Every exporter query was correctly
scoped by email; the flaw was entirely in the storage key.

**Why a hash, not the email or the user id.** The email would put PII into
presigned URLs, bucket listings and logs. `users.id` would need a lookup the
exporter does not otherwise do, while the email is already on the job row. The
prefix is an unsalted hash, so it separates owners without being a secret:
anyone who knows an email can compute it. That is acceptable because keys are
only ever reached through presigned URLs, never listed to researchers.

**Why the key is stable per (owner, survey, artifact).** Re-exporting the same
survey overwrites the owner's own previous object, which invalidates that
owner's earlier link. Adding `export_id` to the key would fix that too, but it
changes "latest export" semantics and was left as a separate product decision.

**The key must stay under `exports/`.** The lifecycle rule below matches on
that prefix, so a key outside it would never expire.

### The dashboard serves only links under the caller's own prefix

`listExports` (`dashboard-server/api/exports/exports.service.js`) is the only
path by which an export link reaches anyone: REST `GET /exports/status*` and
the MCP `list_exports` tool both go through it. It passes every row through
`withOwnedLink` (`exports.keys.js`, pure). The dashboard recomputes the same
owner prefix from the caller's email and serves a link only when its object
key begins `exports/<that prefix>/`. Anything else is replaced by the `Not Found`
placeholder, which the UI renders as no download button and the MCP returns as
`null`.

This check is on purpose, not redundant. The `export_status` row belonging
to the caller does not prove that the object behind its link does. Every link
issued before owner-scoped keys points at a shared `exports/<survey_name>*.csv`
object that any researcher with that survey name may since have overwritten, so
those links are refused. The two digests must agree: `test_keys.py` and
`exports.keys.test.js` pin the same values.

A side effect is that the dev backend's `"Base backend fake link"`, which is not
a URL, is also hidden.

## Compression: exports are gzip files

Every export type is gzip-compressed before it reaches object storage, and the
object name ends `.csv.gz`. Objects are uploaded with
`Content-Type: application/gzip` and **no** `Content-Encoding` header, so every
client (browser, curl, an agent) receives the `.gz` bytes as-is instead of some
decompressing them transparently and others not. Researchers gunzip the file.

The exporter writes the CSV straight through ISA-L's `igzip.open` (level 2 of
its 0-3, `open_export_file` in `exporter/exporter/exporter.py`). ISA-L is
Intel's gzip implementation. It writes standard gzip, compresses several times
faster than zlib at level 6, and the files come out no larger. Compression was
most of a large export's CPU time. The uncompressed CSV
never exists on the pod's disk and the gzip trailer is written when the file is
closed, before upload. The upload is a file upload, so memory does not depend on
export size. The Google backend uses the same content type.

## Lifecycle: exports are temporary

Exports are transient by design. After an export completes, the exporter hands
the dashboard a **presigned download URL that expires after 24 hours**
(`generate_link` in `storage.py`). The object itself, however, is not deleted by
the application — so without a retention policy, exports accumulate indefinitely
and eventually fill the MinIO volume.

Retention is therefore enforced **server-side by a MinIO bucket lifecycle
rule**, not by the app deleting files and not by any cron/manual step:

| Rule (`expire-exports-2d`, prefix `exports/`) | Effect |
|---|---|
| `Expiration: 2 days` | Objects are deleted 2 days after creation. The download link is dead after 24h, so the file always outlives its link by at least a day. |
| `AbortIncompleteMultipartUpload: 1 day` | Abandoned multipart uploads (orphaned parts left by failed large-CSV uploads) are reclaimed 1 day after initiation. |

Expiration is asynchronous — MinIO's scanner applies it on a periodic sweep
(~daily), so objects are removed *on or after* the day count, not at an exact
timestamp. That is fine for temp storage.

### Why a lifecycle rule, not per-object TTL

S3/MinIO has **no per-object, write-time TTL**. `x-amz-expiration` is a response
header computed from the bucket lifecycle config; a client cannot set expiry on a
`PUT`. The only write-time lever is object tagging combined with a tag-filtered
lifecycle rule, which is only worth it when different objects need different
TTLs. All exports share one TTL, so a single prefix-scoped rule is the correct,
idiomatic mechanism.

Lifecycle requires MinIO's erasure backend (`xl-single` for single-node,
identified by `xl.meta` files on disk). The legacy `filesystem` backend rejected
lifecycle (`GetLifecycle is not supported for filesystem`) and was removed in
`RELEASE.2022-10-29`; all current deployments use the erasure backend.

## Where the rule is defined (infrastructure as code)

The rule is applied declaratively by the exporter itself, in
`S3StorageBackend._ensure_lifecycle` (`exporter/exporter/storage.py`), called
from `_ensure_client` alongside the bucket-existence check.
`set_bucket_lifecycle` is idempotent, so it is safely re-applied on every export
and self-heals if the bucket is recreated. It is best-effort: a lifecycle API
error is logged (`log.warning`) but never fails an export.

There is intentionally **no** standalone `mc` command, Kubernetes Job, or CronJob
maintaining this — the policy lives with the code that writes the objects and is
applied on deploy.

## Deployment & volume sizing

MinIO is a hand-rolled deployment using the upstream MinIO image, pulled from
`quay.io/minio/minio` and pinned by digest (not the Bitnami helm chart). MinIO no
longer publishes to Docker Hub: `minio/minio` and `minio/mc` tags there do not
resolve, and a pod scheduled onto a node without a cached copy sits in
`ImagePullBackOff`. Every MinIO image in the repo (server, `mc` in the
service-account scripts and the mirror CronJob, local docker-compose) must use
`quay.io`. Its manifests live in `devops/minio/` (StatefulSet, Services,
Ingresses, ServiceMonitor) and are applied directly:

```
kubectl apply -f devops/minio/
```

The `minio-auth` Secret (root credentials, keys `root-user` / `root-password`) is
managed out-of-band and is not in the repo. The `devops/values/minio*.yaml`
Bitnami-style values files are **not** used by this deployment (they predate it /
relate to a possible future chart migration) — `devops/values/minio.yaml` is kept
in sync with `devops/minio/minio.yaml` by hand and says so at the top.

### Distributed, since media

It was a **single-node Deployment with one 25Gi RWO PVC** until media assets
arrived. It is now a **4-replica StatefulSet, one 50Gi PVC each**, erasure-coded
(`planning/media-abstraction.md` §4.2).

Exports never needed that: they are transient and regenerable from CockroachDB,
so losing a disk cost a re-run. **Media is unrecoverable by construction** — the
bucket holds the only copy of a researcher's uploaded file, and Meta offers no
download for an `attachment_id` — so a single disk stopped being an acceptable
floor. Exports get the redundancy as a side effect of sharing the cluster.

Two consequences worth knowing before touching it:

- **Usable capacity is half of raw.** With 4 drives MinIO defaults to EC:2 (2
  data + 2 parity shards), so 4 × 50Gi = 200Gi raw ≈ 100Gi usable. It survives
  the loss of any 2 drives or nodes and no more.
- **Changing the shape is destroy-and-recreate, not a migration.** MinIO cannot
  resize an erasure set, and a Deployment cannot become a StatefulSet in place.
  The conversion was safe *only* because exports are transient and the exporter
  recreates its bucket and lifecycle rule via `_ensure_client`. Once the media
  bucket holds real assets that is no longer true, and any further change
  requires a restore from the off-cluster mirror
  (`devops/backup/minio-media-mirror.yaml`). Growing capacity means growing the
  PVCs (`standard-rwo` expands online) or adding a server pool — never editing
  the replica count.

Capacity is now alerted on: see `documentation/alerting.md` §10. Metrics reach
Prometheus through `devops/minio/servicemonitor.yaml`; MinIO was not a target at
all before this.

### One MinIO, several buckets

A single MinIO instance in the `minio` namespace serves both environments, split
by bucket. All reach it in-cluster at `minio.minio.svc.cluster.local:9000`, and
the exporters also over `storage-api.vlab.digital`:

| Env | Bucket | Contents | Credential |
|---|---|---|---|
| `vprod` | `fly` | exports (2-day lifecycle) | MinIO **root** credentials |
| `vstag` | `staging` | exports (2-day lifecycle) | `staging-exporter` service account, scoped to `staging` |
| `vprod` | `media` | **permanent** media assets | three scoped accounts — see below |
| `vstag` | `media-staging` | **permanent** media assets | three scoped accounts — see below |

### The media buckets are deliberately outside the lifecycle rule

`media` / `media-staging` are separate buckets rather than a prefix beside
`exports/`, and they have **no lifecycle rule at all**. An asset URL is
permanently readable by anyone holding it, so nothing may expire objects out from
under a published survey. Different posture, different blast radius — and the
reason capacity alerting exists for media and not for exports.

They are also **fully private with no anonymous policy of any kind**. The only
read path is the media-proxy on `media.vlab.digital` (`media-proxy/README.md`).
MinIO's canned anonymous policies are traps: `download` grants `s3:GetObject`
*and* `s3:ListBucket` — exactly the enumeration it appears to prevent — and
`public` grants write.

Three scoped service accounts per media bucket, provisioned by
`devops/minio/media-svcacct.sh` from policy files checked in at
`devops/minio-media-*.json`:

| Account | Consumer | Grants |
|---|---|---|
| `<bucket>-writer` | dashboard-server | Get/Put/Delete on `<bucket>/*` |
| `<bucket>-reader` | media-proxy | Get on `<bucket>/*`, **no ListBucket** |
| `<bucket>-backup` | the mirror CronJob (`devops/backup/minio-media-mirror.yaml`) | Get + List (production only) |

The reader has no `ListBucket` because asset URLs are unguessable capability
URLs; the backup account is a separate identity precisely because the mirror
does need it. The mirror's GCS target is written under Workload Identity, so it
holds no credential for that side (`documentation/backups.md`). None of the three can reach the exports buckets.

The env-scoped split (`media` vs `media-staging`) mirrors the existing
`fly`/`staging` split and is **not** specified in the media plan — it is here
because a shared bucket would give a staging deploy `DeleteObject` on production
media, and would make staging test uploads permanent objects served from
`media.vlab.digital`.

Production using root credentials is legacy, not a pattern to copy — a scoped
service account per environment is the intended shape. Staging's is provisioned
declaratively by `devops/minio/staging-svcacct.sh`, which creates the bucket and
the service account (with an embedded policy granting object read/write plus
`Get/PutLifecycleConfiguration` on that bucket only), then writes the generated
credentials into the gitignored `exporter/.env-staging`. It runs `mc` inside the
cluster so the root credentials are read from `minio-auth` by the pod and never
touch a shell or the repo. Re-running it rotates the key pair.

The lifecycle rule requires `s3:PutLifecycleConfiguration` on the bucket — a
scoped policy that omits it leaves exports accumulating forever, silently, since
`_ensure_lifecycle` is best-effort.

Capacity is the StatefulSet's 4 x 50Gi PVCs, about 100Gi usable (see
"Distributed, since media"). Retention is 2 days and exports are gzip-compressed
because one uncompressed `full_messages` export of a large study reached 45 GB,
and two of them filled the volume to 90%. `standard-rwo` (GKE `pd.csi`) supports
online expansion, so growing the PVCs is a non-destructive apply.
