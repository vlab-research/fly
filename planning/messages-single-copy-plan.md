# Plan: store each `messages` row's content once

**Status: plan only, revised 2026-12-03.** Nothing here has been applied
anywhere. The decision to do it is made. **It runs after multi-platform Phase
3.1 and 3.2 are complete.** This file decides how.

Read first: `documentation/cockroachdb-storage.md` (how `messages` is read),
`planning/multi-platform-plan.md` (Phase 3) and
`planning/messages-account-not-null-todo.md` (3.2). The headers of migrations
26, 28a and 29 hold the traps this plan relies on.

## TL;DR

- Today `content` is stored twice: once in `primary (hsh, userid)` and once in
  `messages_userid_account_timestamp_idx`, which `STORES (content, platform)`.
  Each copy is ~164 GiB logical, about 40 GiB physical per store.
- **Target:** `PRIMARY KEY (userid, account_id, timestamp, hsh)`, plus a
  `UNIQUE (hsh, userid)` index with no stored columns for scribble's dedup. No
  other index.
- **Decision (user, 2026-12-03): account_id stays in keys; it must be NOT NULL
  everywhere first.** A nullable column cannot go into a primary key (`42P15`,
  reproduced locally). This plan therefore **hard-depends on Phase 3.2**.
- **Order:**
  1. Add a narrow interim index.
  2. Retire the covering index as a NOT VISIBLE canary.
  3. Drop the covering index.
  4. `ALTER PRIMARY KEY`.
  5. Drop the interim index.

  This keeps peak disk at or near today's level. The one-shot route would peak
  at ~81% on the fullest store at today's usage, and is gated.
- **Savings:** ~37 GiB physical per store (~150 GiB across the cluster), before
  any zstd gain, and ~1,050 fewer replicas per node.
- **Timing:** before the operator migration, so the new PVCs are sized from the
  smaller footprint.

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
| `account_id` NULL | 54,960 (stats estimate). These become `''` in 3.2 |
| `platform` NULL | 55,188,638 (stats estimate). Nothing reads `messages.platform` |
| stores | 4 × 235.9 GiB; used 104.0 / 108.5 / 100.5 / 103.4 GiB; available 125.0–133.1 GiB |
| compression | ~3.0–3.1 logical per physical byte (snappy). Migration 37 switched new files to zstd at 12:45 UTC today |
| replicas per node | 3,193–3,242 |
| backups | `chatroach_backup`: daily incremental + weekly full, `revision_history`, chained protected timestamps. Last success 2026-12-03 00:00 |

Row age (timestamp histogram): 2020 9%, 2021 30%, 2022 18%, 2023 13%, 2024 6%,
2025 9%, 2026 17%.

Derived, per store: `messages` is ~245 GiB logical (327 GiB × RF3 ÷ 4), so
**~79 GiB physical**. Each `content` copy is **~40 GiB physical per store**.

Staging (`vstag`, 2026-12-03) has the same schema on a single node, with a 5Gi
PVC and 1.4 GiB available. Its `messages` is 5.8 + 5.8 GB logical: 162,884 rows
averaging 35.5 KB. Staging proves mechanics and plans. It cannot prove disk or
duration.

**These numbers will be stale by the time this runs.** Phase 3 has not
started. Re-measure everything in this section before step 1.

## 2. Who reads and writes `messages`

Verified by grepping the whole repo (Go, JS, Python, SQL, Helm templates).

| Who | Query | Needs |
|---|---|---|
| scribble `message.go` | `INSERT ... ON CONFLICT (hsh, userid) DO NOTHING` | a unique index on exactly `(hsh, userid)` |
| replybot `Chatbase.get()` (`replybot/lib/chatbase/chatbase.js:82`) | after 3.1: `SELECT content ... WHERE userid=$1 AND account_id=$2`, left-joined to `states.message_pointer`, `ORDER BY timestamp LIMIT 10001` (`STATE_STORE_LIMIT=10000`). Also an unscoped variant (`account: null`) | one conversation's rows in timestamp order |
| exporter `full_messages` (`exporter/exporter/exporter.py:733`) | `WHERE userid IN (<=500 ids) [AND timestamp range] ORDER BY userid, timestamp`, `AS OF SYSTEM TIME` | a user's rows across accounts, sorted |
| `event-exporter/export_synthetic_events.py` | timestamp range + JSON filters, no userid | a full scan today and after. Manual tool |
| `replybot/lib/responses/debugger.js` | `WHERE userid=$1 AND (timestamp, hsh) > (...) ORDER BY timestamp, hsh` | manual tool |
| `replybot/lib/responses/pgstream.js` | global `ROW_NUMBER() OVER (ORDER BY timestamp)` | manual full-replay tool. A full sort today and after |
| `devops/backfill` | walks `(hsh, userid)`; `UPDATE ... SET account_id, platform` | the 3.2 sentinel pass reuses it, on the old key, before this plan |
| facebot testrunner, test suites | test inserts and reads | none |

