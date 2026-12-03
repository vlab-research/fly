# CockroachDB: Topology Fix + Memory Reduction — Plan & Context

**Author of measurements:** session of 2026-07-26, read-only against prod via
port-forwarded SQL (`localhost:5432`) and `kubectl get/describe`.

**Status (2026-10-01):** none of Parts 0–4 has been applied to production, but
the ground has moved. Re-measured numbers are in
[`documentation/cockroachdb-storage.md`](../documentation/cockroachdb-storage.md#current-state--measured-2026-10-01).
In short: replicas per node rose from ~8,850 to ~15,000, RSS is now over request
on all four pods, migration 19 and the `SELECT content` change both shipped
through the conversation-identity work. (This note originally said migration 30
had pinned `messages` at table level. On 2026-12-01 production had no
`messages` table zone: migration 30 was never applied there, and every
`chatroach` table inherits `RANGE default`, including `gc.ttlseconds = 90000`.)

**Part 0 is applied (2026-11-29, vprod helm revision 693).** The four pods are
on four distinct nodes, under `requiredDuringScheduling` anti-affinity, with
zero under-replicated ranges. The runbook is
[`documentation/cockroachdb-topology.md`](../documentation/cockroachdb-topology.md).

**New here?** The entry point for all CockroachDB size/cost/memory work is
[`documentation/cockroachdb-storage.md`](../documentation/cockroachdb-storage.md) —
it's the measured ground truth and maps out these documents. This plan carries the
**overall priority order** across all of them (below).

**Relationship to the other documents:**

- [`documentation/cockroachdb-storage.md`](../documentation/cockroachdb-storage.md) —
  **reference / ground truth.** Cluster shape, table and index sizes, and the true
  `messages` access pattern. Start there; this plan assumes those facts.
- [`cockroachdb-cost-reduction-plan.md`](./cockroachdb-cost-reduction-plan.md) —
  attacks **disk** via index drops. Still valid; this doc reframes *why* it
  matters (replica count, not gigabytes) and corrects several of its claims.
- [`cockroachdb-operator-and-v25-v26-migration.md`](./cockroachdb-operator-and-v25-v26-migration.md) —
  operator adoption + version upgrades. Its **Phase 1 (raise `cache` to 7Gi,
  `max-sql-memory` to 6Gi) is cancelled** — see Part 3. Its Phase 5 (value
  separation) is the linchpin of the memory target.

> **IaC rule applies.** Per `CLAUDE.md`, nothing here is applied by hand.
> Helm changes go in `devops/values/production.yaml`; database changes go in a
> numbered `devops/migrations/NN-*.sql` and are applied with
> `./devops/run-prod-migration.sh`. Reading live state to diagnose is fine.

---

## Priority order

| # | Action | Gate | Status (2026-10-01) |
|---|---|---|---|
| **0** | **Hard anti-affinity for CRDB** | none — do first | ✅ Applied 2026-11-29 (helm revision 693) |
| 1 | `SELECT content` in the replay read | none | ✅ Shipped, replybot v0.0.221 |
| 2 | Migration 19 (drop `messages_userid_idx`) | 0 | ✅ Applied 2026-08-25 |
| 2b | Migration 29 (drop `messages_userid_timestamp_idx`, NOT VISIBLE since migration 26) | 0 | ✅ Applied to production 2026-11-29 19:40 UTC. `messages` is now `primary` + `messages_userid_account_timestamp_idx`. Before applying, the replacement had 65,140 reads and the canary 0 over 34 days of node uptime. Disk returns after `gc.ttlseconds` (25h) |
| 3 | Larger ranges for `RANGE default` **and** the `messages` table zone | 0, 2b | Written as migration 35 (512 MiB for both, superseding migration 30 for `messages`), branch `feature/crdb-range-size`. ✅ Applied to production 2026-12-01 11:23 UTC. Merging finished by 2026-12-02 ~09:00 UTC and has been flat since. Final, 2026-12-03 11:40 UTC: replicas per node 12.5–13.2k → **3,188–3,237** (~4×, not the ~13× Part 2 predicted; see Part 2 "Measured outcome"), `chatroach` ranges average ~113 MB, 0 under-replicated throughout, Go heap 1.7–2.9 GiB, RSS 7.4–8.1 GiB. RSS did not fall: the block cache refills whatever the replicas free. The memory payoff is collected in row 5, by lowering `cache`
| 4 | Tier 1b `states` index cleanup | independent | Not authored; migration numbers 20/21 are taken, use the next free number |
| 4b | Stop the monitoring reads from churning the block cache (Part 5): migration 36 plus the query and polling changes listed there | 3 settled | ✅ Migration 36 applied to production 2026-12-03 12:23–12:24 UTC (all six index jobs succeeded in 38 s; CPU under 0.7 cores per pod, no client restarts). EXPLAIN on production matches the local table below: every sql_exporter `states` read uses `states_current_state_updated_covering_idx` or `states_payment_wait_idx`, the only `states@primary` index join is `survey_payment_results` (expected, see #7), no `surveys@primary` scans, and both exporter `export_status` statements use their partial indexes. `states_current_state_updated_idx` is NOT VISIBLE; drop it in a new migration after a clean week (from 2026-12-10). Re-measure the payoff with the Part 5 statement_statistics query from 2026-12-04. The query and polling changes are tracked in VIR-131 |
| 4c | zstd SSTable compression (migration 37, disk only) | none | ✅ Applied to staging 2026-12-03 12:43 UTC and production 12:45:32 UTC, 0 under-replicated/unavailable before. New SSTs confirmed ZSTD on both. Baseline 12:45 UTC (snappy), per store used / livebytes / ratio: n1 104.07 / 316.41 GiB / 3.04, n2 108.53 / 328.00 / 3.02, n3 100.53 / 313.13 / 3.12, n4 103.43 / 309.96 / 3.00; CPU 290–400m per pod (`kubectl top`). Conversion is gradual (only rewritten files change); re-measure the ratio and CPU from 2026-12-10. Disk savings become money only when PVCs are re-provisioned smaller (row 6). See `documentation/cockroachdb-storage.md` "SSTable compression" |
| 5 | Re-measure RSS; set `cache` from evidence | 3, 4, 4b | — |
| 6 | Operator → v25.4 → value separation | 5 | Re-verify the support dates and value separation before scheduling |
| 7 | `8000Mi` → `~4000Mi`, then `e2-highmem-4` → `e2-standard-4` | 6 soaked | — |

Steps 0–4 need no version upgrade and no new infrastructure.

---

# Part 0 — URGENT: two CockroachDB replicas share one physical node

## Evidence

```
$ kubectl get pods -A -o custom-columns=NODE:.spec.nodeName,...

gke-...-ijmm   vprod   gbv-cockroachdb-1   8000Mi
gke-...-ijmm   vprod   gbv-cockroachdb-3   8000Mi     ← same GKE node
gke-...-hhtr   (no cockroachdb pod at all)
```

Two of the four production database pods are on GKE node `ijmm`. Node `hhtr`
has none. This is why `ijmm` sits at 74% memory requests while `hhtr` is at 23%.

Both guards that should have prevented this are absent:

**1. Anti-affinity is soft.** The chart default is
`statefulset.podAntiAffinity.type: soft`, which renders as
`preferredDuringSchedulingIgnoredDuringExecution`. The scheduler tried to spread
and was not obliged to. `IgnoredDuringExecution` also means it will never
self-correct once placed.

```
$ kubectl -n vprod get sts gbv-cockroachdb -o jsonpath='{...affinity}'
podAntiAffinity:
  preferredDuringSchedulingIgnoredDuringExecution:
  - weight: 100
    podAffinityTerm: {topologyKey: kubernetes.io/hostname, ...}
```

**2. CockroachDB has no locality information.**

```sql
SELECT node_id, address, locality FROM crdb_internal.kv_node_status;
-- locality is "" on all four nodes
```

No `--locality` flag is set, so the allocator treats all 4 CRDB nodes as
independent failure domains. It has no way to know that CRDB nodes 3 and 4
(`gbv-cockroachdb-1` and `gbv-cockroachdb-3`) share a machine, and will freely
place 2 of 3 replicas on that pair.

**3. `topologySpreadConstraints` is a no-op here.** The chart defaults to
`topologyKey: topology.kubernetes.io/zone` with
`whenUnsatisfiable: ScheduleAnyway`. All four nodes are in **`europe-west1-b`** —
a single zone — so the constraint is trivially satisfied and does nothing.

## Why this matters

With 4 CRDB nodes at RF3, a range's replica set is 3 of 4. Of the four possible
sets — `{1,2,3} {1,2,4} {1,3,4} {2,3,4}` — **two contain both node 3 and node 4**.

So roughly **half of the cluster's ~11,800 ranges (~5,900) cannot survive the
loss of GKE node `ijmm`.** Losing it means losing 2 of 3 replicas for those
ranges: quorum loss, unavailable ranges, and recovery only via
`cockroach debug unsafe-remove-dead-replicas` with data-loss risk.

The nodes are 22 days old, so this has been the live configuration for at least
that long. It is invisible in normal operation and only manifests during exactly
the event the cluster exists to survive.

## The fix

Set hard anti-affinity in `devops/values/production.yaml`:

```yaml
cockroachdb:
  statefulset:
    podAntiAffinity:
      topologyKey: kubernetes.io/hostname
      type: hard        # was: soft (chart default)
```

Then `helm upgrade gbv vlab -f values/production.yaml -n vprod`.

Staged on `feature/cockroachdb-optimization`; the full runbook, trade-offs and
verified preconditions now live in
[`documentation/cockroachdb-topology.md`](../documentation/cockroachdb-topology.md).

### Do NOT try to fix this with `conf.locality`

The chart templates locality as a single static string:

```
statefulset.yaml:215   {{- with .Values.conf.locality }}
statefulset.yaml:216     --locality={{ . }}
```

One value for all pods. Every node would report *identical* locality, which
tells the allocator nothing about failure domains — it would be cosmetic at
best and actively misleading at worst. Per-pod locality needs a downward-API
injection the chart does not support. **Hard anti-affinity is the correct and
sufficient fix**; revisit locality only during the operator migration, where
per-node config is first-class.

### Applying it — important operational notes

- **CORRECTED 2026-07-26: the helm upgrade is itself a rolling restart of the
  database, and no manual pod delete is needed.** The earlier claim here — that
  the upgrade moves nothing because anti-affinity is `IgnoredDuringExecution` —
  was wrong. Adding affinity changes the *pod template*, and the StatefulSet's
  `updateStrategy` is `RollingUpdate` (verified live), so all four pods are
  recreated one at a time in descending ordinal order (3 → 2 → 1 → 0), each
  waited on for Ready. Each recreation re-schedules under the new hard
  constraint, so pod 3 lands on `hhtr` on its own. Plan for tens of minutes
  (`terminationGracePeriodSeconds: 300` plus rejoin and catch-up per pod) and
  run it outside a traffic peak — this is a bigger operation than a values tweak,
  though it is safe at RF3 since only one pod is ever down.
- **PVCs are fine.** `pd-ssd` is zonal and all four nodes are in
  `europe-west1-b`, so `datadir-gbv-cockroachdb-3` can attach on `hhtr`.
- **Wait for zero under-replicated ranges before touching anything else.**
- **Known trade-off of `hard`:** if a GKE node goes down, its CRDB pod cannot be
  rescheduled (every remaining node already has one) and stays `Pending` until
  the node returns. This is *correct* for RF3 — the cluster tolerates one node
  down — but it does mean no automatic recovery onto a spare. Document it so
  nobody "fixes" it back to `soft` during an incident.
- **This is a hard precondition for the 4→3 node consolidation** in the cost
  plan's Tier 4. You cannot safely shrink to 3 nodes while the scheduler is free
  to stack two databases on one machine.

## Verification

```sql
-- After the reschedule: confirm even distribution and no under-replication
SELECT node_id, round((metrics->>'replicas')::float,0) AS replicas
FROM crdb_internal.kv_store_status ORDER BY node_id;
```

```bash
kubectl get pods -n vprod -o wide | grep cockroachdb   # 4 distinct nodes
```

Also check the DB Console **Replication** dashboard for under-replicated ranges
returning to zero.

---

# Part 1 — The memory picture (measured 2026-07-26)

Per-node, from `crdb_internal.kv_node_status` and `kv_store_status`:

| Node | RSS | Go heap | cgo (Pebble cache) | SQL mem in use | Replicas | Cache hit |
|---|---|---|---|---|---|---|
| 1 | 7.22 GiB | 0.86 | 3.64 | 3.4 MiB | 8,643 | 81.8% |
| 2 | **7.89 GiB** | 1.85 | 3.66 | 3.4 MiB | 8,639 | 81.4% |
| 3 | 7.74 GiB | 1.65 | 3.66 | 3.6 MiB | 9,060 | 75.0% |
| 4 | 7.57 GiB | 1.07 | 3.66 | 3.7 MiB | 9,061 | 78.4% |

Read-amplification is 5 on every store; memtables are 64 MiB.

### Three conclusions

**`max-sql-memory` is irrelevant.** Budgeted `3000Mi`, actually using **3.5 MiB**
— 0.1%. It is a ceiling, not an allocation, so it costs nothing today; but the
operator plan's proposal to raise it to `6Gi` buys literally nothing. Drop it.

**RSS decomposes into one fixed and two steerable parts:**

```
RSS 7.7 GiB  =  3.66 GiB  Pebble block cache (cgo, preallocated by `cache: 3500Mi`)
             +  ~1.5 GiB  Go heap — scales with REPLICA COUNT
             +  ~2.5 GiB  Go runtime, stacks, fragmentation, memtables
```

Only the cache and the replica-count-driven heap are reducible. Note the heap
varies 0.86 → 1.85 GiB across nodes holding identical data — that spread tracks
replica count and churn, not data volume.

**Pod 2 is over its request.** RSS 7.89 GiB against an `8000Mi` (7.81 GiB)
request. No `limits` are set in `production.yaml`, so nothing is OOMKilled, but
the scheduler is packing against a number the process already exceeds.

### The disk → memory link

Disk and memory are not 1:1, but they are coupled through **replica count**, not
bytes. This is the correct framing for the whole cost-reduction effort: every
index dropped removes ranges, every range removed removes 3 replicas spread
across the cluster, and replica count is what inflates the Go heap and the Raft
tick load. **Measure the index work in replicas, not gigabytes.**

---

# Part 2 — The `range_max_bytes` fossil (largest free win)

> **Conflict with migration 30 (2026-10-01).** Migration 30 deliberately sets a
> table-level zone on `messages` at 64 MiB, so the `RANGE default` change below
> no longer reaches the table that holds ~85% of the ranges. Its reasoning (rows
> averaging 34.8 KB and reaching 351 KB make 512 MiB ranges a memory spike for
> single-range operations) was measured on **staging**. Production `messages`
> rows average ~1–1.5 KB with a max of ~36 KB (`planning/conversation-identity.md`),
> so that concern is much weaker there. Today's figures: 19,768 ranges, ~15,000
> replicas per node.
>
> **Decision (2026-11-29): migration 35 sets `messages` to 512 MiB, the same as
> `RANGE default`, rather than a middle value.** Range size bounds bytes, not
> rows, so a 512 MiB range is the same size whatever the row width. Migration
> 30's own header already withdrew the claim that range size broke index
> backfills (the cause was `bulkio.index_backfill.batch_size`). And `messages`
> is where most of the replica reduction comes from. Both zones are updated
> with `USING`, so `gc.ttlseconds = 90000` is untouched. Migration 35 was tested
> on a local v24.1.28 node and can be re-run safely.

## Evidence

Every zone in the cluster, `RANGE default` included:

```
range_min_bytes = 16777216    (16 MiB)
range_max_bytes = 67108864    (64 MiB)
```

**That is the pre-v21.1 CockroachDB default.** The project raised it to
512 MiB / 128 MiB in v21.1. Zone configs are persisted data, not defaults, so
this cluster carried its birth settings through every upgrade including the
recent v21.2 → v24.1 recovery. Nothing in `devops/` sets these values — confirmed
by grep — so it is purely an artifact of cluster age.

The ranges are pinned against that ceiling:

```sql
SELECT round(avg(range_size)/1024/1024,1) avg_mib,
       round(max(range_size)/1024/1024,1) max_mib, count(*)
FROM [SHOW RANGES FROM DATABASE chatroach WITH DETAILS];
--  avg 42.4 MiB | max exactly 64.0 MiB | 10,450 ranges
```

Cluster-wide: **11,801 ranges → 35,403 replicas → ~8,850 replicas per node.**

CockroachDB's practical guidance puts the ceiling near 10,000 replicas per node.
**This cluster is at ~88% of that, on 4 vCPU nodes, for 432 GiB of data.**

## Impact

Every replica carries a `Replica` struct, Raft group state, and a periodic tick.

| Stage | Ranges | Replicas/node |
|---|---|---|
| Today | 11,801 | ~8,850 |
| After migration 19 | ~8,885 | ~6,660 |
| After 512 MiB range size (predicted) | ~900 | ~675 |
| After 512 MiB range size (measured, 2026-12-03) | ~4,300 | **~3,200** |

The prediction assumed ranges would merge up toward 512 MiB. They do not; see
"Measured outcome" below. The measured reduction is ~4×. That is still Go heap, Raft tick CPU, allocator and rebalancer work,
and range descriptor cache pressure all falling together — on nodes with only
4 vCPU, where CPU limits are already oversubscribed to 109–181%.

## How to apply

As a numbered migration (IaC rule — not an ad-hoc `CONFIGURE ZONE`):

```sql
-- devops/migrations/NN-raise-range-size.sql
ALTER RANGE default CONFIGURE ZONE USING
  range_min_bytes = 134217728,   -- 128 MiB
  range_max_bytes = 536870912;   -- 512 MiB
```

Then repeat for any zone that overrides it — `DATABASE system`, `RANGE meta`,
`RANGE liveness`, `RANGE system`, and the `system.public.*` table zones all carry
explicit 64 MiB values. Check with:

```sql
SELECT target, raw_config_sql FROM crdb_internal.zones WHERE raw_config_sql IS NOT NULL;
```

**Leave the system ranges alone on the first pass.** They are small, `num_replicas = 5`,
and carry the cluster's own metadata; the win is entirely in `RANGE default`
(which `chatroach` inherits). Revisit system zones only if measurement justifies it.

## Sequencing and caveats

- **Do this AFTER migration 19.** Merging ranges that belong to an index you are
  about to drop is wasted I/O, and the merge runs over ~290 GiB instead of 432 GiB.
- **Merging is background I/O.** The merge queue will steadily combine ranges
  under `range_min_bytes`. Expect elevated compaction activity for hours to days.
  Start it outside a traffic peak and watch read-amp and p99 latency.
- **This is gradual and safe, not a cutover.** Nothing rewrites at once.
- **It is reversible** by setting the values back, though ranges will not
  re-split without load pressure.

## Verification

```sql
-- Range and replica counts should fall steadily over the following days
SELECT count(*) FROM [SHOW RANGES FROM DATABASE chatroach];
SELECT node_id, round((metrics->>'replicas')::float,0) FROM crdb_internal.kv_store_status;
-- Average range size settles between range_min_bytes and 2x it (see below)
SELECT round(avg(range_size)/1024/1024,1) FROM [SHOW RANGES FROM DATABASE chatroach WITH DETAILS];
```

Watch Go heap (`sys.go.allocbytes`) fall alongside it — that is the memory payoff.

## Measured outcome (2026-12-03)

Merging stopped about 22 hours after migration 35, at ~3,200 replicas per node
and an average `chatroach` range of ~113 MB (`messages`: 2,960 ranges, 27–218 MB).
`queue.merge.pending` still reads 500–1,250 per store, but those entries are
each skipped.

The reason is the v24.1 merge rule. A range merges into its right-hand neighbour
only when **both** are below `range_min_bytes`. A merge-queue trace on the
smallest `messages` range (27 MB) shows it:

```
skipping merge: RHS meets minimum size threshold 134217728 with 149471924 bytes
```

So ranges settle between `range_min_bytes` and about twice that, never near
`range_max_bytes`. `range_max_bytes` only decides when a growing range splits.
Range count is governed by `range_min_bytes`. To go further, raise
`range_min_bytes` (for example to 256 MiB, which should roughly halve replicas
again). That is a new migration. It needs no restart, and the same off-peak
precautions as migration 35 apply.

Trace it yourself (DB Console → Advanced Debug → Enqueue Range, queue `merge`,
"skip should queue" checked), or:

```bash
curl -s -X POST localhost:8080/_admin/v1/enqueue_range -H 'Content-Type: application/json' \
  -d '{"node_id":1,"queue":"merge","range_id":<id>,"skip_should_queue":true}'
```

---

# Part 3 — What actually sizes this cluster

## The GKE inventory

The **entire** GKE cluster is 4 × `e2-highmem-4` (4 vCPU / 32 GB), all in
`europe-west1-b`, all in one pool named `bigpool`. Allocatable per node:
**3920m CPU, ~27.7 GiB memory**.

Memory *requests*:

| Node | Requests | % | Notable pods |
|---|---|---|---|
| hhtr | 6,670Mi | 23% | kafka-1, **no CRDB** |
| hkwa | 10,595Mi | 37% | crdb-2, minio, prometheus |
| ijmm | 21,206Mi | **74%** | crdb-1 + crdb-3 + kafka-2 |
| xof0 | 14,980Mi | 52% | crdb-0, kafka-0, vstag crdb |

**Total ≈ 52.2 GiB requested of ~110.9 GiB allocatable (47%).** Of that 52.2 GiB:

- **Prod CockroachDB: 31.25 GiB — 60% of every memory request in the cluster**
- Kafka: 12 GiB — 23%
- Everything else combined: ~9 GiB — 17%

CPU is not binding: 6,712m requested of 15,680m allocatable (43%).

**Conclusion: CockroachDB memory is what forces `highmem`.** This answers the
question the cost plan left open — shrinking the CRDB pod is directly a
machine-type lever, not just headroom.

## The target

`e2-highmem-4` → `e2-standard-4` is the same 4 vCPU with 16 GB instead of 32 GB.

- 4 × `e2-standard-4` ≈ **51 GiB allocatable** (verify — GKE reserves vary)
- Current requests: 52.2 GiB → **does not fit**
- With CRDB at `4000Mi`/pod: **36.6 GiB → fits with real headroom**

**The entire cost play reduces to one number: getting the CRDB pod from `8000Mi`
to ~`4000Mi`.** That halves the RAM on every node in the cluster.

## Is 4 GiB reachable?

Today: `3.66 cache + ~1.5 heap + ~2.5 runtime = 7.7 GiB`. The path:

| Lever | Effect |
|---|---|
| Part 2 (512 MiB ranges) | heap ~1.5 → ~0.5 GiB |
| Migration 19 + Tier 1b | fewer ranges again; smaller working set |
| Value separation (v25.4) | makes `cache: 1500Mi` viable without losing hit rate |

Landing near **4–4.5 GiB**. Tight, but each step is independently measurable —
which is why step 5 in the priority table is "re-measure, then choose", not
"set 4000Mi and hope".

## Why the operator plan's Phase 1 must be dropped

It proposes `cache: 3500Mi → 7Gi` and `max-sql-memory: 3000Mi → 6Gi`, pushing RSS
to ~12 GiB. That is a latency play in direct opposition to the cost goal, and the
`max-sql-memory` half is pure no-op given 0.1% utilization.

There is a real tension to respect, though: the block cache hit rate is only
**75–82%**. You cannot simply cut the cache without paying in disk reads. The way
out is to make the cache *more effective* rather than larger — which is Part 4.

---

# Part 4 — What newer CockroachDB versions actually buy (memory terms)

## Value separation (v25.4) is a bigger memory story than a disk story

Confirmed absent in v24.1 — there is no `storage.value_separation.*` cluster
setting on the running cluster, so this genuinely requires the upgrade.

Today the large `content` (raw event JSON) column lives inline in sstables. The
block cache caches sstable blocks, so **every cached block drags JSON payload
along with it** — the 3.5 GiB cache is mostly holding blob bytes that a keyed,
ordered scan doesn't need until the final projection. With values ≥256B split
into separate blob files, keys and small values pack into compact sstables and
the same 3.5 GiB caches far more *keys*.

For this workload — whose hot path is a keyed ordered scan over
`(userid, timestamp)` — that is a large effective-cache multiplier. **It is the
thing that makes cutting `cache` possible without surrendering hit rate**, and
therefore the linchpin of the `8000Mi → 4000Mi` target.

Secondary: ~50% less write amplification → less compaction churn and CPU, which
matters on 4 vCPU nodes already carrying read-amp 5.

⚠️ **Verify before planning around it.** The 256B threshold, default-on behavior,
and GA-in-v25.4 claim are inherited from the operator plan and were not
independently confirmed in this session. Read the v25.4 release notes first.

## Everything else is second-order

Admission-control maturity and tighter SQL memory accounting across v24.3 → v25.x
are real improvements, but largely irrelevant here given SQL memory runs at 0.1%
utilization. **Treat value separation as the sole version-driven memory
justification** — it is strong enough on its own, and pretending the others
matter will just make the upgrade case harder to defend.

---

# Part 5 — What churns the block cache, and how to stop it (measured 2026-12-01)

**Goal.** Lower `--cache` from `3500Mi` (hit rate 92–94%) toward ~`1500Mi`, so
the pod fits ~`4000Mi` (Part 3). A smaller cache is only safe once the reads
that push useful blocks out of it are gone. This part names those reads and
the fix for each. It is step 4b in the priority table.

## Evidence

The table below is `crdb_internal.statement_statistics` for database
`chatroach` over the last 24 h, ranked by bytes read per day. `app_name` is
empty on every client, so each source was found by matching its SQL text
against the repo.

| # | Statement (source) | Runs/day | Rows read → returned | Bytes/run | Read/day |
|---|---|---:|---|---:|---:|
| 1 | sql_exporter `survey_payment_waiting` | 1,325 | 29,000 → 7 | 390 MB | 480 GiB |
| 2 | sql_exporter `survey_recent_states` | 1,343 | 15,150 → 114 | 103 MB | 115 GiB |
| 3 | dashboard-server `Survey.retrieve` (survey list) | 911 | 4,444 → 1,447 | 99 MB | 84 GiB |
| 4 | sql_exporter `survey_arrivals` | 1,331 | 14,400 → 34 | 45 MB | 46 GiB |
| 5 | exporter `claim_job` candidate SELECT | 68,133 | 819 → 0 | 0.55 MB | 35 GiB |
| 6 | exporter `claim_job` stale-lock UPDATE | 68,131 | 819 → 0 | 0.55 MB | 35 GiB |
| 7 | sql_exporter `survey_payment_results` | 1,338 | 14,000 → 7.5 | 17 MB | 22 GiB |
| 8 | dashboard-server `healthSummary` | 365 | 15,900 → (grouped) | 45 MB | 15 GiB |
| 9 | dashboard-server `checkSurveyExists` (responses EXISTS) | 184 | 661,515 → 1 | 99 MB | 15 GiB |
| 10 | sql_exporter `survey_stuck_users` | 1,324 | 103,000 → 12 | 12 MB | 15 GiB |
| 11 | dashboard-server `Response.all` page | 184 | 661,420 → 25 | 95 MB | 15 GiB |
| 12 | dashboard-server states `detail` | 509 | 420 → 1 | 30 MB | 14 GiB |
| 13 | Dean `Timeouts` | 143 | 46,800 → 17 | 62 MB | 8 GiB |
| 14 | dashboard-server states `list` and `count` | 19 + 19 | 408,666 → 50 / 1 | 429 MB | 7.6 GiB each |
| 15 | exodus `GetEnabledBails` | 1,433 | 157 → 116 | 2.2 MB | 3 GiB |

To reproduce:

```sql
WITH s AS (
 SELECT fingerprint_id, metadata->>'query' AS q, metadata->>'db' AS db,
  (statistics->'statistics'->>'cnt')::FLOAT AS cnt,
  (statistics->'statistics'->'rowsRead'->>'mean')::FLOAT AS rr,
  (statistics->'statistics'->'bytesRead'->>'mean')::FLOAT AS br,
  (statistics->'statistics'->'runLat'->>'mean')::FLOAT AS lat
 FROM crdb_internal.statement_statistics WHERE aggregated_ts > now() - INTERVAL '24 hours')
SELECT max(q) AS q, sum(cnt) AS runs, round(sum(rr*cnt)/sum(cnt)) AS rows_read,
  round(sum(br*cnt)/1073741824.0,2) AS gib_read, round(sum(lat*cnt)/sum(cnt),3) AS mean_s
FROM s WHERE db = 'chatroach' GROUP BY fingerprint_id ORDER BY gib_read DESC LIMIT 30;
```

The query uses `max()` because v24.1 has no `any_value()`. `cnt` is cast to
FLOAT because v24.1 cannot multiply FLOAT by INT. The `sampled_plan` column is
empty on this cluster, so use `EXPLAIN` to see plans.

## The mechanism: a narrow key, then a wide primary row

Most of these statements already have an index for their key. The problem is
what happens after it. They find a few rows through an index that stores too
few columns, then fetch the rest from primary. Every table here has a single
column family, so **fetching any column from primary reads the whole row**:

- **`surveys` rows average ~60 KB** (`form`, `messages`, `form_json`).
  - Every sql_exporter collector ends with this label lookup:
    `LATERAL (SELECT survey_name FROM surveys WHERE shortcode = ... AND userid = cr.userid ORDER BY created DESC LIMIT 1)`.
  - No narrow index serves it. `surveys_shortcode_userid_created_idx` has the
    right key but stores the form itself, and
    `surveys_shortcode_created_survey_name_idx` lacks `userid`.
  - For #1, the optimizer turns the lateral join into a hash join over a
    **FULL SCAN of `surveys@primary`**: 5,279 rows × ~60 KB ≈ 390 MB, every
    minute. This one statement is ~45% of all bytes read.
  - #2, #4, #7 and #12 read the same wide rows through lookup joins.
- **`states` rows carry `state_json`.** It averages 1.7 KB for rows updated in
  the last day and ~3 KB for `WAIT_EXTERNAL_EVENT` rows.
  `states_current_state_updated_idx` stores no columns, so every per-minute
  health metric index-joins to primary for `current_form`, `error_tag`,
  `platform` and the other small computed columns.

The sql_exporter queries are not the dashboard. They live in
`devops/sql-exporter/templates/configmap.yaml` and run every 60 s
(`database.minInterval: 60`, ServiceMonitor scrape 60 s), whether or not
anyone is looking. That is the source of the once-a-minute statements.

## Per-query findings and fixes

"Verified locally" below means `EXPLAIN ANALYZE` on the local test build
described in [Local verification](#local-verification).

**#1 `survey_payment_waiting`**
- **Source and frequency:** `configmap.yaml`, collector `payment_health`,
  every 60 s.
- **Current plan:**
  - `surveys@primary` FULL SCAN, which is the 390 MB.
  - `states_current_state_fb_error_code_updated_next_retry_idx` for
    `WAIT_EXTERNAL_EVENT`, about 18,500 rows.
  - An index join to primary for `state_json`.
- **Fix:** two indexes from migration 36.
  - Index 1, `surveys_shortcode_userid_created_name_idx`, removes the surveys
    scan.
  - Index 4, `states_payment_wait_idx`, is partial on the exact payment-wait
    predicate and holds ~1,700 rows. It replaces the 18,500-row scan and index
    join with the ~55 rows waiting on a payment inside 14 days.
- **Expected after:** under 100 rows and well under 1 MB per run.

**#2 `survey_recent_states`, #4 `survey_arrivals`, and the four 1 h collectors**
(`survey_error_states`, `survey_blocked_states`, `survey_expired_waits`,
`survey_active_users`)
- **Frequency:** every 60 s.
- **Current plan:**
  - `(current_state, updated)` spans on `states_current_state_updated_idx`,
    about 6,900 rows in 24 h.
  - An index join to `states@primary`.
  - Lookups into the wide surveys indexes.
- **Fix:** index 3, `states_current_state_updated_covering_idx`. It has the
  same key and stores the small computed columns, so the index join
  disappears. Index 1 serves the survey label.
- **Expected after:** ~7,000 index rows (~1 MB) for the 24 h queries, and a few
  hundred for the 1 h ones.

**#3 `Survey.retrieve`**
- **Source:** `dashboard-server/queries/surveys/survey.queries.js:25-45`.
- **Frequency:** it runs on `GET /surveys`. It also runs as middleware
  (`validateSurveyNameAccess` via `resolveSurvey`) on every
  `/surveys/:name/states*` and `/health` request. So an open survey screen
  fires it once a minute from `useSurveyHealth.js`
  (`POLL_INTERVAL_MS = 60000`).
- **Current plan:** `surveys_auto_index_fk_userid_ref_users`, then an index
  join to primary for `title`, `metadata` and the rest: 1,447 × ~60 KB.
- **Fix:** index 2, `surveys_userid_created_idx`. It also returns rows already
  in `created DESC` order.
- **Expected after:** the same ~1,450 rows, read from a ~150-byte-wide index,
  about 0.2 MB.
- **Also recommended:** the access check needs only the user's shortcodes for
  one `survey_name`. It should not fetch every survey the user owns.

**#5 and #6, the exporter's `claim_job`**
- **Source and frequency:** `exporter/exporter/main.py:43-97`. Two replicas
  run two worker threads each, and each thread polls every 5 s
  (`POLL_INTERVAL_SECONDS=5`). Each poll runs both the stale-lock `UPDATE` and
  the `Requested` `SELECT`.
- **Current plan:** `export_status` has no index on `status`, so both
  statements full-scan its ~820 rows.
- **Fix:** indexes 5 and 6, two partial indexes whose predicates match the
  two WHERE clauses exactly. They hold only rows that are waiting for, or held
  by, a worker, which is usually none.
  - `export_status_requested_idx (updated) STORING (id) WHERE status = 'Requested'`
    serves the `SELECT`, already ordered by `updated`.
  - `export_status_in_flight_idx (locked_at) WHERE status NOT IN ('Requested','Finished','Failed')`
    serves the `UPDATE`.
  - A plain `(status, updated)` index was tried first. It fixed the `SELECT`,
    but the `UPDATE` still full-scanned: v24.1 builds no spans from a `NOT IN`
    over strings.
- **Expected after:** 0 rows for each statement while nothing is queued.
  The `SELECT` still reports `FULL SCAN` in statement statistics, because it
  reads the whole partial index (empty, `LIMIT 1`). That flag is harmless
  here.
- **Also recommended:** poll every 30 s instead of every 5 s. A researcher
  will not notice an export starting 25 s later, and it cuts these statements
  6×.

**#7 `survey_payment_results`**
- **Frequency:** every 60 s.
- **Why no index:** it unnests `state_json->'externalEvents'` for every row
  updated in 24 h, so it needs `state_json` for ~6,900 rows. Only a second
  full copy of `state_json` could serve that.
- **What helps:** index 1 removes its surveys reads.
- **Recommended:** run the `payment_health` collector at a 10–15 min
  `min_interval` (sql_exporter supports per-collector intervals), or count from
  the `dinersclub_payment_results_total` counter, which already exists.

**#8 `healthSummary`**
- **Source and frequency:** `dashboard-server/queries/states/states.queries.js`,
  around lines 225-250. It is polled every 60 s per open survey screen, and by
  MCP `get_survey_health`.
- **Why it is only partly covered:** its `OR <awaiting payment>` branch needs
  `state_json` for `WAIT_EXTERNAL_EVENT` rows outside the 24 h window.
- **What helps:** index 3 covers the non-payment columns. It gets no index of
  its own.

**#9 `checkSurveyExists`**
- **Source:** `dashboard-server/queries/responses/response.queries.js:62-67`.
- **Current plan:** the optimizer drives from `responses`, with a soft-limit
  FULL SCAN of `responses_auto_index_fk_surveyid_ref_surveys`. It hopes to
  find a matching row early, and reads ~660k rows on average.
- **Why no index:** the right index already exists. The problem is the
  direction the plan takes. Rewriting the join as `IN (...)` or `LATERAL`
  does not change the plan (checked with `EXPLAIN` on prod).
- **Recommended** (checked with `EXPLAIN` on prod):
  ```sql
  SELECT EXISTS(SELECT 1 FROM surveys s INNER LOOKUP JOIN responses r
                  ON r.surveyid = s.id
                WHERE s.survey_name = $1)
  ```
  This drives from `surveys_survey_name_idx` into the responses FK index and
  stops at the first row. Better still, drop the check: `Response.all` already
  returns an empty page, and the check is not scoped by email.

**#10 `survey_stuck_users`**
- **Source and frequency:** `configmap.yaml`, collector `study_health`, every
  60 s.
- **Current plan:** it is the one collector that does not pin `current_state`.
  So it scans the whole `stuck_on_question IS NOT NULL` range of
  `states_stuck_on_question_current_state_current_form_updated_idx`
  (~97k rows), only to keep the few rows updated in the last hour.
- **Recommended rewrite:** add the same
  `current_state = ANY(ARRAY[...10 states...])` pin the other collectors use.
  With index 3 it then reads only the rows updated in the last hour (verified
  locally).
- **Knock-on:** after that rewrite, the stuck index loses its main reader.
  Re-check its reads before Tier 1b Phase 2.

**#11 `Response.all` page**
- **Source and callers:** `_all` in `response.queries.js`.
  - Public REST `GET /api/v1/responses`, and MCP `get_responses`.
  - vlab's inference connector (`vlab/inference/sources/fly/main.go`) pulls
    incrementally with `pageSize=500`. It stores each row's `token` and resumes
    from the last one on its next run, so it reads the end of the study.
  - The dashboard client has no caller.
- **Why every page was expensive:**
  - A survey_name spans many survey versions; "Girl Effect" has 294.
  - The keyset order `(timestamp, userid, question_ref)` matched no index.
  - So every page read all of the study's responses and top-k sorted them:
    ~82 MiB a page on prod.
- **Order and token must not change.** Paging in primary-key or
  `(surveyid, userid, …)` order reads 25 rows a page (checked on prod), but it
  breaks vlab:
  - Its stored tokens would fail to decode.
  - New answers would sort before its saved cursor and be skipped for good.
- **Fix (VIR-131, migration 39):**
  - A key-only index `responses (surveyid, timestamp, userid, question_ref)`.
  - A plain `timestamp >= cursor` bound, which CockroachDB uses as a range on
    each version. It does not build that range from the tuple comparison.
  - Full rows are fetched for the page alone.
  - A per-version `LATERAL … LIMIT` does not help: v24.1 decorrelates it into
    a window over every row of the study.
- **Measured locally** (prod statistics injected; 300 versions, 78k rows,
  `pageSize=500`):

  | Cursor | Old | New |
  |---|---|---|
  | start | 78,318 rows / 11 MiB | 78,829 / 5.5 MiB |
  | middle | 78,318 / 11 MiB | 40,946 / 2.9 MiB |
  | near the end | 78,318 / 11 MiB | 3,333 / 270 KiB |
  | end | 78,318 / 11 MiB | 534 / 54 KiB |

  - Old and new returned identical rows and tokens. This held at page sizes 7,
    25 and 500, both from the start and from a token the old code issued.
- **Remaining cost:** a walk from the start still reads every key after the
  cursor. If that ever matters, page through bounded time windows.

**#12 and #14, states `detail`, `list`, `count` and `summary`**
- **Source:** `SCOPE_SQL` in `states.queries.js:47-67`.
- **Current plan:**
  - The per-row survey resolution reads the wide surveys indexes. Index 1
    serves it with a narrow read.
  - `list` and `count` also read every row of the study's shortcodes through
    `states_current_form_payment_error_code_idx`, which stores `state_json`
    (~1 KB per row read).
- **A misleading code comment:** `states.queries.js:22-24` says the
  `current_form = ANY($3)` filter uses the `(current_state, current_form, ...)`
  indexes. It cannot, because `current_state` leads those indexes and is not
  constrained here.
- **Why no index:** these run 38 times a day. A narrow `(current_form)` index
  was considered and deferred. It would add another index to the hottest write
  path to serve a page a person opens by hand.
- **Recommended:** resolve the survey's versions once, in the application, then
  filter by `(current_form, form_start_time)` ranges. That would also make
  `states_current_form_payment_error_code_idx` a Tier 1b candidate.

**#13 Dean `Timeouts`**
- **Source and frequency:** `dean/queries.go:212-278`, a CronJob every 10 min.
- **Current plan:** it reads every `WAIT_EXTERNAL_EVENT` row (~18,500,
  unbounded in time, back to 2022) with an index join for `state_json`, and it
  full-scans `survey_settings`.
- **Why no index:** the settings-relative branch needs `state_json` for any
  waiting row.
- **Recommended:** split the query into two arms.
  - The `timeout_date IS NOT NULL` arm can range-scan
    `states_current_state_timeout_date_idx` on `timeout_date` directly.
  - Only the settings arm then needs the full read.
  - The `timeout_date` rework on `fix/vir-28-compound-wait-timeout` (also
    numbered 34) touches the same column, so do the split there.

**#15 `GetEnabledBails`**
- **Source and frequency:** `exodus/db/bails.go:33-47`, every minute.
- **No change:** the 157 rows are mostly `definition` JSON, which the executor
  needs. An index would save ~40 rows a minute.

**Missing `application_name`.** No index can fix this one.
- Every client connects with an empty `app_name`, so statement statistics can
  only be attributed by grepping the repo.
- **Recommended:** add `application_name=<service>` to each DSN: sql-exporter
  (`values.yaml:21`), dashboard-server, dean, exodus, exporter, scribble,
  replybot, formcentral, dinersclub and message-worker. It is a config change,
  and the DB Console can then group statements by service.

## Migration 36 — the six indexes

The file is `devops/migrations/36-analytics-read-indexes.sql`. It is numbered
after two branches that already use 34 (`chore/clear-stale-export-errors`,
`fix/vir-28-compound-wait-timeout`) and one that uses 35
(`feature/crdb-range-size`).

| Index | Serves | Rows read per run, before → after | Disk | Write cost |
|---|---|---|---|---|
| `surveys (shortcode, userid, created DESC) STORING (survey_name)` | the label lookup in #1, #2, #4 and #7; `SCOPE_SQL` in #12 and #14 | #1: 5,279 wide rows (390 MB) → a few narrow lookups | <1 MB | `surveys` gets a few inserts a day |
| `surveys (userid, created DESC) STORING (shortcode, title, survey_name, metadata, translation_conf, formid)` | #3 | 1,447 index-joined wide rows (99 MB) → 1,447 narrow rows (~0.2 MB) | ~1 MB | same |
| `states (current_state, updated) STORING (current_form, form_start_time, error_tag, fb_error_code, stuck_on_question, timeout_date, platform, ad_id)` | #2, #4, the 1 h collectors, #10 after its rewrite, part of #8 | ~14,000 (7k index + 7k primary at ~1.7 KB) → ~7,000 index rows (~1 MB) | ~180 MB, replacing a 109 MB index | it replaces `states_current_state_updated_idx`, whose entry is already rewritten on every write; each entry grows ~60 B |
| `states (updated) STORING (current_form, platform, state_json) WHERE <payment wait>` | #1, and Dean `Payments` | #1 states side: ~18,500 + index join → ~55. Dean: 18,500 → ~1,700 | ~5 MB | written only for the ~1,700 rows inside the predicate; other writes pay a predicate check |
| `export_status (updated) STORING (id) WHERE status = 'Requested'` | #5 | 819 → 0, about 68k times a day | ~0 | written only while an export is queued |
| `export_status (locked_at) WHERE status NOT IN ('Requested','Finished','Failed')` | #6 | 819 → 0, about 68k times a day | ~0 | written only while an export runs |

**How this fits with Tier 1b** (`cockroachdb-cost-reduction-plan.md`):

- Nothing here is on Tier 1b's drop list.
- The covering `states` index **replaces** `states_current_state_updated_idx`,
  which Tier 1b keeps.
  - Migration 36 makes the old index NOT VISIBLE once the new one is public.
  - A follow-up migration drops the old index after a week.
  - The number of `states` indexes is unchanged.
- The partial index stores `state_json`, but only for the ~1,700 rows waiting
  on a payment. That is ~0.1% of the size of each full-table copy Tier 1b
  removes, and only those rows pay its write cost.
- No new index leads with bare `updated` over the whole table. The partial
  index does lead with `updated`, but only payment-waiting rows enter it, so it
  cannot become the write hotspot the Tier 1b note warns about.

**Build on production.**
- Each `states` index backfill reads all of primary (~11–12 GiB, 1.2M rows),
  so the migration scans `states` twice.
- The `surveys` and `export_status` builds take seconds.
- Apply it after migration 35's merges settle, outside a traffic peak, and
  with zero under-replicated ranges.
- The block cache takes a one-off hit while the backfills scan.

**Expected effect.**
- Statements #1–#6 are ~795 GiB of the ~1 TiB a day the top statements read.
  Migration 36 brings them down to a few GiB a day.
- The recommendations above remove most of the rest.
- After applying it, measure the cache hit rate for a week before lowering
  `--cache` (step 5).

## Local verification

**Setup.**
- A single-node v24.1.28 built from `devops/migrations/01`–`33`.
- Added by hand: the production-only `states` and `surveys` indexes listed
  under drift below, so local plans can match production.
- **Production table statistics injected:** `SHOW STATISTICS USING JSON` read
  from prod, then `ALTER TABLE ... INJECT STATISTICS` locally, with automatic
  collection off. This makes the optimizer cost plans the way it does on prod.
- Synthetic data, so that `EXPLAIN ANALYZE` reports real reads: 300k `states`,
  5,800 `surveys` with 12 KB forms, 4,220 `survey_settings`, 820
  `export_status`.
- Before and after, each query ran with the same data and the same injected
  statistics, with migration 36 applied between the two runs.

**Idempotency:** the migration ran twice in a row with no error. Every
statement is `IF NOT EXISTS`, the guard passes, and `ALTER INDEX ... NOT
VISIBLE` can be repeated. The first local run failed only because the test
machine's disk was 99% full. CockroachDB pauses an index backfill when less
than 5% of the store is free (`kv.bulk_io_write.min_capacity_remaining_fraction`).
Production stores are ~45% used, so this does not apply there. It is a reason
to check free disk on every node before applying, though.

**Results.** Rows and bytes are KV reads from `EXPLAIN ANALYZE` on the local
data, which is about 4× smaller than production (4× fewer `states` rows,
surveys forms 12 KB instead of ~60 KB). So compare the ratios and the index
names, not the absolute numbers. The before and after runs used the same data
and the same statistics.

| Query | Before: indexes read | Before: rows / bytes | After: indexes read | After: rows / bytes |
|---|---|---|---|---|
| #1 payment_waiting | `surveys@primary` FULL SCAN, fb_error_code index + `states@primary` | 10,665 / 135 MiB | `surveys_shortcode_userid_created_name_idx` (narrow full scan), `states_payment_wait_idx` | 6,027 / 812 KiB |
| #2 recent_states | `states_current_state_updated_idx` + `states@primary`, `surveys@primary` + wide surveys index | 3,659 / 3.3 MiB | covering index, narrow surveys index | 1,938 / 178 KiB |
| #4 arrivals | same as #2 | 3,652 / 3.3 MiB | same as #2 | 1,931 / 177 KiB |
| #7 payment_results | same as #2 | 3,483 / 3.3 MiB | covering index + `states@primary` (needs `state_json`), narrow surveys index | 3,470 / 3.3 MiB (as expected; see #7) |
| 1 h collectors (error, blocked, expired, active) | `states_current_state_updated_idx` + `states@primary` | (no local rows in the last hour) | `states_current_state_updated_covering_idx`, no index join | plan verified only |
| #10 stuck_users, rewritten with the pin | — | — | covering index, no index join | plan verified only; the synthetic data has no stuck rows |
| #3 survey list | FK index + `surveys@primary` | 693 / 4.0 MiB | `surveys_userid_created_idx` | 520 / 44 KiB |
| #5 claim SELECT | `export_status@primary` FULL SCAN | 820 / 102 KiB | `export_status_requested_idx` | 0 |
| #6 stale-lock UPDATE | `export_status@primary` FULL SCAN | 820 / 102 KiB | `export_status_in_flight_idx` | 0 |
| #12 states detail | wide surveys index + `surveys@primary` | 7 / 2.4 KiB, 8 ms | narrow surveys index | 7 / 2.4 KiB, 3 ms |
| #14 states list / count | `states_current_form_payment_error_code_idx` + wide surveys | 2,678 / 4.8 MiB, 936 ms / 4.8 s | same states index, narrow surveys | 2,678 / 4.8 MiB, 100 ms / 34 ms |
| Dean Payments | `states_current_state_timeout_date_idx` + `states@primary` | 4,515 / 8.7 MiB, 6.6 s | `states_payment_wait_idx` | 473 / 941 KiB, 13 ms |
| Dean Timeouts | `WAIT_EXTERNAL_EVENT` scan + `states@primary`, FULL SCAN of `survey_settings` and surveys | 19,000 / 10 MiB | unchanged | unchanged (as expected; see #13) |

Two caveats:

- The #14 timings fell because the per-row survey resolution moved to the
  narrow index. Rows read did not change, and no index was added for them.
- The #12 detail query reads few rows locally because the synthetic forms are
  small. On production it reads ~30 MB per run, and most of that is the wide
  surveys rows.


## Production schema drift found along the way

- `states.errored_at` (migration 23), and `bails.survey_id` with
  `idx_bails_survey` (migration 15), do not exist on production. Both were
  applied on staging only, or never.
- Production `states` has three indexes that no migration creates. They come
  from the legacy `devops/all.sql`:
  - `states_current_state_fb_error_code_idx`
  - `states_current_state_fb_error_code_updated_next_retry_idx`
  - the orphan `states_auto_index_fk_pageid_ref_facebook_pages`

  A schema built from `devops/migrations/` lacks them, so add them by hand when
  reproducing production plans locally.
- `surveys_auto_index_fk_userid_ref_users`, `surveys_survey_name_idx` and
  `responses_auto_index_fk_surveyid_ref_surveys` exist on production but not
  in a fresh build. Current CockroachDB no longer creates an index for each
  foreign key automatically.
- `states_followup_idx` (migration 33) also stores `state_json`. That makes six
  full-table copies, not the five the Tier 1b tables count.

---

# Corrections to `cockroachdb-cost-reduction-plan.md`

Verified against prod this session; fix these before the next agent acts on them.

**1. "No sort node" is wrong for the real query.** The plan's soak checklist says
to verify the hot path has no `sort`. It does have one. `Chatbase.get()`
(`chatbase-postgres/lib/index.js:21-37`) is not the simplified query the plan
records — it LEFT JOINs `states` for `message_pointer`:

```sql
SELECT * FROM messages
LEFT JOIN (SELECT userid, message_pointer FROM states WHERE userid = $1) USING (userid)
WHERE userid = $1
AND (message_pointer IS NULL OR message_pointer <= timestamp)
ORDER BY TIMESTAMP ASC
```

The merge join on `userid` destroys timestamp ordering, so `ORDER BY` needs an
explicit sort. **This is not a reason to abort Phase 2** — `messages_userid_idx`
is keyed `(userid, hsh)` and would sort too, no better. Just fix the checklist.

**2. The index join fetches a column the app discards.** `SELECT *` pulls `id`,
which lives only in `primary` — that is the entire reason for the index join,
since `content` is already stored in `messages_userid_timestamp_idx`. And `get()`
ends with `result.rows.map(r => r.content)`. Verified by `EXPLAIN`: the
`SELECT content` variant drops the index join completely.

**3. The optimizer is actively recommending you recreate the canary.** `EXPLAIN`
on the current query emits:

```
index recommendations: 1
1. CREATE INDEX ON chatroach.public.messages (userid) STORING (id, content, "timestamp");
```

That is exactly `messages_userid_idx`. **Ship the `SELECT content` PR before
migration 19**, or CockroachDB will keep recommending the index you just dropped
and the next person to read the console will treat it as evidence of a mistake.

**4. Tier 2's checkpointing item is half-wrong — and cheaper than described.**
The plan says recompute "replays a user's entire history from zero and ignores
the already-persisted `states` table." It does not. `states.message_pointer` is a
stored computed column off `state_json->>'pointer'`
(`devops/migrations/04-pointers.sql`) and the query already truncates replay at
it. The real limitation is narrower: `pointer` only advances on `RESET`,
`RESTORE_STATE`, and `USER_BLOCKED`
(`replybot/lib/typewheels/machine.js:249,314,400`). So there is a working
truncation mechanism to *extend with periodic checkpoints*, not one to build.

**5. Tier 4's `3 × ~50Gi` target does not follow from the index work.** Post-
migration-19 the cluster is ~290 GiB physical; over 3 nodes that is ~96 GiB/node
before headroom. The plan is internally consistent — it says "after the working
set drops to tens of GB" — but that precondition is **Tier 3 archival**, not
Phase 2. Worth stating explicitly so nobody sizes PVCs off the wrong milestone.

**6. Phase 1 is verified complete and healthy.** Both timestamp indexes are gone;
`messages_userid_idx` shows `visible: false`. Each remaining index is 126.2 GiB
(`messages` total 378.6 GiB, database 432.2 GiB). Physical usage is
**98.7 / 98.2 / 105.0 / 105.4 GiB** per store — down from ~596 GB on 07-22, so GC
has fully settled. **Migration 19 is clear to run** once Part 0 is done.

---

# Verification cookbook

Connect via port-forward to `localhost:5432`, or
`kubectl -n vprod exec gbv-cockroachdb-0 -- ./cockroach sql --insecure --database=chatroach`.

```sql
-- Memory + replica load per node
SELECT node_id,
  round((metrics->>'sys.rss')::float/1024/1024/1024,2)          AS rss_gib,
  round((metrics->>'sys.go.allocbytes')::float/1024/1024/1024,2) AS go_heap_gib,
  round((metrics->>'sys.cgo.allocbytes')::float/1024/1024/1024,2) AS cache_gib,
  round((metrics->>'sql.mem.root.current')::float/1024/1024,1)  AS sql_mem_mib
FROM crdb_internal.kv_node_status ORDER BY node_id;

SELECT node_id,
  round((metrics->>'replicas')::float,0)              AS replicas,
  round((metrics->>'replicas.leaseholders')::float,0) AS leaseholders,
  round((metrics->>'rocksdb.block.cache.hits')::float
        /nullif((metrics->>'rocksdb.block.cache.hits')::float
               +(metrics->>'rocksdb.block.cache.misses')::float,0)*100,2) AS cache_hit_pct,
  round((metrics->>'rocksdb.read-amplification')::float,1) AS read_amp,
  round((metrics->>'capacity.used')::float/1024/1024/1024,1) AS used_gib
FROM crdb_internal.kv_store_status ORDER BY node_id;

-- Topology: locality must be non-empty (or anti-affinity must be hard)
SELECT node_id, address, locality FROM crdb_internal.kv_node_status ORDER BY node_id;

-- Range size distribution (the Part 2 metric)
SELECT round(avg(range_size)/1024/1024,1) AS avg_mib,
       round(max(range_size)/1024/1024,1) AS max_mib, count(*) AS ranges
FROM [SHOW RANGES FROM DATABASE chatroach WITH DETAILS];

-- Per-index size
SELECT index_name, count(*) AS ranges, round(sum(range_size)/1024.0/1024/1024,1) AS gib
FROM [SHOW RANGES FROM TABLE chatroach.public.messages WITH INDEXES, DETAILS]
GROUP BY index_name ORDER BY gib DESC;

-- Zone configs (Part 2 evidence)
SELECT target, raw_config_sql FROM crdb_internal.zones WHERE raw_config_sql IS NOT NULL;
```

```bash
kubectl get pods -n vprod -o wide | grep cockroachdb      # must be 4 distinct nodes
kubectl get nodes -L cloud.google.com/gke-nodepool,node.kubernetes.io/instance-type
kubectl describe node <name> | sed -n '/Allocated resources/,/Events/p'
```

---

# Open questions for the next agent

1. **Verify v25.4 value separation specifics** against release notes — threshold,
   default-on, GA status. The whole memory-shrink case leans on it.
2. **Confirm `e2-standard-4` allocatable memory** on this GKE version before
   committing to the machine-type change. ~12.7 GiB/node is an estimate.
3. **Kafka is 23% of cluster memory requests** (3 × 4Gi) and was not examined.
   After CRDB shrinks it becomes the largest single consumer. Worth a look before
   sizing the new pool.
4. **All four nodes are in a single zone (`europe-west1-b`).** Independent of the
   Part 0 fix, the cluster cannot survive a zone failure. Out of scope here, but
   it should be a conscious decision rather than an accident.
5. **`vstag` CockroachDB shares `bigpool`** (`gbv-cockroachdb-0`, 500Mi, on
   `xof0`). Minor, but it means staging and production compete for the same nodes.
6. **`messages` table stats are 162 days old** (collected 2026-02-14 at 101.1M
   rows). Auto-collection is enabled but `fraction_stale_rows = 0.2` means ~20M
   row changes are needed to retrigger on a table this size — expected behavior,
   not a bug. Consider a manual `CREATE STATISTICS` before running verification
   `EXPLAIN`s so plans reflect reality rather than a forecast.
