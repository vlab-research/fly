# Faster exports: audit and options

Status: **A, B and C deployed as exporter v0.8.2: staging (helm revision 130)
and production (revision 699) on 2026-12-03. D waits until a large production
export has been measured on v0.8.2.** See sections 8 and 9. Sources: production
`export_status` (vprod), exporter logs in Loki, kube-state-metrics in
Prometheus, `EXPLAIN` on `messages`. Window: 2026-10-21 → 2026-12-02 (6 weeks).
Production exporter is v0.8.1 (gzip exports): 2 replicas × `WORKER_THREADS=2`, 2 Gi limit.

## 1. What was exported

86 exports. `export_status` has no creation time, so a duration runs from the
first "processing" log line to the row's final `updated`.

| source | survey | n | median | max | total time |
|---|---|---|---|---|---|
| full_messages | Kenya Girl Effect | 14 | 19.6 min | 137 min | **654 min** |
| responses | Kenya Girl Effect | 32 | 7.2 min | 127 min | 350 min |
| responses | MENtality | 30 | 0.5 min | 2.5 min | 28 min |
| full_messages | MENtality | 4 | 0.5 min | 0.5 min | 2 min |
| responses | 3 other surveys | 6 | <0.3 min | | ~0 |

**One study accounts for 97% of export time.** Each survey's exports come from one
account.

Failures: 4 responses exports, all bad options (`Could not pivot` ×2, pivot
without `response_value`, `drop_users_without` a missing column). None of them
was slow. They fail fast as designed.

## 2. Kenya Girl Effect re-exports the same history every few days

Every Kenya full-messages export has a fixed start (`2026-05-01`, from 11-28
`2026-05-15`), no end, raw JSON on:

| date | users | rows read | rows written | time |
|---|---|---|---|---|
| 11-06 | 28,362 | 6.40M | 3.03M | 16 min |
| 11-18 (×3 that day) | 37k | 7.5M | 3.5M | 16–20 min each |
| 11-24 (×2) | 49k | 8.6M | 4.0M | 18–20 min |
| 11-28 (×2, 6 event groups instead of 2) | 58k | 9.5M | 9.0M | 68 / 87 min |
| 12-01 | 63,847 | 10.04M | 9.58M | 70 min |

Between 11-28 16:04 and 12-01 21:47 the rows read went from 9.53M to 10.04M, so
**about 95% of each re-export is rows the previous export already wrote.** The
same pattern shows in responses: 32 Kenya responses exports, several a day.

Throughput is about 2,400 rows/s for raw-JSON, 6-group exports and 6,600 rows/s
for 2-group ones. More rows get through the classifier when more groups are
selected, so the cost is per row written (JSON parse, CSV write, gzip), not
only per row read. Upload takes under 1 min, with one 24-min outlier on 11-28.

## 3. The "hours" were OOM kills plus a 2-hour stuck timeout

The two longest full-messages exports (137 min, 11-11 and 11-19) and the
longest responses export (127 min, 11-11) happened like this:

1. Pod `gbv-exporter-6cfd5bd69c-7pfm2` ran a Kenya responses export and a Kenya
   full-messages export at the same time.
2. Its container was **OOMKilled** (kube-state-metrics
   `last_terminated_reason="OOMKilled"`, restarts=2; Loki log file goes
   `0.log` → `1.log` → `2.log`) 5–7 min into the full-messages run.
3. The job stayed `Processing` with a dead `locked_at`. Nothing touched it until
   `STUCK_TIMEOUT_MINUTES=120` passed, then the other pod re-ran it from scratch.

The other pod (`khn9r`) peaked at **2,024 MB of its 2,048 MiB limit** during the
same period, so it came close to the same failure.

Why full-messages uses so much memory: `export_full_messages` reads each
500-user batch with `db.query()`. That executes a client-side cursor, so
psycopg holds the whole batch result, raw JSON included, before the first row
is yielded. Responses and chat_log already chunk or stream. The README's line
"memory depends on the batch size, not the survey" is only true for those two.
For full_messages, memory depends on messages per user times payload size.

## 4. The time window does not reduce database work