No production reader uses `platform` from `messages`. Dean, dashboard-server,
sql_exporter, botserver and the Go services do not touch the table. Every
production reader has an explicit `ORDER BY`. None depends on key order.

## 3. Target layout and why

```sql
PRIMARY KEY (userid, account_id, "timestamp", hsh)
UNIQUE INDEX messages_hsh_userid_key (hsh, userid)   -- created by ALTER PRIMARY KEY
```

The key is the conversation's replay order. One conversation's events form one
contiguous key span.

### Uniqueness does not change

`(hsh, userid)` stays unique through the retained unique index. The new primary
key contains both columns, so it is unique whenever `(hsh, userid)` is. An
insert that would collide on the primary key collides on the unique index first,
and `ON CONFLICT ... DO NOTHING` swallows it. Scribble cannot get a new `23505`.

Keeping `(hsh, userid)` is a decision, not inertia. Deduplicating on the new key
would drop the unique index (~9 GiB logical). But it would stop catching the
same payload arriving with a different Kafka timestamp, for example a Meta
webhook retry. That is a behaviour change, so it is out of scope.

### Plans

Verified locally on v24.1.28, with production statistics injected and
`account_id` NOT NULL. The `OR account_id IS NULL` branch is gone (3.1).

| Query | today | target |
|---|---|---|
| replay, scoped, `LIMIT 10001` | (today's query, with the 3.1 branch) 2 spans on the covering index, then **top-k sort** | `primary`, one span `/userid/account`, **limit, no sort**. A pure prefix scan |
| replay, scoped, no limit | — | `primary`, one span, **no sort** |
| replay, unscoped | covering index, merge join, sort | `primary` span `/userid`, merge join, sort. Unchanged |
| exporter | covering index, filter, sort | `primary` span `/userid`, filter, sort. Unchanged |
| scribble insert | anti-join on `primary`, arbiter `primary` | anti-join on `messages_hsh_userid_key`, arbiter `messages_hsh_userid_key` |

No plan gets an index join. Within a conversation, rows with equal timestamps
are ordered by `hsh`, as today.

### The `''` sentinel rows

After 3.2, the ~55k rows with no derivable account carry `account_id = ''`.
Within a user they sort **first** in the new key, ahead of every real account,
whatever their timestamp. Checked locally by inserting a `''` row and then
changing the key:

- Scoped replay (`account_id = $2`) never reads them. Whether a conversation
  should still replay them is a 3.1 question, answered before this plan runs.
- Unscoped replay and the exporter read them in the user's span and then sort by
  timestamp. The `''` row came out in timestamp order, not key order.
- Only a reader that relies on key order without an `ORDER BY` would see them out
  of place. No production reader does (§2).

### Rejected alternatives

| Layout | Why not |
|---|---|
| `PK (userid, timestamp, hsh)`, `account_id` not in the key | It doesn't need 3.2, but the user decided account_id belongs in keys. |
| `PK (userid, hsh)` + non-storing `(userid, account_id, timestamp)` | Rows are in hash order, so replay has to sort and can't stop at the limit. |
| Keep `PK (hsh, userid)` and swap the covering index for a non-storing one | Every replay does an index join, permanently. Used only as the interim state in §4. |
| One-shot `ALTER PRIMARY KEY` with the covering index still present | Allowed only behind the disk gate in §4. |
| Do nothing until hot/cold archive | The archive is far off, and it is simpler on this layout (§7). |

## 4. Mechanics on v24.1

Each point was confirmed against a local v24.1.28 node unless marked otherwise.

- **`ALTER PRIMARY KEY` keeps the old key as a unique index.** On both schema
  changers it created `messages_hsh_userid_key (hsh, userid)`. That is the
  index scribble needs.
- **It rebuilds every secondary index, including the covering one.** The
  covering index came back with a new index ID under both changers. That
  happened even though its key plus the new key suffix is exactly the new
  primary key. So the covering index must be gone before the key change.
  Otherwise the change writes a third copy of `content`.
- **The new key cannot serve reads before the swap.** Reads use the old
  descriptors until the job finishes. Replay needs a usable
  `(userid, account_id, timestamp)` index the whole time. **The interim narrow
  index is still needed**; having account_id in the new key does not remove it.
- **A `DROP INDEX` stops reads at once.** The covering index cannot be dropped
  in the same transaction as the key change. Replay would full-scan
  `(hsh, userid)` for the hours the backfill runs.
- **The zone config survives the key change.**
- **`account_id` updates become key updates.** After the change, an `UPDATE` of
  `account_id` is a delete plus an insert. Every correction belongs in 3.2,
  before this plan.
- **Writes keep going during the job.** Inserts are written to both the old and
  new indexes, so insert cost roughly doubles for a few hours. Inserts average
  under 1 row/s: 17% of rows, about 20M, carry a 2026 timestamp. Reads use the
  old descriptors until the swap.
- **Use the legacy schema changer and a smaller batch.** Migration 28a wedged on
  production under the declarative changer: `fraction_completed` stuck at 0,
  the error column empty, the SQL pool exhausted. The declarative changer
  ignores `bulkio.index_backfill.batch_size`. Apply the way 26 and 28a were
  applied:
  - `SET use_declarative_schema_changer = 'off'`
  - `SET CLUSTER SETTING bulkio.index_backfill.batch_size = 10000`
  - afterwards, reset the batch size (live value: 50000).
- **A low-disk store pauses the job. It does not corrupt it.** Bulk ingestion
  refuses below `kv.bulk_io_write.min_capacity_remaining_fraction` (0.05 live).
  Seen locally: `store 1 has insufficient remaining capacity to ingest data
  (remaining: 1.9 GiB / 0.5%, min required: 5.0%)`, and the job paused.
- **Node restarts (not reproduced locally).** Schema-change jobs are adopted by
  another node and resume from the backfill checkpoint. Production nodes
  restarted three times during the 1.5 backfill (`57P01`). Expect the client to
  die and the job to keep running. Check `SHOW JOBS`, never the exit code. All
  of `conversation-identity.md` §5.2 applies:
  - `SHOW JOBS` truncates `description` to 69 characters.
  - A waiting session shows as IDLE.
  - `IF NOT EXISTS` is a no-op after a cancelled build.
- **Space comes back late.** Dropped indexes are garbage-collected after
  `gc.ttlseconds` (25h). The daily backup's chained protected timestamp also
  holds garbage until a backup completes after the drop. Expect 25–48h. Do not
  lower the TTL: the backups depend on it.
- **The next incremental backup re-copies the whole new key** (~170 GiB
  logical). It runs long once. The weekly full backup is smaller afterwards.
- **zstd.** Every SST the rewrite writes is zstd (migration 37). The rewrite
  converts `messages` to zstd in one pass. The figures in §5 assume snappy.
- **Duration (estimated): 3–6 hours.** Migration 26 built a 129 GiB covering
  index on production in 150 min under the same settings. Here the new key is
  ~164 GiB plus two narrow indexes. The key is read in `hsh` order and written
  in `userid` order, so budget toward the high end.

### Preconditions (step 0)

- **Phase 3.1 done.** `chatbase.get()` no longer has `OR account_id IS NULL`,
  and production runs that build.
- **Phase 3.2 done.** The sentinel pass is finished, and
  `SHOW CREATE TABLE chatroach.messages` shows `account_id VARCHAR NOT NULL`.
  Step 4 has its own guard for this: it aborts with a clear message rather
  than failing with `42P15` mid-file.
- No account_id corrections are pending (see above).
- Zero under-replicated ranges, and daily backups are succeeding.
- No other bulk job is touching `messages`: no index build, no backfill, no
  full scan. Check with
  `SELECT job_id, job_type, status, description FROM [SHOW JOBS] WHERE status IN ('running','paused','pending')`.
- No CockroachDB upgrade, operator migration or node-pool change is in flight.
- §1 has been re-measured. Record `df` on all four stores here before each step.
- Run outside the traffic peak.

### Step order (recommended path)

Migration numbers: 37 is zstd, so take the next free numbers when authoring.
`38a`–`38d` are placeholders. Qualify every name with `chatroach.`. Apply with
`kubectl exec -i ... ./cockroach sql`, not `run-migration.sh`, and verify
against the schema.

| Step | File | What | Per-store disk, fullest store (108.5 GiB today) |
|---|---|---|---|
| 0 | — | Preconditions above | 108.5 |
| 1 | `38a` | `CREATE INDEX messages_userid_account_timestamp_key_idx ON messages (userid, account_id, timestamp)`, **no STORING**. Guard: no build job still running (match a short `description` prefix). Then `ALTER INDEX ...@messages_userid_account_timestamp_idx NOT VISIBLE` | +~2.5 → ~111 |
| 2 | — | **Soak 1–2 days.** Replay runs narrow index → index join to `primary` (EXPLAIN-verified locally). Watch replybot replay latency and errors. Revert is one instant `ALTER INDEX ... VISIBLE` | ~111 |
| 3 | `38b` | `DROP INDEX messages_userid_account_timestamp_idx`. Guard: the narrow index exists and is visible | ~111, down to ~72 after GC |
| 4 | `38c` | `ALTER TABLE chatroach.messages ALTER PRIMARY KEY USING COLUMNS (userid, account_id, "timestamp", hsh)`, legacy changer, batch 10000. Guards: `account_id` is NOT NULL; the covering index is gone; no other schema job on `messages`. Disk gate below | peak ~117 if GC is done, ~156 (66%) if not |
| 5 | `38d` | `DROP INDEX messages_userid_account_timestamp_key_idx`. Guards: the primary key is `(userid, account_id, timestamp, hsh)`; `messages_hsh_userid_key` exists | — |
| 6 | — | Wait for GC (25–48h), then measure (§5) | **~72 final** |

**Disk gate for step 4.** On every store, `used + 46 GiB ≤ 177 GiB` (75% of
235.9). The 46 GiB is one content copy plus two narrow indexes. After step 3,
every store qualifies today without waiting for GC. Waiting buys ~40 GiB of
margin, at the cost of one more day of index-join replay.

**The fast path.** Skip steps 1–3: run step 4 with the covering index still
present, then drop the rebuilt covering index. The peak is used + ~82 GiB, so
the same 75% gate requires used ≤ 95 GiB on every store. **Today no store
qualifies** (100.5–108.5). By the time Phase 3 is done, zstd may have brought
the stores under that line, so re-check then. Its advantage is that replay
never runs on an index join.

**The interim window.** On the recommended path, replay does an index join from
step 2 to the end of step 4, roughly 2–4 days. That is cheap for the average
user, who has ~95 events. A user near the 10,000-event limit costs up to 10,000
point lookups. Step 2 measures this on production behind an instant revert.

## 5. Expected savings

| | today | after |
|---|---|---|
| `messages` logical | 327.3 GiB | ~173 GiB (164 key + ~9 unique index, estimated from column sizes) |
| physical per store | 100.5–108.5 GiB | **~64–72 GiB** (snappy basis; zstd makes it smaller) |
| cluster physical | ~416 GiB | ~270 GiB (**−~150 GiB**) |
| `messages` ranges | ~2,960 | ~1,550 |
| replicas per node | ~3,200 | **~2,150** |

**Money.** Disk alone is small. At $0.17/GiB-month
(`planning/gcp-cost-reduction.md`), re-provisioning 4 × 240 GiB as 4 × 160 GiB
saves ~$54/month. GCE persistent disks cannot shrink in place, so that saving
comes only when the PVCs are re-created in the operator migration. The larger
payoffs:

- about a third fewer replicas per node, which means less Go heap and Raft CPU
  (the memory plan's target);
- a 3-node cluster becomes plausible, at ~90 GiB per store;
- smaller weekly full backups.

## 6. Dependencies and sequencing

| Against | Relationship |
|---|---|
| **3.1** (drop `OR account_id IS NULL`) | **Hard prerequisite.** The 3.1 build must be live before step 1. The plans in §3 assume it. |
| **3.2** (`account_id` NOT NULL, `''` sentinel) | **Hard prerequisite** (`42P15` otherwise). 3.2 itself waits on the removal-gate scan (399 GiB), the batched sentinel pass and the `SET NOT NULL` validation scan. None of these has started. |
| 2.1, 2.2, 3.4 | Independent. 3.4 renames `states.pageid`, not `messages.account_id`. |
| `devops/backfill` | The 3.2 sentinel pass runs on the old key and needs no change. After this plan, the tool's `(hsh, userid)` cursor would be served by `messages_hsh_userid_key` plus an index join for `content`. Any later reuse should first re-point the cursor to `(userid, account_id, timestamp, hsh)`. Its `UPDATE account_id` would become a key update. |
| migration 26's re-run guard | **It will fire.** It asserts that *every* unique index on `messages` is exactly `(hsh, userid)`, and any wider primary key fails that (reproduced). Fresh databases run 26 before 38c, so test harnesses are unaffected. Rewrite the guard in the 38c PR to check that "a unique index on exactly `(hsh, userid)` exists", which is the property scribble needs. |
| zstd (migration 37) | Compatible, and long settled by then. |
| **operator migration / PVC resize** | **Decided: this plan goes first**, so the new PVCs are sized from ~70 GiB used, not ~105. That makes the operator migration wait on Phase 3 too. If Phase 3 slips far, raise the ordering again. |
| "Do not delete anything before Phase 3" | Satisfied by construction: this runs after Phase 3, and it deletes no rows or columns anyway. |

Code and doc edits to ship with 38c (no behaviour change):

- the `scribble/message.go` comment and `scribble/README.md`, which give "Widening
  it would mean ALTER PRIMARY KEY on a 384 GiB table" as the reason. The
  conflict target stays `(hsh, userid)`.
- the `replybot/lib/chatbase/chatbase.js` comment on `SELECT content`, which
  names migration 19's index.
- the index tables in `documentation/cockroachdb-storage.md`.

## 7. Hot/cold archive (out of scope, but shaped by this)

The archive design is to checkpoint state, then move a conversation's events
from before the checkpoint to GCS, so replay skips them. On the target layout,
a conversation's events older than T form one contiguous span,
`[/userid/account, /userid/account/T)`:

- copying and deleting them are range operations;
- replay after a checkpoint can seek straight to `/userid/account/T`.

On today's `(hsh, userid)` key the same rows are scattered across the whole
table, and the covering index would have to be cleaned in step. Nothing here
commits the archive design.

## 8. Rehearsal, verification, rollback

### Local (done for this plan; repeat when authoring)

1. Start `docker run cockroachdb/cockroach:v24.1.28 start-single-node --insecure --store=type=mem,size=3GiB`.
   Use an in-memory store: a nearly full host disk trips the 5% ingest floor.
2. Build the live DDL.
3. Set `account_id = ''` where it is NULL, then `SET NOT NULL`.
4. Inject production statistics (`SHOW STATISTICS USING JSON FOR TABLE messages`,
   with `account_id`'s `null_count` set to 0). Keep them local: the histograms
   contain user ids.
5. Run steps 1–5 and EXPLAIN the queries in §3. The expected plans are the §3
   table.
6. A duplicate insert with `ON CONFLICT (hsh, userid) DO NOTHING` must give
   `INSERT 0 0`.
7. Unscoped reads and the exporter query must return `''` rows in timestamp
   order.

### Staging (`vstag`)

Staging needs 3.1 and 3.2 too. Then run the same files in the same order.
Staging is one node with a 5Gi PVC and 1.4 GiB free, and the rewrite needs
~1.2 GiB there, so wait out its 4h GC TTL after step 3. If that is too tight,
grow the PVC through the values file first. Verify:

- `SHOW CREATE TABLE messages` matches §3, and the zone config is unchanged.
- The scribble-messages sink did not restart. A `42P10` would mean the arbiter
  is gone.
- Replaying a real staging conversation returns the same content list in the
  same order before step 1 and after step 5. Capture it with a one-off
  `Chatbase.get()` or the SQL in §2.
- The exporter returns the same rows for a small survey before and after.
- `EXPLAIN` of the scribble insert shows `messages_hsh_userid_key` as the
  arbiter.

### Production verification after each step

```sql
SHOW CREATE TABLE chatroach.messages;
SELECT job_id, job_type, status, fraction_completed, left(description, 60)
  FROM [SHOW JOBS] WHERE status NOT IN ('succeeded','canceled');
SELECT node_id, round(used/1073741824.0,1) used_gib, round(available/1073741824.0,1) avail_gib
  FROM crdb_internal.kv_store_status ORDER BY 1;
EXPLAIN SELECT m.content FROM messages m
  LEFT JOIN (SELECT userid, message_pointer FROM states WHERE userid = '<id>' AND pageid = '<acct>') s USING (userid)
  WHERE m.userid = '<id>' AND m.account_id = '<acct>'
    AND (s.message_pointer IS NULL OR s.message_pointer <= m.timestamp)
  ORDER BY m.timestamp ASC LIMIT 10001;
EXPLAIN INSERT INTO messages (userid, timestamp, content, account_id, platform)
  VALUES ('x', now(), '{}', 'a', 'whatsapp') ON CONFLICT (hsh, userid) DO NOTHING;
-- after GC: per-index size (slow live per-range scan, not a table scan)
SELECT index_name, round(sum(range_size_mb)/1024.0,1) gib, count(*) ranges
  FROM [SHOW RANGES FROM TABLE messages WITH DETAILS, INDEXES] GROUP BY 1;
```

Also watch scribble sink restarts, replybot replay latency and errors, and the
duration of the next incremental backup.

### Rollback

| After | Rollback | Cost |
|---|---|---|
| step 1 | `ALTER INDEX ...@messages_userid_account_timestamp_idx VISIBLE`; drop the narrow index | instant |
| step 3 | recreate the covering index (migration 26's `CREATE INDEX`, legacy changer, batch 10000) | ~150 min, +40 GiB per store |
| step 4, job running | `CANCEL JOB <id>`, then wait for `canceled`. The old key is untouched; partial new indexes become garbage | up to 25–48h of garbage |
| step 4, job done | `ALTER PRIMARY KEY USING COLUMNS (hsh, userid)`, then drop the extra unique index | another full rewrite. Treat step 4 as one-way |
| step 5 | recreate the narrow index | minutes |

## 9. Decisions and open questions

Decided (2026-12-03, user):

- **Layout.** `PRIMARY KEY (userid, account_id, timestamp, hsh)` +
  `UNIQUE (hsh, userid)`, after Phase 3.1 and 3.2. Account_id stays in keys and
  is NOT NULL everywhere first.
- **Interim window vs one-shot.** Take the recommended interim path (steps 1–3):
  step 2 is a canary with an instant revert. Switch to the fast path only if the
  step-4 disk gate allows it when Phase 3 is done.
- **Before the operator migration.** Yes.

Still open:

1. **Migration 26's guard.** Rewrite it in the 38c PR (recommended), or accept
   that 26 can no longer be re-run on production?
2. **Keep `(hsh, userid)` dedup semantics?** Recommended, so webhook retries with
   new Kafka timestamps stay deduplicated. Dropping it saves ~9 GiB logical and
   changes behaviour.
3. **Staging PVC.** Rehearse on 5Gi with a GC wait, or grow it first?

## 10. Observations outside this plan's scope

- Statistics say `messages.platform` is NULL on ~55M of 117.7M rows. Nothing
  reads it, and `multi-platform-plan.md` drops platform NOT NULL as a goal. The
  size of that number is not recorded anywhere else.
- `messages.id` is NULL on ~110M rows. Nothing reads it except the manual
  debugger's `SELECT *`.
- `planning/conversation-identity.md` §3.5 still says migrations 26–28b are "not
  applied in prod". They are (see `multi-platform-plan.md`).
- The "Current state 2026-10-01" table in
  `documentation/cockroachdb-storage.md` predates migrations 29 and 35. The
  measured section added with this plan supersedes it for `messages`.
