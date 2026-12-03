# Plan: store each `messages` row's content once

**Status: plan only, 2026-12-03.** Nothing here has been applied anywhere.
The decision to do it is made. This file decides how.

Read first: `documentation/cockroachdb-storage.md` (how `messages` is read),
`planning/multi-platform-plan.md` (Phase 3), and the headers of migrations 26,
28a and 29. They hold the traps this plan relies on.

## TL;DR

- Today `content` is stored twice: once in `primary (hsh, userid)` and once in
  `messages_userid_account_timestamp_idx`, which `STORES (content, platform)`.
  Each copy is ~164 GiB logical, about 40 GiB physical per store.
- **Target:** `PRIMARY KEY (userid, timestamp, hsh)`, plus a `UNIQUE (hsh, userid)`
  index with no stored columns for scribble's dedup. No other index.
- **`account_id` is not in the key.** That keeps the change independent of
  Phase 3.2. A nullable column cannot enter a primary key (`42P15`, reproduced
  locally).
- **Order:** add a narrow interim index, retire the covering one as a NOT
  VISIBLE canary, drop it, then `ALTER PRIMARY KEY`, then drop the interim index.
  This keeps peak disk at or near today's level. The one-shot route peaks at
  ~81% on the fullest store.
- **Savings:** ~37 GiB physical per store (~150 GiB across the cluster) before
  any zstd gain, and ~1,050 fewer replicas per node.
- **Dependencies:** none on Phases 2, 3.1 or 3.2. Do not run it at the same time
  as any other bulk job on `messages`.

## 1. What is on disk, measured 2026-12-03 (vprod, read-only)

Schema:

```sql
CREATE TABLE public.messages (
  id INT8 NULL, content VARCHAR NOT NULL, userid VARCHAR NOT NULL,
  "timestamp" TIMESTAMPTZ NOT NULL,
  hsh INT8 NOT NULL AS (fnv64a(content)) STORED,
  account_id VARCHAR NULL, platform VARCHAR NULL,
  CONSTRAINT "primary" PRIMARY KEY (hsh ASC, userid ASC),
  INDEX messages_userid_account_timestamp_idx (userid ASC, account_id ASC, "timestamp" ASC)
    STORING (content, platform)
);
-- table zone: range_min 128 MiB, range_max 512 MiB (migration 35), gc.ttlseconds 90000
```

| | value |
|---|---|
| `primary` | 163.6 GiB logical |
| `messages_userid_account_timestamp_idx` | 163.7 GiB logical |
| rows | 117,656,347 (stats, 2026-11-21) |
| avg column size (stats) | content 1,262 B; userid 20; account_id 18; timestamp 11; hsh 9 |
| `account_id` NULL | 54,960 (stats estimate) |
| `platform` NULL | 55,188,638 (stats estimate; nothing reads `messages.platform`) |
| stores | 4 × 235.9 GiB; used 104.0 / 108.5 / 100.5 / 103.4 GiB; available 125.0–133.1 GiB |
| compression | ~3.0–3.1 logical per physical byte (snappy). Migration 37 switched new files to zstd at 12:45 UTC today |
| replicas per node | 3,193–3,242 |
| backups | `chatroach_backup` daily incremental + weekly full, `revision_history`, chained protected timestamps. Last success 2026-12-03 00:00 |

Row age (timestamp histogram): 2020 9%, 2021 30%, 2022 18%, 2023 13%, 2024 6%,
2025 9%, 2026 17%. Most of the table is cold, which matters for the archive
work later, not for this plan.

Derived, per store: `messages` is ~245 GiB logical (327 GiB × RF3 ÷ 4), so
**~79 GiB physical**. Each `content` copy is **~40 GiB physical per store**.

Staging (`vstag`, 2026-12-03): same schema, single node, 5Gi PVC, 1.4 GiB
available. `messages` is 5.8 + 5.8 GB logical, 162,884 rows averaging 35.5 KB.
Staging proves mechanics and plans. It cannot prove disk or duration.

## 2. Who reads and writes `messages`

Verified by grepping the whole repo (Go, JS, Python, SQL, Helm templates).

