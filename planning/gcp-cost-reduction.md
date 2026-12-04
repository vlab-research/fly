# GCP Cost Reduction — Findings & Plan

**Project:** `toixotoixo`. **Cluster:** `toixo`, zone `europe-west1-b`, one pool
`bigpool` of 4 × `e2-highmem-4`, GKE 1.35, REGULAR channel. Neither the cluster
nor the node pool is in Terraform.

**Status (2026-12-03):**

- Quick wins 1–3 (`dropboxer`, ingress IP, Loki disk) — ✅ done 2026-10-01.
  Runbooks are under [Quick wins](#quick-wins-2026-10).
- Quick win 4 (orphaned PVCs) — ✅ done 2026-12-03, by hand (no file governed
  them). Nine PVCs no pod mounted and no StatefulSet would recreate, ~21 GB,
  ~$1.30/month: `vprod/datadir-db-cockroachdb-0`, `vprod/data-redis-redis-ha-server-0`,
  `vprod/redis-data-fly-redis-master-0`, and in `default` and `monitoring` the
  2020–21 `gbv-zookeeper`, `gbv-kafka` (×2), `gbv-cockroachdb`, `corona-agrius-redis`
  (its disk was already gone) and `prometheus-oper` Alertmanager claims. Each
  disk was snapshotted first (`gcloud compute snapshots list
  --filter=labels.reason=orphan-pvc-cleanup`, ~1.2 GB, ~$0.06/month); delete
  the snapshots after 2027-03-01 if nothing has needed them. `analytics/umami-backups`
  looks unattached but is mounted by its nightly CronJob, so it stays.
- **Billing export** — standard and detailed usage cost, switched on
  2026-12-02 (Console, billing account `01CA2F-134945-38E431`, into
  `toixotoixo:billing_export`). It has no API, so it is not in Terraform.
  Google backfilled it from 2026-10-31. See [The real bill](#the-real-bill-november-2026).
- **A. Cloud Logging** — ✅ applied 2026-12-01. Exclusion
  `k8s-container-logs-in-loki` on the `_Default` sink (`infra/envs/prod/logging.tf`).
  Loki retention 60 days (`devops/loki.yaml`, helm revision 3, 2026-12-03;
  90 days would have filled its 50Gi disk at the measured ~0.68 GB/day).
  Ingestion fell from 1–2.7 GiB/hour to ~0.02 GiB/hour at 2026-12-01 18:00 UTC:
  ~15 GiB/month, inside the 50 GiB free tier, so **~$0/month** (was $306).
- **B. Backups** — ✅ applied 2026-12-01. Weekly full + daily incremental
  (`devops/migrations/prod/16-chatroach-weekly-full-backup.sql`), bucket
  lifecycle 90 → 42 days. Soft delete kept (7 days): in steady state it holds
  ~0.1 TiB (~$2/month) and protects backups against deletion. First weekly full
  2026-12-02 (2¼ h); first incremental 2026-12-03 (4½ min).
- **C. `gbv-logs`** — ✅ deleted 2026-12-02. Its three sinks were deleted and
  a lifecycle rule (`age: 0`) emptied it; the empty bucket was then deleted by
  hand (it was never in Terraform). Soft delete bills its ~9 TiB until about
  2026-12-09. It held the only copy of GCP audit logs older than 400 days;
  long-term audit logs now go to `gs://vlab-research-audit-logs`
  (`documentation/audit-logs.md`).
- **D. Research buckets** — ✅ moved to Archive 2026-12-03 (`infra/envs/prod/research.tf`).
- **Where storage lands:** ~$480/month in November → ~$180 once `gbv-logs`
  and the switch-over's soft-deleted backups clear (~2026-12-09) → **~$50**
  once the last old daily full (2026-12-01) ages out at 42 days and its soft
  delete passes (~2027-01-19). Deleting old daily fulls early would save ~$50
  once, at the cost of restore points; not done.
- **Cluster shrink:** saves nothing on the bill until the compute commitment
  ends on **2027-09-22**: the commitment is already ~4 × `e2-highmem-4`. Do the
  memory and CPU work before then, so the cluster can change shape and the
  commitment can be resized at that date. 4 → 3 nodes remains the first move.
  See [Shrinking the cluster](#shrinking-the-cluster).
- **Disks** — the lever until 2027-09-22: ~$120–135/month, mostly the
  CockroachDB SSDs once the storage work shrinks their data. See
  [Disks](#disks-the-lever-until-2027-09).
- **Where the whole bill goes:** ~$600 (2027-01) → ~$470 (disks done) →
  ~$330–430 (after 2027-09-22). See [The road from here](#the-road-from-here).

CockroachDB has its own plans. Start at
[`documentation/cockroachdb-storage.md`](../documentation/cockroachdb-storage.md).
The priority order for CockroachDB work is in
[`cockroachdb-memory-and-topology-plan.md`](./cockroachdb-memory-and-topology-plan.md).

## The real bill (November 2026)

From the billing export, project `toixotoixo`, after credits:

| Service | November | 2026-11-28 | 2026-12-01 |
|---|---:|---:|---:|
| Compute Engine | $556 | $18.71/day | $17.68/day |
| Cloud Storage | $466 | $15.86/day | $15.87/day |
| Cloud Logging | $306 | $17.14/day | $5.13/day¹ |
| Networking | $19 | $0.61/day | $0.63/day |
| Kubernetes Engine | $0 (free-tier credit) | | |
| **Total** | **~$1,350** | **~$52/day** | **~$39/day** |

¹ The first eight hours of December UTC: the billing month starts at midnight
Pacific, so they still counted against November's spent free tier. $0 after.

Expected from mid-January: **~$600/month** (~$20/day): VMs ~$311 (the
commitment), disks ~$228, networking ~$35, storage ~$25 once the backup
savings settle, logging ~$0. Down ~$750/month from November. The "~$1,570" estimate below was list price
and over-counted; use the export.

Two things the estimate could not see:

- **The billing account is shared.** `newpress-ai` ($269 net in November) and
  `gen-lang-client-0960368275` ($195) are Gemini API spend, not Fly or vlab.
  Every spike in the account's daily cost is Gemini. Filter on
  `project.id = 'toixotoixo'`.
- **Compute has a 3-year Flexible Committed Use Discount until 2027-09-22.**
  See [The compute commitment](#the-compute-commitment). It already pays for
  the four nodes' vCPU and memory, so no node change lowers the bill before
  then.

## The bill, estimated from measured usage (2026-12-01)

Unit prices come from the Cloud Billing catalog API (europe-west1 list prices,
read 2026-12-01). Usage comes from `kubectl`, `gcloud compute disks list` and
Cloud Monitoring (`logging.googleapis.com/billing/bytes_ingested`,
`storage.googleapis.com/storage/total_bytes`).

| Line | Usage | Unit price | ≈ $/month |
|---|---|---|---:|
| Nodes | 4 × `e2-highmem-4` (16 vCPU, 128 GB) | $0.0240 /vCPU-h, $0.00322 /GB-h | **581** |
| Cloud Logging ingestion | 666 GiB / 30 days, 50 GiB free | $0.50 /GiB | **308** |
| CRDB backups bucket | `vlab-research-crdb-backups`, 10.75 TiB Standard | ~$0.020 /GiB | **220** |
| Old log sink bucket | `gbv-logs`, 8.84 TiB Standard, asia-south1 | ~$0.023 /GiB | **208** |
| CRDB disks | 4 × 240 GiB `pd-ssd` | $0.17 /GiB | 163 |
| Other PVs and boot disks | ~760 GiB mixed | $0.04–0.17 | ~60 |
| Old research buckets | `agrius-*`, `*-tweets-*`, `indeed-scrapes`: ~1.4 TiB | various | ~30 |
| **Estimated total** | | | **~1,570** |

Not included because it was not measured: network egress, the load balancer
forwarding rule, the GKE management fee (one zonal cluster is covered by the
free tier credit). The billing export would show them.

**What this changes:** the four nodes are ~37% of the estimate. Logging plus
the two big buckets are ~47% (~$736/month). None of those three needs any
CockroachDB work, and together they are worth more than any change to the node
pool.

## The compute commitment

From Console → Billing → Committed use discounts (read 2026-12-03;
`gcloud compute commitments list` cannot see it):

| | |
|---|---|
| Type | Compute Flexible CUD, scope global, billing account "Virtual Lab" |
| Commitment | **$0.4266/hour** (~$307–317/month) |
| Term | 3 years, ends **2027-09-22**. The console shows a term start of 2026-02-05, but the commitment's name says it was recommended on 2024-09-20; the end date is the one that matters |

What it means:

- **It cannot be cancelled, reduced or exchanged.** The fee is billed every hour
  whether or not anything uses it.
- **It is about the size of today's nodes.** 4 × `e2-highmem-4` cost ~$311/month
  at the discounted rate, ~$5 above the commitment. Any smaller shape (3 nodes,
  `standard-4`, custom) uses less than the commitment and still pays all of it.
  Until 2027-09-22 a node change saves at most that ~$5.
- **It covers only vCPU and memory.** Disks, networking and storage are billed
  on top and can still come down.
- **It applies across the billing account,** to Compute Engine, GKE Autopilot
  and Cloud Run in any project. Compute freed here is only a saving if
  something else on the account would use it.

Before 2027-09-22: finish the memory and CPU work and settle the next shape.
At 2027-09-22: change the node pool, then buy a new commitment (1-year is the
safer term) sized to the new floor, or none.

**Check renewal before 2027-08.** The console shows no auto-renew setting for
this commitment (2026-12-04). Resource-based commitments have an opt-in
auto-renew; Flexible ones are not known to renew, but confirm it on the
commitment's detail page or with Cloud Billing support well before the end
date, so it cannot roll over at today's size.

## The road from here

Monthly, after credits, steady state. Temporary costs (soft-deleted backups,
`gbv-logs`) left out.

| When | VMs | Disks | Networking | Storage | ≈ Total |
|---|---:|---:|---:|---:|---:|
| From 2027-01 | 311 (commitment) | 228 | 35 | 25 | **~600** |
| Disks done (MinIO → GCS, CockroachDB disks replaced) | 311 | ~95–110 | 35 | 25 | **~470** |
| After 2027-09-22, 3 × `e2-highmem-4`, 1-year resource CUD | ~275 | ~95 | 35 | 25 | **~430** |
| After 2027-09-22, 3 × `e2-standard-4`, 3-year Flexible CUD | ~175 | ~95 | 35 | 25 | **~330** |

1. **Now to 2027-09-22: disks.** Move MinIO to GCS (VIR-134) and replace the
   CockroachDB disks once the storage work has shrunk their data. See
   [Disks](#disks-the-lever-until-2027-09). Logging, backups, `gbv-logs` and
   the research buckets are done.
2. **Same period: memory and CPU.** Kafka heap, Cruise Control, CockroachDB
   range size, honest requests. This saves nothing yet; it decides how small
   the pool can be on 2027-09-22. Measure CPU over at least a week: the
   2026-12-01 reading was ~9.4 cores in use, a 2026-12-03 snapshot ~5.3.
3. **2027-09-22: change the node pool, then recommit.** Import the node pool
   into Terraform first. See [Shrinking the cluster](#shrinking-the-cluster).

**Renewal is where node savings can disappear.** Today's ~$311 is list price
less ~46% (3-year Flexible CUD). The same discount is not on offer for a
shorter term:

| Shape | List | 1-year resource CUD (~37%) | 3-year Flexible CUD (~46%) |
|---|---:|---:|---:|
| 4 × `e2-highmem-4` (today) | 581 | ~366 | ~314 |
| 3 × `e2-highmem-4` | 436 | ~275 | ~235 |
| 4 × `e2-standard-4` | 430 | ~271 | ~232 |
| 3 × `e2-standard-4` | 323 | ~203 | ~174 |

3 × `highmem-4` on a 1-year commitment saves only ~$36 against today. Real
savings need a smaller shape, a 3-year term, or both. A resource-based
commitment is for vCPU and GB in the region, so it stays valid if the shape
changes again within the term; a Flexible one is for dollars and follows usage
anywhere on the billing account. Check the discount rates at renewal: these
are the 2026 rates.

## Disks: the lever until 2027-09

The commitment fixes the VM bill until 2027-09-22. Disks are not covered by
it, and can come down now.

Persistent volumes on 2026-12-03 (`kubectl get pv`; node boot disks are
`pd-standard`, size not readable without `compute.disks.list`):

| Disks | Size | Type | ≈ $/month | Plan |
|---|---|---|---:|---|
| `vprod` CockroachDB | 4 × 240 Gi, 110–119 GB used each | `pd-ssd` | **~163** | Replace, below |
| MinIO | 4 × 50 Gi | `pd-balanced` | ~20 | Removed by VIR-134 (`planning/minio-to-gcs.md`) |
| Node boot disks | 4 × ? | `pd-standard` | ~10–18 | Only by recreating the node pool: do it with the 2027-09-22 change |
| Kafka | 3 × 100 Gi, ~36 GB used each (31-day topic retention) | `pd-standard` | ~13 | Leave: resizing means migrating each broker, for ~$8 |
| ZooKeeper, Loki, Redis, Umami, Grafana, Alertmanager, ntfy, staging | ~150 Gi | mixed | ~15 | Leave |
| **Total** | ~2,000 GB | | **~228** | |

### CockroachDB disks

At ~$0.17/GiB-month for `pd-ssd` and ~$0.10 for `pd-balanced`:

| Shape | ≈ $/month | Saves |
|---|---:|---:|
| Today: 4 × 240 GB `pd-ssd` | 163 | — |
| 4 × 240 GB `pd-balanced` | ~96 | ~67 |
| 4 × 160 GB `pd-ssd` | ~109 | ~54 |
| 4 × 160 GB `pd-balanced` | ~64 | ~99 |
| 4 × 120 GB `pd-balanced`, if the storage work about halves the data | ~48 | ~115 |

With MinIO gone too, disks fall from ~$228 to ~$95–110: about half.

Two conditions decide the shape:

1. **`pd-balanced` must keep up.** Its IOPS scale with size: ~3,000 + 6/GB,
   so ~3,700–4,000 at 120–160 GB, against ~7,200 for today's 240 GB `pd-ssd`
   (30/GB). Measure first: a week of read and write IOPS and throughput per
   CockroachDB disk, from Prometheus (`node_disk_*` or kubelet volume metrics)
   or Cloud Monitoring, with the weekly full backup inside the window. If the
   peak does not fit with headroom, keep `pd-ssd` and only shrink (~$55–80).
2. **Size for 3 nodes, not 4.** At RF3 on 3 nodes every store holds a replica
   of every range, ~4/3 of today's per-store data. Choose a size that fits
   that with ~40% free, so the disks are replaced once, not again on
   2027-09-22.

**How:** a persistent disk cannot shrink, and changing its type needs a new
disk, so each CockroachDB node gets a fresh one, one node at a time, after the
storage work has landed. To shrink, decommission the node, recreate its PVC
at the new size from a new StorageClass (in a repo file, per the IaC rule) and
let it re-replicate. A snapshot restore works only for a type change at the
same size: a snapshot cannot be restored onto a smaller disk. Wait for zero
under-replicated ranges between nodes. This is independent of the commitment
and can happen any time before 2027-09-22.

## Billing export to BigQuery

Still **not enabled** as of 2026-12-01: the dataset exists and is empty.


Destination dataset `toixotoixo:billing_export` (EU) is created by Terraform
(`infra/envs/prod`, 2026-10-03). Turning the export on has no API, so it is a
one-time console step for a billing admin on account `01CA2F-134945-38E431`
("Virtual Lab"):

1. Console → Billing → *Virtual Lab* → **Billing export** → **BigQuery export**.
2. **Standard usage cost** → Edit settings → project `toixotoixo`, dataset
   `billing_export` → Save.
3. **Detailed usage cost** → same project and dataset → Save. This adds
   per-resource rows (each disk, each node), which is what attributes cost to a
   workload.

Tables appear within a few hours. History before enabling is limited, so use
Billing → Reports in the console for the months before then.


## Off-cluster: the cheapest money

### A. Cloud Logging ingestion — ~$308/month

The cluster ships `SYSTEM_COMPONENTS` and `WORKLOADS` logs to Cloud Logging.
The `_Default` bucket keeps them for **3 days**, but ingestion is billed per GiB
whatever the retention, so the bucket is paid for in full and used for almost
nothing. `devops/LOGGING.md` already names Loki as the log of record.

Where the bytes come from (24 h to 2026-12-01, `k8s_container` only, 30.0 GiB):

| Container | GiB/day | Share |
|---|---:|---:|
| `vprod/replybot` | 25.8 | 86% |
| `vprod/message-worker` | 1.1 | 4% |
| `vstag/db` (CockroachDB) | 1.1 | 4% |
| `vprod/db` (CockroachDB) | 1.0 | 3% |
| everything else | ~1 | 3% |

Two moves, in order:

1. **Stop paying to ingest what Loki already keeps.** Add an exclusion for
   `resource.type="k8s_container"` to the `_Default` sink, or narrow the cluster
   to `SYSTEM_COMPONENTS`. First confirm that Loki receives replybot's logs:
   `devops/loki.yaml` once listed only `vlab-prod-payment`, but `LOGGING.md`
   says Loki holds everything. Neither the sink nor the cluster logging config
   is in a repo file yet, so per the IaC rule, import them into
   `infra/envs/prod` first and change them there.
2. **Find out why replybot writes 26 GiB/day.** That is ~3.3 GiB per pod per
   day. It costs more than the Cloud Logging bill: promtail uses ~280m CPU and
   fluentbit ~160m across the nodes, and Loki, which has no retention set, has
   filled 20 of 49 GB in two months, so it will be full around February 2027.
   Cutting the volume at the source fixes all three.

### B. CockroachDB backups — ~$220/month

`devops/migrations/prod/15-chatroach-scheduled-backup.sql` runs `@daily` with
`FULL BACKUP ALWAYS` and `revision_history`, and the bucket deletes after 90
days. That keeps ~90 full copies of the database (~120 GiB each). The bucket
also has 7-day soft delete, so ~7 more days of deleted fulls (~0.8 TiB) are
still billed.

Options (each needs a decision on how far back a restore must reach):

| Shape | Stored | ≈ $/month |
|---|---|---:|
| Today: daily full, 90 days | 10.75 TiB | 220 |
| Daily full, 14 days | ~1.7 TiB | ~35 |
| Weekly full + daily incremental, 35 days | ~0.7–1 TiB | ~15–20 |

Chosen: weekly full + daily incremental, 35-day reach (bucket lifecycle 42 days,
because a full must outlive its six incrementals). Applied 2026-12-01, see the
status above. Besides storage, it removes a ~104 GiB, 2.5–3 hour full backup
from every night's CockroachDB load, which counts toward the CPU headroom the
4 → 3 node move needs.

### C. `gbv-logs` — ~$208/month

8.84 TiB of Standard storage in **asia-south1**, created 2020-02, no lifecycle
rule. It grows ~85 GiB/month, so almost all of it is old. It is fed by three
sinks:

- `filtered-app-logs` — every log at `severity>=WARNING` except a few noisy
  patterns. This is the only one still writing.
- `gbv-replybot-logs` and `replybot-old` — both filter on cluster
  `gbv-production` and namespace `default`, which no longer exist, so they match
  nothing.

Decide what the bucket is for, then pick one:

- Delete it, plus the three sinks (~$208/month saved).
- Keep it and add a lifecycle rule moving objects older than 30 days to Archive
  (~$25/month). Archive has a 365-day minimum and charges for retrieval.

Either way, delete the two dead sinks. The bucket and sinks are not in
Terraform, so import them first.

### D. Old research buckets — ✅ moved to Archive 2026-12-03

Thirteen buckets (`agrius-*`, `bgse-datawarehousing-*`, `corona-tweets-*`,
`nandan-tweets-*`, `indeed-scrapes`), ~1.4 TiB. Unused, kept rather than
deleted. Imported into `infra/envs/prod/research.tf` with Archive as the
default class and a lifecycle rule moving every object to Archive:
~$30 → ~$3/month, plus ~$3.40 once for ~67,000 class changes. See
`documentation/research-buckets.md`.

## Shrinking the cluster

### Where it stands (measured 2026-12-01)

| | Requested | Actually used (`kubectl top`) | Allocatable (4 nodes) |
|---|---:|---:|---:|
| CPU | 7.7 cores | **9.4 cores** (node level) | 15.7 cores |
| Memory | 57.3 GiB | 73.8 GiB working set (includes page cache) | 110.9 GiB |

Biggest consumers:

| Workload | Pods | CPU req → used | Memory req → used |
|---|---:|---|---|
| `vprod/gbv-cockroachdb` | 4 | 0.8 → **5.35 cores** | 31.3 → 37.1 GiB |
| `default/kafka` brokers (`-Xmx4G`) | 3 | 0.75 → 0.76 | 12.0 → 13.5 GiB |
| `vprod/vlab-swoosh` (hourly CronJob) | 1 | 0 → 0.17 | **0 → 4.9 GiB** |
| `vprod/gbv-replybot` | 8 | 0.12 → 0.16 | 0.8 → 4.3 GiB |
| `default/kafka-cruisecontrol` | 1 | 0.03 → 0.01 | 0.75 → 3.4 GiB |
| `vstag` (all of staging) | — | 0.6 → 0.2 | 3.1 → 1.6 GiB |

Two things the July measurements missed:

- **CPU is the binding constraint for fewer nodes, not memory.** The July plan
  read CPU from *requests* (43%) and called it slack. CockroachDB requests
  200m per pod and uses ~1.3 cores. Real CPU use is ~60% of the pool.
- **Requests no longer describe the cluster.** CockroachDB's CPU request is about
  a seventh of its use. `vlab-swoosh` takes ~5 GiB every hour with no request.
  The tighter the packing, the more this matters.

### The arithmetic of the machine

On E2 the price of an `e2-highmem-4` is about half vCPU and half memory:

| Machine | vCPU | GB | $/month | Allocatable memory |
|---|---:|---:|---:|---:|
| `e2-highmem-4` | 4 | 32 | 145 | ~27.7 GiB |
| `e2-custom-4-24576` | 4 | 24 | 126 | ~20 GiB (estimate) |
| `e2-standard-4` | 4 | 16 | 108 | ~12.7 GiB (estimate) |

So `highmem` → `standard` saves $38 per node: **$151/month for the whole
pool.** It is the long path in the memory plan: range size, then the operator,
then v25.4 value separation, then CockroachDB at ~4 GiB per pod, which is steps
3–7 and several months of work.

**Removing one `e2-highmem-4` saves $145/month, plus $41 for its SSD.** That is
more money than the machine-type change, and it needs far less in front of it.

### Options

| Shape | Compute $/month | Saving | Feasible? |
|---|---:|---:|---|
| 4 × `highmem-4` (today) | 581 | — | — |
| 4 × `standard-4` | 430 | 151 | Only after CRDB ≤ ~4 GiB/pod (memory plan step 7) |
| **3 × `highmem-4`** | **436** | **145 + 41 SSD** | **CPU is the gate, see below** |
| 3 × `custom-4-24GB` | 379 | 202 + 41 | After 3 nodes is stable and memory is trimmed |
| 3 × `standard-4` | 323 | 258 + 41 | No: ~38 GiB allocatable, ~50 GiB requested |

The dollar figures above are list prices. Today's nodes are billed under the
commitment (~$311/month, not $581), and every shape here costs the full
commitment until 2027-09-22. The savings column is what each shape is worth
after that date, at list price, before any new commitment.

### Recommended path

1. **Land the range-size migration (memory plan step 3, migration 35).** It
   cuts replicas per node roughly 8–13× (~15,000 today). Raft ticks and
   replica housekeeping are the likely source of CockroachDB's 5.35 cores on
   4-vCPU nodes. Measure CRDB CPU before and after; that number decides step 3.
2. **Cut the noise, which also frees CPU.** Replybot's log volume (promtail and
   fluentbit CPU), Kafka at `-Xmx4G`/4 Gi per broker (try 1–2 GiB),
   `kafka-cruisecontrol` with self-healing (3.4 GiB, probably unnecessary at
   this scale), and real requests on CockroachDB and `vlab-swoosh`.
3. **Go from 4 to 3 nodes** once actual CPU fits 3 nodes with headroom. The
   target is ≤ ~8.5 cores used against 11.8 allocatable. Memory already fits:
   ~49 GiB requested against ~83 GiB allocatable.
   - CockroachDB goes from 4 to 3 nodes at RF3. Each node then holds a replica
     of every range: ~110 → ~145 GiB per store of 240, and lower once
     migration 29's GC lands.
   - Order: `cockroach node decommission` the node behind `gbv-cockroachdb-3`
     (the StatefulSet removes the highest ordinal) and wait for zero replicas on
     it. Then set `replicas: 3` in `devops/values/production.yaml`, delete
     `datadir-gbv-cockroachdb-3`, and resize `bigpool` to 3.
   - Hard anti-affinity stays. The trade-off in
     `documentation/cockroachdb-topology.md` is unchanged: no spare node, so a
     lost node leaves ranges under-replicated until it returns.
   - Kafka's three brokers end up one per node. Cruise Control's
     `min.insync.replicas: 3` means any broker outage stops writes. Check the
     topics' real `min.insync.replicas` before you rely on this.
   - The node pool is not in Terraform. Import it into `infra/envs/prod`
     first, so the resize is a file change.
4. **Time the shrink to 2027-09-22,** when the compute commitment ends
   (see [The compute commitment](#the-compute-commitment)). Steps 1–3 can be
   proven before then, but a smaller pool saves nothing while it runs. At the
   end date, size any new commitment to the new floor, not the peak: 1 year,
   covering only what the smallest planned shape needs.
5. **Continue the memory plan** (operator, v25.4, ~4 GiB per pod) and take
   `custom-4-24GB` or `standard-4` when the numbers allow. That is the last
   ~$60–110/month, not the first.

### Not worth it at this size

- **Spot node pool for stateless pods.** Spot E2 is ~46% off, but a second pool
  adds a node rather than removing one. The stateless pods (replybot, hermes,
  dashboard and the rest) total under 2 GiB requested.
- **Autopilot.** It bills per pod request. CockroachDB's real usage is far above
  its requests, so the requests would have to rise to the real numbers and the
  saving disappears.

## Open decisions

1. Who turns on the billing export (billing admin, console only)? Until it is on,
   rankings rest on list price.
2. `gbv-logs`: delete, or archive? How long must old warning logs be kept?
3. Backups: how far back must a restore reach (14 days, 35 days, 90 days)?
4. Cloud Logging: exclude workload logs entirely, or keep a narrow
   `severity>=ERROR` slice in Cloud Logging for alerting?
5. Is 3 nodes with no spare acceptable for production? It is the same
   no-spare posture as today, with one fewer CockroachDB node to lose.
6. Staging runs on the production pool (~3 GiB). Keep it there, or scale it to
   zero when idle?

## Quick wins (2026-10)

Each of these deletes live state that no repo file governs, so each needs an
explicit go-ahead. Run them by hand, and record the outcome here.

### 1. `dropboxer` — 1000 GB disk on a VM stopped since 2019-08-11

`g1-small` VM `dropboxer`, created 2019-07-22, last stopped 2019-08-11. Its
1000 GB `pd-standard` boot disk has been billed ever since. Nothing in the repo
references it. The contents are unknown, and the name suggests a Dropbox mirror,
so take an archive snapshot first (billed on used bytes only, not the 1000 GB):

```bash
gcloud compute snapshots create dropboxer-final-2026-10 \
  --source-disk=dropboxer --source-disk-zone=europe-west1-b \
  --snapshot-type=ARCHIVE --storage-location=europe-west1
# Wait for the snapshot to be READY before deleting.
gcloud compute snapshots describe dropboxer-final-2026-10 --format='value(status,storageBytes)'
gcloud compute instances delete dropboxer --zone europe-west1-b --delete-disks=all
```

Snapshot `dropboxer-final-2026-10` was started 2026-10-01.

### 2. Make the ingress IP permanent; release `vlab`

Ingress serves from `35.241.211.222`, an **ephemeral** address on the
ingress-nginx LoadBalancer. Recreating that Service would change the IP behind
every `*.vlab.digital` record on NS1. Separately, the static IP `vlab`
(34.77.32.208, reserved 2023-06-05) has no users and is billed while idle.

Staged:

- `infra/envs/prod/main.tf` — `google_compute_address.ingress` reserves
  `35.241.211.222` in place. Reserving an in-use ephemeral address promotes it,
  with no traffic interruption. `terraform plan`: 1 to add, 0 to change.
- `devops/ingress-nginx.yaml` — pins `controller.service.loadBalancerIP`. The
  render differs from the chart defaults in only that one line. The live release
  has no user-supplied values, so this is its first values file.

Apply, in this order:

```bash
cd infra/envs/prod && terraform apply
gcloud compute addresses list     # ingress-nginx: IN_USE
helm upgrade ingress-nginx ingress-nginx/ingress-nginx --version 4.10.1 \
  -n ingress-nginx -f devops/ingress-nginx.yaml
gcloud compute addresses delete vlab --region europe-west1
```

### 3. Loki: 600Gi disk, 7.2 GB used

Retention is 720h (30 days), so 7.2 GB is steady state; 50Gi leaves ~7×
headroom. The live release (`loki-stack` 2.6.5, revision 1, 2022-07) asks for
50Gi; the PVC was later expanded by hand to 600Gi.

`devops/loki.yaml` now matches the live release: `size: 50Gi`, and promtail
scrapes `vlab-prod-payment` and `^promtail.*` only. The file previously also
listed `vlab-prod-response`, which the live release has never scraped. **Whether
to collect it is an open question**, deliberately left out so the shrink changes
only the disk. `helm template` with the file renders identically to the live
values.

```bash
# A PVC cannot shrink, so recreate it. The last 30 days of logs are lost (accepted).
kubectl -n monitoring delete sts loki --cascade=orphan
kubectl -n monitoring delete pvc storage-loki-0
kubectl -n monitoring delete pod loki-0
helm upgrade loki grafana/loki-stack --version 2.6.5 -n monitoring -f devops/loki.yaml
kubectl -n monitoring get pvc storage-loki-0     # 50Gi, Bound
```

The old 600Gi disk's reclaim policy is `Delete`, so it goes with the PVC.

**Why it was a reinstall, not an upgrade.** The 2022 release carried a
`policy/v1beta1` PodSecurityPolicy in its stored release manifest. That API was
removed in Kubernetes 1.25, so both `helm upgrade` and `helm uninstall` failed on
it. `helm template` does not check API availability, so an offline render will
not catch this; use `kubectl apply --dry-run=server` on the render, or
`helm upgrade --dry-run=server`. The old release's objects and its
`sh.helm.release.v1.loki.v1` record were deleted, then `helm install` from
`devops/loki.yaml`, which sets `loki.rbac.pspEnabled: false`.

Re-create from scratch the same way:

```bash
helm install loki grafana/loki-stack --version 2.6.5 -n monitoring -f devops/loki.yaml
```

### 4. Orphaned PVCs (~20 GB, ~$1/month — hygiene)

Bound but with no workload:

| Namespace | PVC | Age |
|---|---|---|
| default | `datadir-gbv-cockroachdb-0`, `datadir-gbv-kafka-0`, `data-gbv-kafka-0`, `data-gbv-zookeeper-0` | 4–6 years |
| monitoring | `alertmanager-prometheus-prometheus-oper-alertmanager-db-…-0` | 6 years |
| vprod | `datadir-db-cockroachdb-0`, `redis-data-fly-redis-master-0`, `data-redis-redis-ha-server-0` | ~144 days |

All have reclaim policy `Delete`, so `kubectl delete pvc` removes the disk. Not
worth money; worth it to stop them confusing the next audit. The `vprod` three
look like May 2026 experiments; confirm before deleting.