`messages` has PK `(hsh, userid)` and one secondary index
`messages_userid_account_timestamp_idx (userid, account_id, timestamp) STORING (content, platform)`.
`EXPLAIN` of the batch query:

```
scan messages@messages_userid_account_timestamp_idx  spans: [/'a' - /'a'] ...
filter: "timestamp" >= '2026-11-28'
sort: +userid,+timestamp
```

`account_id` sits between `userid` and `timestamp`, so `start_time`/`end_time`
cannot become an index span. Every export reads **every message each user ever
had**, filters by time afterwards, and sorts. A one-day window on Kenya costs
nearly as much database work as the full history.

## 5. Is `messages` append-only?

For incremental exports, yes, with one caveat:

- The only writer is scribble: `INSERT … ON CONFLICT (hsh, userid) DO NOTHING`.
  replybot's `chatbase.put` is a plain INSERT. No app code updates or deletes rows.
- `timestamp` is the **event's** time, not when the row was written. Kafka lag,
  consumer replays, or a scribble outage can insert a row whose `timestamp` is
  earlier than the previous export's snapshot. A cursor on `timestamp` would
  miss those rows silently.
- `crdb_internal_mvcc_timestamp` (commit time) is the correct cursor. The
  account_id backfill (finished 2026-08-29) rewrote every row, so every commit
  time is at least that date. Any future backfill that touches every row would
  push all commit times forward again, and the cache would have to be rebuilt
  from scratch.
- The set of users changes too: new users join (28k → 64k in 4 weeks), and
  their whole history is new to the cache.

## 6. Options

Ordered by effort. A, B and C help every export. D is the append idea.

**A. Stop the OOM-plus-2-hour stall** (small, highest value per hour of work)
- Read full-messages batches with `db.stream()` (server-side), or in fixed row
  chunks like responses' `RESPONSE_CHUNK_ROWS`.
- Heartbeat: refresh `locked_at` after every batch and cut the stuck timeout to
  about 10 min without a heartbeat. A killed pod then costs minutes, not 2 h.
- Write `batches`/`batches_done` progress for full_messages, as responses
  already does. Right now the UI shows nothing for 70 minutes.

**B. Make the time window a real index span** (small, no new index)
- Add `account_id IN (<the survey's accounts>)` to the batch query. The scan
  then becomes `(userid, account_id, timestamp >= start)`. This depends on
  `account_id` being populated. That is true for the backfilled history, but
  NULL is still allowed until Phase 3.2 (`planning/messages-account-not-null-todo.md`).
- The alternative, a new `(userid, timestamp)` index, means building one on a
  384 GiB table. Not worth it while B is possible.

**C. Cheaper per-row work**
- `orjson` instead of `json`, and gzip level 1–3 instead of 6. This needs a
  measurement first (section 7).

**D. Incremental full-messages export: cache plus delta**
- Keep a per-`(survey, options)` cache object in MinIO under a prefix outside
  the 2-day lifecycle, plus a manifest: snapshot `as_of`, user set, row count,
  options hash.
- Next export: (a) for users already in the manifest, read only rows with
  `crdb_internal_mvcc_timestamp > manifest.as_of`; (b) for new users, read
  their full history.
- Exports are gzip, and **concatenated gzip members are one valid gzip
  stream**, so the new file is `cache.csv.gz || delta.csv.gz` with no
  recompression. MinIO's ComposeObject can do this on the server side.
- Trade-offs:
  - Rows are no longer globally sorted by `(userid, timestamp)`. Delta rows
    come after the base.
  - The mvcc filter is not indexed either, so the database still scans each
    user's history. What it saves is everything after the scan (transfer,
    JSON parse, classify, CSV, gzip), and section 2 suggests that is where the
    time goes. Section 7 has to confirm that before D is worth building.
- Simpler variant: offer **"messages since my last export"** as a delta-only
  file and let the researcher append it. No cache to maintain, and it fits the
  Kenya pattern exactly.

Responses exports could use the same approach, but pivot/`keep_final_answer`
output changes as a user's later answers arrive, so append only works for the
long format. Not worth doing until full_messages is fixed.

## 7. Open questions before choosing