| Who | Query | Needs |
|---|---|---|
| scribble `message.go` | `INSERT ... ON CONFLICT (hsh, userid) DO NOTHING` | a unique index on exactly `(hsh, userid)` |
| replybot `Chatbase.get()` (`replybot/lib/chatbase/chatbase.js:82`) | `SELECT content ... WHERE userid=$1 AND (account_id=$2 OR account_id IS NULL)`, left-joined to `states.message_pointer`, `ORDER BY timestamp LIMIT 10001` (`STATE_STORE_LIMIT=10000`) | rows of one user in timestamp order |
| exporter `full_messages` (`exporter/exporter/exporter.py:733`) | `WHERE userid IN (<=500 ids) [AND timestamp range] ORDER BY userid, timestamp`, `AS OF SYSTEM TIME` | same |
| `event-exporter/export_synthetic_events.py` | timestamp range + JSON filters, no userid | full scan today and after. Manual tool |
| `replybot/lib/responses/debugger.js` | `WHERE userid=$1 AND (timestamp, hsh) > (...) ORDER BY timestamp, hsh` | manual tool. Its comment already assumes a `(userid, timestamp)` order |
| `replybot/lib/responses/pgstream.js` | global `ROW_NUMBER() OVER (ORDER BY timestamp)` | manual full-replay tool. Full sort today and after |
| `devops/backfill` | walks `(hsh, userid)`; `UPDATE ... SET account_id, platform` | finished (Phase 1.5). See §6 for the 3.2 reuse |
| facebot testrunner, test suites | test inserts and reads | none |

No production reader uses `platform` from `messages`. Dean, dashboard-server,
sql_exporter, botserver and the Go services do not touch the table.

## 3. Target layout and why

```sql
PRIMARY KEY (userid, "timestamp", hsh)
UNIQUE INDEX messages_hsh_userid_key (hsh, userid)   -- created by ALTER PRIMARY KEY
```

### Uniqueness does not change

`(hsh, userid)` stays unique through the retained unique index. The new
primary key contains both columns, so it is unique whenever `(hsh, userid)` is.
An insert that would collide on the primary key collides on the unique index
first, and `ON CONFLICT ... DO NOTHING` swallows it. Scribble cannot get a new
`23505`.

Keeping `(hsh, userid)` is a decision, not inertia. Deduplicating on the new
key `(userid, timestamp, hsh)` would drop the unique index (~9 GiB logical) but
would stop catching the same payload arriving with a different Kafka
timestamp, for example a Meta webhook retry. That is a behaviour change, so it
is out of scope.

### Plans, verified locally on v24.1.28 with production statistics injected

| Query | today | target |
|---|---|---|
| replay, scoped, with `OR account_id IS NULL` | 2 spans on the covering index, then **top-k sort** | `primary` span `/userid`, filter on account, **limit with no sort** |
| replay, scoped, after 3.1 | 1 span on the covering index, limit | same as above, filter `account_id = $2` |
| replay, unscoped | covering index, merge join, sort | `primary`, merge join, sort. Unchanged |
| exporter | covering index, filter, sort | `primary`, **timestamp range pushed into the span, no sort** |
| scribble insert | anti-join on `primary`, arbiter `primary` | anti-join on `messages_hsh_userid_key`, arbiter `messages_hsh_userid_key` |

No plan gets an index join. Replay and export get slightly better. The tie
order is unchanged: today's index orders ties by its `hsh` suffix, and so does
the new key.

The cost of leaving `account_id` out of the key: a scoped replay also reads
that user's rows on their other accounts and filters them out. Stats say
1,239,689 distinct users against 1,260,839 distinct `(userid, account_id)`, so
this affects about 2% of conversations.

### Alternatives considered

| Layout | Verdict |
|---|---|
| **A. `PK (userid, account_id, timestamp, hsh)` + `UNIQUE (hsh, userid)`** | Rejected for now. Plans are the same as the target (verified). It **cannot start until Phase 3.2** is done: the `''` sentinel pass, the 399 GiB removal-gate scan, and `SET NOT NULL`. None of those has started. In exchange it saves the ~2% cross-account read. It does not key the conversation fully either, because `platform` is not in it. Any later correction to `account_id` would also become a key update (delete plus insert). |
| **B. `PK (userid, hsh)` + non-storing `(userid, account_id, timestamp)`** | Rejected. It needs no extra unique index, since the key is the dedup constraint, and no 3.2. But a user's rows are in hash order: replay scans all of them, then sorts, with no early stop at the limit. The optimizer did not even use the narrow index. An archive cut by time would delete scattered rows. |
| **C. Keep `PK (hsh, userid)`, swap the covering index for a non-storing one** | Rejected as the end state. It saves the same disk with no key rewrite, but every replay does an index join: one random lookup per event into a hash-ordered table, spread over many ranges. It is used as the **interim** state in §4, behind a canary. |
| **D. One-shot `ALTER PRIMARY KEY` with the covering index still present** | Allowed only behind a disk gate (§4, "the fast path"). It rebuilds the covering index too, so the peak is ~190 GiB on the fullest store (81%). |
| **E. Do nothing until hot/cold archive** | Rejected. The archive is far off, and it is simpler on the target layout (§7). |

## 4. Mechanics on v24.1

Each statement below was confirmed against a local v24.1.28 node unless
marked otherwise.

- **`ALTER PRIMARY KEY` keeps the old key as a unique index.** On both schema
  changers it created `messages_hsh_userid_key (hsh, userid)`. That is the index
  scribble needs, so the dedup survives with no code change.
- **It rebuilds every secondary index.** The covering index came back with a
  new index ID under both changers. This is why the covering index must be
  gone before the key change. Otherwise the change writes a third copy of
  `content`.
- **The zone config survives.** `range_min/max_bytes` stayed on the table.
- **A nullable column cannot enter the key** (`42P15`). This is why A needs 3.2.
- **A `DROP INDEX` stops reads at once.** The index leaves the public state in
  the first post-commit stage. So the covering index cannot be dropped in the
  same transaction as the key change. Replay would full-scan `(hsh, userid)` for
  the hours the backfill runs.
- **Writes keep going during the job.** Inserts are written to both old and new
  indexes (and to temporary indexes), so insert cost roughly doubles for a few
  hours. Inserts run at well under 1 row/s on average (~20M rows in 2026 so far),
  so this is negligible. Reads use the old descriptors until the swap.
- **Use the legacy changer with a smaller batch.** 28a wedged on production
  under the declarative changer: `fraction_completed` stuck at 0, the error
  column empty, the SQL pool exhausted. The declarative changer ignores
  `bulkio.index_backfill.batch_size`. Apply the same way 26 and 28a were applied:
  `SET use_declarative_schema_changer = 'off'` plus
  `SET CLUSTER SETTING bulkio.index_backfill.batch_size = 10000`. Reset the
  setting afterwards (live value: 50000).
- **A low-disk store pauses the job. It does not corrupt it.** Bulk ingestion
  refuses below `kv.bulk_io_write.min_capacity_remaining_fraction` (0.05 live).
  Seen locally by accident: `store 1 has insufficient remaining capacity to
  ingest data (remaining: 1.9 GiB / 0.5%, min required: 5.0%)`, and the job went
  to `paused`.
- **Node restarts (not reproduced locally).** Schema-change jobs are adopted by
  another node and resume from the backfill's checkpoint. Production nodes
  restarted three times during the 1.5 backfill (`57P01`). Expect the client
  session to die and the job to keep running. Check `SHOW JOBS`, never the exit
  code. All of the traps in `conversation-identity.md` §5.2 apply: the
  `description` truncated to 69 characters, a waiting `CREATE INDEX` session
  shown as IDLE, and `IF NOT EXISTS` being a no-op after a cancelled build.
- **Space comes back late.** Dropped indexes are garbage-collected after
  `gc.ttlseconds` (25h). The chained protected timestamp of the daily backup
  also holds garbage until a backup completes after the drop. Expect ~25–48h.
  Do not lower the TTL: the backups depend on it.
- **The next incremental backup re-copies the whole new key** (~170 GiB
  logical) to `gs://vlab-research-crdb-backups`. It will run long once. The
  weekly full backup gets smaller afterwards.
- **zstd.** Every SST the rewrite writes uses zstd (migration 37). The rewrite
  therefore converts `messages` to zstd at once, instead of waiting for cold
  bottom-level compactions. Savings measured after the change will include
  that gain. The §5 figures assume snappy.
- **Duration (estimated).** Migration 26 built a 129 GiB covering index on
  production in 150 min under the same settings. The new key is ~164 GiB plus
  two narrow indexes, so expect **3–6 hours**. The new key is written in
  `userid` order while it is read in `hsh` order, so ingestion overlaps more
  than an index build does. Budget toward the high end.

### Step order (recommended path)