1. **DB scan or Python?** Run `EXPLAIN ANALYZE` on one 500-user Kenya batch
   off-peak, and time the same rows through `_iter_messages` + gzip locally.
   This decides whether B/D save time or only C does.
2. What does the Kenya team do with each export: replace their copy, or diff
   against it? If they diff, the delta-only variant of D is enough.
3. Is sorting by `(userid, timestamp)` part of the export contract?

## 8. Measurements and what was built (2026-12-03)

**Where the time goes.** Section 7's first question is answered: the time is
spent in Python, not in the database.

- Database: one 100-user Kenya batch took 0.58 s for 16,139 rows (28 MiB, about
  28k rows/s). Average payload 1,741 bytes.
- Production, 12-01 run: 0.8-0.9 of a core for 70 min, about 2,400 rows/s. It is
  CPU-bound on the one core the GIL allows.
- Production vCPUs are 4-5× slower per row than a developer machine on the
  same code (wall time = CPU time in the pod, so this is not contention).
- Local profile of the real export (160k rows): zlib level 6 53%, `csv`
  module about 20%, JSON parse + classify about 20%, psycopg 7%.

| writer + compression (80k rows, local) | rows/s |
|---|---|
| `csv.DictWriter` + zlib 6 (before) | 24,700 |
| Polars `write_csv` + zlib 1 | 62,500 |
| Polars `write_csv` + ISA-L 2 (after) | 130,000, and smaller files |

`orjson` is only 1.3× faster than `json` here, and parsing is under a tenth of
the time, so it was not adopted. Pandas plays no part in full_messages;
responses already runs on Polars.

**Account spans (B).** `responses.pageid` is NOT NULL and matched
`messages.account_id` on every sampled message of Kenya (1 account), MENtality
(4 accounts, Messenger + WhatsApp) and SSO Morocco (WhatsApp). No message
belonged to another account. 2 Kenya rows had a NULL account, and the query
includes NULL as a value. `EXPLAIN` shows spans
`/user/account/start - /user/account`. Kenya users first sorted by id have
history from 2024-09, which a May 2026 window now skips.

**Built:**
- A: full-messages batches stream from the server and are written in chunks
  of 5,000 rows. Progress (`batches`, `batches_done`, `rows`) is recorded per
  batch. A heartbeat thread refreshes `locked_at` every 60 s.
  `STUCK_TIMEOUT_MINUTES` is 10 (was 120).
- B: account-scoped query, `messages_query()`. An integration test checks
  the plan.
- C: Polars writer for full_messages, ISA-L gzip for every export type.

Result on the local 160k-row survey: 18,700 → 62,100 rows/s (3.3×). Peak RSS
233 → 193 MB (about 180 MB of that is imports), and memory no longer grows
with messages per user.

**Behaviour changes researchers could notice:**
- full_messages line ends are `\n` (were `\r\n`), as the other exports'
  already are.
- A user's messages on accounts the survey never used are left out.

**Next:** deploy, re-run a Kenya export, and compare with the 12-01 run
(70 min, 9.58M rows). Then decide on D.

## 9. Deploy, 2026-12-03

- Staging smoke test, full messages with raw JSON and a start bound: 2,073
  rows. The file is valid gzip, `\n` line ends, raw JSON intact, rows ordered,
  bot and user sides both present.
- The test also exercised recovery for real. The outgoing v0.8.1 pod claimed
  the request moments before Kubernetes stopped it, leaving the job in
  `Writing`. The new pod reset it once the lock was 10 minutes old and finished
  it (`retry_count` 2). Under the old 120-minute timeout it would have waited
  two hours.
- Production: no export was in flight at deploy time. The old pod exited
  without claiming a job.

**A pod that is shutting down still claims jobs.** The exporter does not handle
SIGTERM, so for the 30 s grace period it keeps polling, then dies mid-export.
The heartbeat bounds the cost at about 10 minutes. Stopping claims on SIGTERM
would remove it.

**To verify on the next large export** (Kenya's run every few days):
- run time against 12-01 (70 min, 9.58M rows): about 3× faster expected
- peak memory well under 2 Gi (it was 994-2,024 MB)
- no OOMKilled restarts
- the `batches_done` progress moves steadily