Migration numbers: 37 is zstd (`origin/feature/crdb-zstd`). Take the next free
numbers when this is authored. `38a`–`38d` below are placeholders. Every file
is `chatroach.`-qualified. Apply each with
`kubectl exec -i ... ./cockroach sql`, not `run-migration.sh`, and verify
against the schema.

| Step | File | What | Per-store disk, fullest store (108.5 GiB today) |
|---|---|---|---|
| 0 | — | Preconditions, below | 108.5 |
| 1 | `38a` | `CREATE INDEX messages_userid_account_timestamp_key_idx ON messages (userid, account_id, timestamp)`, **no STORING**. Guard: no build job still running (match a short `description` prefix). Then `ALTER INDEX ...@messages_userid_account_timestamp_idx NOT VISIBLE` | +~2.5 → ~111 |
| 2 | — | **Soak 1–2 days.** Replay now runs narrow index → index join to `primary` (EXPLAIN-verified locally). Watch replybot replay latency and errors. Revert is one instant statement: `ALTER INDEX ... VISIBLE` | ~111 |
| 3 | `38b` | `DROP INDEX messages_userid_account_timestamp_idx`. Guard: the narrow index exists and is visible | ~111, dropping to ~72 after GC |
| 4 | `38c` | `ALTER TABLE chatroach.messages ALTER PRIMARY KEY USING COLUMNS (userid, "timestamp", hsh)`, legacy changer, batch 10000. Guards: the covering index is gone; no other schema job on `messages`. Disk gate below | peak ~117 if GC finished, ~156 (66%) if not |
| 5 | `38d` | `DROP INDEX messages_userid_account_timestamp_key_idx`. Guards: the primary key is `(userid, timestamp, hsh)`; `messages_hsh_userid_key` exists | — |
| 6 | — | Wait for GC (25–48h), then measure (§5) | **~72 final** |

**Disk gate for step 4.** Start only if, on every store,
`used + 46 GiB ≤ 177 GiB` (75% of 235.9). The 46 is one content copy plus two
narrow indexes. Today that means used ≤ 131 GiB. After step 3 every store
qualifies **without waiting for GC**. Waiting shortens the degraded-replay
window by nothing and buys ~40 GiB of extra margin. Take it if the soak is
calm.

**The fast path (alternative D).** Skip steps 1–3 and run step 4 with the
covering index still present, then drop the rebuilt covering index. The peak is
used + ~82 GiB. The gate is the same: ≤ 75% means used ≤ 95 GiB on every store.
**Today no store qualifies** (100.5–108.5), so this path is closed unless zstd
first shrinks the stores by ~14 GiB. Its advantage is that replay never runs on
an index join.

**Why the recommended path costs a degraded window.** From step 2 to the end of
step 4, roughly 2–4 days, replay does an index join. Average users have ~95
events, which is cheap. Users near the 10,000 limit do up to 10,000 point
lookups. Step 2 measures this on production with an instant revert, so the
risk is observable before anything irreversible happens.

### Preconditions (step 0)

- Zero under-replicated ranges. Daily backups succeeding.
- No other bulk job touching `messages`: not the 3.2 sentinel pass, not the
  removal-gate scan, not an index build. Check
  `SELECT job_id, job_type, status, description FROM [SHOW JOBS] WHERE status IN ('running','paused','pending')`.
- No CockroachDB upgrade, operator migration or node-pool change in flight.
- `df` on all four stores recorded in this file before each step.
- Run outside the traffic peak. The rewrite is I/O heavy.

## 5. Expected savings

| | today | after |
|---|---|---|
| `messages` logical | 327.3 GiB | ~173 GiB (164 key + ~9 unique index, estimated from column sizes) |
| physical per store | 100.5–108.5 GiB | **~64–72 GiB** (snappy basis; zstd makes this smaller) |
| cluster physical | ~416 GiB | ~270 GiB (**−~150 GiB**) |
| `messages` ranges | ~2,960 | ~1,550 |
| replicas per node | ~3,200 | **~2,150** |

**Money.** Disk alone is small. At $0.17/GiB-month (`planning/gcp-cost-reduction.md`),
re-provisioning 4 × 240 GiB as 4 × 160 GiB saves ~$54/month. GCE persistent
disks cannot shrink in place: the saving is collected only when the PVCs are
re-created, which is the operator migration. Size the new PVCs from the
post-change number. The larger payoffs:

- **Fewer replicas.** About a third fewer per node. That is Go heap and Raft
  CPU, which is what the memory plan is trying to cut (`8000Mi` → `~4000Mi`, then
  `e2-highmem-4` → `e2-standard-4`).
- **3 nodes becomes plausible.** About 270 GiB physical over 3 stores is ~90
  GiB each, against 240 GiB PVCs.
- **Smaller weekly full backups.**

## 6. Dependencies and sequencing

| Against | Relationship |
|---|---|
| **2.1, 2.2** | Independent. |
| **3.1** (drop `OR account_id IS NULL`) | Independent. Both query shapes plan cleanly on the target (verified). 3.1 also turns the replay filter into a single equality. |
| **3.2** (`account_id` NOT NULL) | Independent of this layout. Two tools need adjusting if this lands first. `devops/backfill` walks `(hsh, userid)`; after the change that walk is served by `messages_hsh_userid_key` and needs an index join for `content`. Re-point its cursor to `(userid, timestamp, hsh)` before reusing it for the sentinel pass. The removal-gate scan's advice to "slice over the `hsh` keyspace" becomes "slice over `userid`". |
| **3.4** (rename) | Independent. |
| migration 26's re-run guard | **It will fire.** It asserts that *every* unique index on `messages` is exactly `(hsh, userid)`. The new key `(userid, timestamp, hsh)` fails that (reproduced). Fresh databases run 26 before 38c, so test harnesses are unaffected. Re-running 26 on production after this would abort. Rewrite the guard as "a unique index on exactly `(hsh, userid)` exists" in the same PR as 38c, which is the property scribble actually needs. |
| zstd (migration 37) | Compatible. Let it settle a few days first so the stores' ratio is known; the rewrite then lands in zstd. |
| operator migration / PVC resize | Do this first, so the new PVCs are sized from ~70 GiB used, not ~105. |
| "Do not delete anything before Phase 3" | That rule in `CLAUDE.md` is about the planning documents for the migration. In any case this change deletes no rows and no columns, only a redundant physical copy. Open question 3 asks the human to confirm. |

Code and docs to change with 38c (no behaviour change):

- `scribble/message.go` comment and `scribble/README.md`: "Widening it would
  mean ALTER PRIMARY KEY on a 384 GiB table" stops being the reason. The
  conflict target stays `(hsh, userid)`.
- `replybot/lib/chatbase/chatbase.js` comment on `SELECT content` (it names
  migration 19's index).
- `documentation/cockroachdb-storage.md` index tables.

## 7. Hot/cold archive (out of scope, but shaped by this)

The archive design is: checkpoint state, then move a user's events from before
the checkpoint to GCS, so replay skips them. On the target layout a user's
events older than T are one contiguous key span, `[/userid, /userid/T)`. Copy
and delete are both range operations, and replay after a checkpoint can seek
straight to `/userid/T`. (The exporter plan already pushes a timestamp bound
into the span.) On today's `(hsh, userid)` key the same rows are scattered
across the whole table, and the covering index would have to be cleaned in
step. Nothing here commits the archive design.

## 8. Rehearsal, verification, rollback

### Local (done for this plan; repeat when authoring)

`docker run cockroachdb/cockroach:v24.1.28 start-single-node --insecure --store=type=mem,size=3GiB`
(use an in-memory store: a nearly full host disk trips the 5% ingest floor).
Build the live DDL. Inject production statistics
(`SHOW STATISTICS USING JSON FOR TABLE messages`, read-only, kept local because
the histograms contain user ids). Then run steps 1–5 and EXPLAIN the five
queries in §3. Expected results are the §3 table. Also run a duplicate insert
with `ON CONFLICT (hsh, userid) DO NOTHING` (expect `INSERT 0 0`).

### Staging (`vstag`)

Run the same files in the same order. Staging is one node with a 5Gi PVC and
1.4 GiB free. After step 3, wait out its 4h GC TTL before step 4, because the
rewrite needs ~1.2 GiB there. If that is too tight, grow the PVC through the
values file first. Verify:

- `SHOW CREATE TABLE messages` matches §3. The zone config is unchanged.
- The scribble-messages sink did not restart (`42P10` would mean the arbiter
  is gone).
- A replay on a real staging conversation returns the same content list, in
  the same order, before step 1 and after step 5. Capture it with a one-off
  `Chatbase.get()` call or the SQL from §2.
- The exporter returns the same rows for a small survey before and after.
- `messages_hsh_userid_key` appears as the arbiter in `EXPLAIN` of the scribble
  insert.

### Production verification after each step

```sql
SHOW INDEXES FROM chatroach.messages;
SELECT job_id, job_type, status, fraction_completed, left(description, 60)
  FROM [SHOW JOBS] WHERE status NOT IN ('succeeded','canceled') ;
SELECT node_id, round(used/1073741824.0,1) used_gib, round(available/1073741824.0,1) avail_gib
  FROM crdb_internal.kv_store_status ORDER BY 1;
EXPLAIN SELECT m.content FROM messages m
  LEFT JOIN (SELECT userid, message_pointer FROM states WHERE userid = '<id>' AND pageid = '<acct>') s USING (userid)
  WHERE m.userid = '<id>' AND (m.account_id = '<acct>' OR m.account_id IS NULL)
    AND (s.message_pointer IS NULL OR s.message_pointer <= m.timestamp)
  ORDER BY m.timestamp ASC LIMIT 10001;
EXPLAIN INSERT INTO messages (userid, timestamp, content, account_id, platform)
  VALUES ('x', now(), '{}', 'a', 'whatsapp') ON CONFLICT (hsh, userid) DO NOTHING;
-- after GC: per-index size (slow, live per-range scan; not a table scan)
SELECT index_name, round(sum(range_size_mb)/1024.0,1) gib, count(*) ranges
  FROM [SHOW RANGES FROM TABLE messages WITH DETAILS, INDEXES] GROUP BY 1;
```

Also watch scribble sink restarts, replybot replay latency and errors, and the
next incremental backup's duration.

### Rollback

| After | Rollback | Cost |
|---|---|---|
| step 1 | `ALTER INDEX ...@messages_userid_account_timestamp_idx VISIBLE`; drop the narrow index | instant |
| step 3 | recreate the covering index (migration 26's `CREATE INDEX`, legacy changer, batch 10000) | ~150 min, +40 GiB per store |
| step 4, job still running | `CANCEL JOB <id>`; wait for `canceled`. The old key is untouched; the partial new indexes become garbage | up to 25–48h of garbage |
| step 4, job done | `ALTER PRIMARY KEY USING COLUMNS (hsh, userid)`, then drop the extra unique indexes | another full rewrite. Treat step 4 as one-way |
| step 5 | recreate the narrow index | minutes |

## 9. Open questions for the human

1. **Interim index-join window or wait for disk?** The recommended path accepts
   2–4 days of index-join replay so that peak disk stays near today's level.
   The alternative is to wait until zstd brings every store under ~95 GiB and
   use the one-shot path. Recommendation: the interim path, because step 2 is a
   canary with an instant revert.
2. **Confirm `account_id` stays out of the key.** Layout A would save ~2% of
   replay reads, but only after 3.2, which has not started. Choosing A later
   means a second full rewrite.
3. **Does "nothing gets deleted before Phase 3" cover dropping a redundant
   index?** No row and no column is removed.
4. **Migration 26's guard.** Rewrite it in the 38c PR (recommended), or accept
   that 26 can no longer be re-run on production.
5. **Keep `(hsh, userid)` dedup semantics?** Recommended, so that webhook
   retries with new Kafka timestamps stay deduplicated. Dropping it saves ~9 GiB
   logical and changes behaviour.
6. **Order against the operator migration.** Recommended: this first, so the
   new PVCs are sized from the smaller footprint.
7. **Staging PVC.** Rehearse on 5Gi with a GC wait, or grow it first?

## 10. Observations outside this plan's scope

- Statistics say `messages.platform` is NULL on ~55M of 117.7M rows. Nothing
  reads it, and `multi-platform-plan.md` drops platform NOT NULL as a goal, but
  the size of that number is not documented anywhere else.
- `messages.id` is NULL on ~110M rows and nothing reads it except the manual
  debugger's `SELECT *`.
- `planning/conversation-identity.md` §3.5 still says migrations 26–28b are
  "not applied in prod". They are (see `multi-platform-plan.md`).
- `documentation/cockroachdb-storage.md`'s "Current state 2026-10-01" table
  predates migrations 29 and 35. The measured section added with this plan
  supersedes it for `messages`.
