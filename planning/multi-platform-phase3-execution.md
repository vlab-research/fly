# Phase 3 execution plan: `messages.account_id` NOT NULL, then drop `OR account_id IS NULL`

<!-- Search aliases: phase 3, phase3, 3.1, 3.2, 3.4, sentinel pass, removal gate,
     account_id NOT NULL, drop OR account_id IS NULL, remove the scaffolding. -->

**Status 2026-12-03: plan only. Nothing here has been applied anywhere.**
Every number below was measured read-only on `vprod` / `vstag` on 2026-12-03
unless it carries another date. `planning/multi-platform-plan.md` stays
authoritative for phase order. This file is the readiness check and runbook for
its Phase 3. The 3.2 spec it builds on is `planning/messages-account-not-null-todo.md`.

---

## 1. Verdict

**Phase 3 can start now, but not by flipping anything.** The data condition
Phase 3 needs already holds in production. Three things do not exist yet, and
they are the real prerequisites:

1. **scribble must stop writing NULL** (§4.1). Today it writes NULL on purpose
   when an event has no `account_id` (`scribble/message.go:17-30`, `scribble/account.go:31-42`,
   pinned by `scribble/message_test.go:116-131`). Under NOT NULL, one such
   event fails its whole batch. `scribble.go:33,38` then exits with
   `log.Fatalf`, so `scribble-messages` crash-loops and archives nothing. This
   code change has to ship **before** the NOT NULL migration.
2. **A sentinel and gate tool.** It does not exist. §4.2 proposes it as a mode
   of `devops/backfill`.
3. **Four human decisions** (§3).

**Phase 3 does not have to wait for Phase 2 to be flipped** (§2.1). Phase 2
enforces a condition. That condition has measured true for at least two months.

---

## 2. Current state, measured

### 2.1 Is Phase 3 gated on Phase 2?

**Per the documents: only implicitly.** The phases are numbered in order, but
`multi-platform-plan.md` § "Non-negotiable sequencing" lists no 2.x → 3.x
edge. The only Phase 2 edge it names is 1.3 → 2.2.

**Per the mechanism: Phase 3 needs "no producer emits an event without
`account_id`". Phase 2 enforces that at the source.** The condition holds now:

| signal | window | reading |
|---|---|---|
| `CHAT_EVENTS_ENVELOPE_MISSING` (message-worker, Loki) | weekly buckets, 2026-10-01 (Loki's floor) → 2026-12-03 | **0 in every week.** Sanity check: the same container logged 91,166 `error` lines in one day, so the filter itself works |
| `CHAT_EVENTS_ENVELOPE_MISSING` (`kubectl logs`, current pods) | 24 h | 0 |
| `CONVERSATION_TUPLE_MISSING` / `EVENT_PLATFORM_GUESSED` / `EVENT_ACCOUNT_MISSING` (replybot, Loki) | daily, 2026-11-27 → 12-03 | 0 on 6 of 7 days; the 12-01 query timed out (replybot logs ~33.7M lines/day) |
| hermes `[INCOMPLETE_CONVERSATION]` (the 2.2 signal) | all logs of the 3 current pods, up since 2026-10-26 | **0.** hermes logs at `hermes=info` and wrote only 34–51 lines per pod in 38 days, so this history is complete |
| new `messages` rows with NULL `account_id` | last 2 days, all 9,402 users whose `states.updated` is in that window | **0** (§2.2) |
| `SHOW STATISTICS` `null_count` on `messages.account_id` | 2026-08-31 → 2026-11-21, while `row_count` grew 108.07M → 117.66M | **54,960, flat** |

Live gate values: vprod `STRICT_EVENT_ENVELOPE=false` and
`SYNTHETIC_REQUIRE_CONVERSATION=false`. vstag `STRICT_EVENT_ENVELOPE=true` and
`SYNTHETIC_REQUIRE_CONVERSATION=false`. Read from the Deployments' env.

⚠️ **hermes is not in Loki.** No `container="hermes"` label exists, so the
2.2 signal survives only as long as the hermes pods live. That is a gap in
`devops/LOGGING.md`'s coverage.

### 2.2 NULL producers: none

The NULL-writer check was a read-only, indexed, bounded query. It took the 9,402
distinct `userid`s from `states` with `updated > now() - 2 days`. It then ran
10 batched `SELECT count(*)` with `AS OF SYSTEM TIME '-10s'` on
`messages@messages_userid_account_timestamp_idx` with
`userid IN (...) AND account_id IS NULL AND timestamp > now() - 2 days`.
EXPLAIN shows tight spans `/userid/NULL/<ts> - /userid/NULL`. No full scan, no
writes. **Result: 0 rows.** For the first 1,000 users: 12,614 rows in the window,
0 with `account_id = ''`, and 0 with NULL `platform`.

**Is `null_count` exact?** CockroachDB's sampler counts NULLs over every row
it scans, not only over the histogram sample. These are full collections:
`partial_predicate` is NULL and `row_count` equals the table size. So 54,960
is very likely exact as of 2026-11-21 07:22 UTC, though this is not proven. Flat
across 9.6M new rows means no producer has written a NULL since the backfill.
`platform` `null_count` is also flat, at 55,188,638.

### 2.3 What the ~55k NULL rows are (sample, 1/64 of the keyspace)

The sample was 16 read-only `AS OF SYSTEM TIME` primary-key range scans,
`hsh ∈ [0, 2^58)` in slices of 2^54. It ran 2026-12-03 ~13:05 UTC, at peak, and
took **3.24 s per slice**.

| | |
|---|---|
| NULL rows found | 841 → ×64 ≈ **53,800** (agrees with 54,960) |
| **derivable by the backfill rule (the REMOVAL GATE)** | **0 of 841** |
| invalid JSON | 0 |
| `synthetic` / `external` / `linksniffer:click` with `page: ""` | 839 |
| `message_worker` `message_sent`, no page (2026-06-28, before the 2026-08-17 envelope fix) | 1 |
| `synthetic` `moviehouse:play`, no page | 1 |
| by year | 2021: 410, 2022: 430, 2026: 1 |
| distinct users | 831 |
| those users' `states` | END 539, BLOCKED 169, QOUT 94, WAIT_EXTERNAL_EVENT 23, ERROR 9, START 1. **None updated in the last 90 days**; newest 2026-07-06 |

What this means for 3.1: `''` rows stop replaying under a strict
`account_id = $2`. In the sample, every affected conversation is dormant. The 23
`WAIT_EXTERNAL_EVENT` conversations from 2023 would lose a linksniffer click from
their fold if they were ever refolded.

### 2.4 Table and cost facts that replace stale numbers

| fact | value | note |
|---|---|---|
| `messages` row count | 117,656,347 (stats 2026-11-21) | |
| `primary` | 167,510 MB / 1,542 ranges | `SHOW RANGES ... WITH DETAILS` |
| `messages_userid_account_timestamp_idx` (covering, stores `content`) | 167,676 MB / 1,418 ranges | |
| REMOVAL GATE plan | `FULL SCAN` of the covering index (~164 GiB) | **not "399 GiB / 16,532 ranges".** That figure predates the range-size change and is stale |
| full primary scan, observed | the `AUTO CREATE STATS` job on `messages`, 2026-11-21 06:57:37 → 07:22:05 = **24 min 28 s** | the cluster already absorbs a full scan of this table every 2–3 weeks |
| sliced AOST read, observed | 3.24 s per 1/1024 of `hsh`, at peak | ≈ **55 min** for the whole keyspace, serial |
| CRDB version | v24.1.28; `sql.defaults.statement_timeout` = 0 | |
| CRDB pods | all 4 restarted 2026-11-29, 0 restarts since | |
| vstag `messages` | 162,884 rows, **8,791 NULL `account_id` (5.4%)**, 5.8 GB per copy | a real rehearsal population |

### 2.5 `SET NOT NULL` on v24.1.28 (local probe)

This was probed on a throwaway local single node, v24.1.28. Nothing was run
against a cluster.

- It runs as a schema-change job. On failure it rolls back cleanly with
  `23502 validation of column "account_id" NOT NULL failed on row: ...`, and the
  column stays nullable.
- **The validation query is
  `SELECT <all cols> FROM [<table id> AS t] WHERE NOT (account_id IS NOT NULL) LIMIT _`**
  (app `$ internal-validate check constraint`). It has no forced index. With
  only today's indexes it plans as `messages@primary FULL SCAN (SOFT LIMIT)`. On
  vprod that is ~164 GiB, comparable to the 24-minute stats scan.
- While the job runs, writes are checked against a transient
  `account_id_auto_not_null CHECK (account_id IS NOT NULL) NOT VALID`. A NULL
  insert is rejected **during** validation, not only after it.
- An insert that omits the column is also rejected (`23502`). There is no
  default.
- `DROP NOT NULL` is a fast job. It leaves no residue once it finishes.
- **UNVERIFIED:** whether a partial index `... WHERE account_id IS NULL` would
  make the planner serve the validation from an empty index instead of a full
  scan. The probe ran out of local disk before it answered. Worth one test, but
  a ~25–60 min off-peak scan is affordable anyway (§2.4).

### 2.6 Every consumer of `messages.account_id`

The whole repo was grepped for SQL touching `messages`.

| consumer | reads `account_id`? | effect of `''` / NOT NULL |
|---|---|---|
| replybot `Chatbase.get()` `replybot/lib/chatbase/chatbase.js:82-86` | scoped: `account_id = $2 OR account_id IS NULL`; unscoped: no filter | `''` rows match neither branch of a scoped read, so they stop replaying (§2.3). Unscoped reads still see them |
| replybot `Chatbase.put()` `chatbase.js:102` | inserts **without** `account_id` | only tests call it (`chatbase.test.js`). It fails under NOT NULL, so delete it or make it take an account |
| replybot `lib/responses/debugger.js:29,37` (`SELECT *`), `pgstream.js:73` | no | none |
| scribble `scribble/message.go` | **writes NULL when absent** | **the blocker, §4.1** |
| `devops/backfill` | `WHERE account_id IS NULL` | becomes a no-op. Reused in §4.2 |
| exporter full-messages export `exporter/exporter/exporter.py:733` | no (`userid, timestamp, content`) | none |
| `event-exporter/export_synthetic_events.py:51` (offline script) | no | none |
| dashboard-server, dean, exodus, dinersclub, linksniffer, formcentral, sql-exporter, grafana, alerts | **no reads of `messages` at all** | none |
| message-worker `worker.go:275` | comment only | none |

**Tests that insert NULL or omit `account_id`**, and break under the NOT NULL
migration in the test DB:

- `scribble/message_test.go:116-131`: asserts NULL. Rewrite it to assert `''`.
- `devops/backfill/integration_test.go:123,530,561`: these tests are the
  backfill's own contract. Either seed them before the migration, or apply
  migrations up to 37 only in that suite.
- `replybot/lib/chatbase/chatbase.test.js`: through `put()`.
- `exporter/exporter/tests/test_export_snapshot_integration.py:67`.
- `facebot/testrunner/test.tc.ts:1835` (`seedHistoricalArchivedEvent`, B8-5a
  and B8-5b's first row) and B8-6 (`:2227-2264`). That test greps
  `planning/conversation-identity-test-plan.md` for its marker and for the
  literal `account_id IS NULL`.

### 2.7 Other blockers and in-flight work

- **Open incident (`planning/platform-guess-expiry.md`).** It is about
  `states.platform` and Dean, not `messages.account_id`, so it does not block
  Phase 3. Current readings: Dean Task B is **not merged**.
  `dean/queries.go:107,121,136,151` still has 4 `COALESCE(platform, 'messenger')`
  sites (Respondings, Errored, Blocked, Payments). v0.0.48/49 fixed follow-ups
  only. Task E (block without pointer, #168) is merged. G3 "FIRED" husks:
  whatsapp_business **198, newest 2026-11-04** (baseline 75 on 09-05), and none
  in the 29 days since. 2,188 `INTERNAL getForm` ERROR rows: 1,949 are
  NULL-platform `facebook_page` conversations with `md` intact, updated today.
  That is a different population and is not investigated here. **Do not
  schedule 3.1's replybot deploy on top of an incident deploy.** Both change how
  conversations refold.
- **WhatsApp launch checklist W1–W3.** Untouched by this plan. W3 is folded into
  decision D1.
- **The WhatsApp share has collapsed since the "90%" reading.** Measured with
  `states.platform`, `updated` in the last 7 days: **messenger 32,096 /
  whatsapp 184 / NULL 9.** The weekly series is bursty and campaign-driven. Week
  of 08-31: WA 13,386. 11-09: WA 2,066. 11-16: 3. 11-23: 21. 11-30: 182.
  Each row is bucketed by its *last* update, so earlier weeks undercount. **Both
  "90%" and "0.6%" are snapshots.** WhatsApp is now an intermittent,
  campaign-sized transport.
- **PR #237 (`feature/messages-single-copy`)** rebuilds `messages`' storage.
  Its published version keeps `account_id` out of the key and says it is
  independent of 3.2. If the user picks its layout A (`account_id` in the PK),
  3.2 is a hard prerequisite: `42P15`, a nullable column cannot enter a key.
  Either way, #237 §"Do not run at the same time" forbids running its migrations
  alongside the sentinel pass. If #237 lands first, the sentinel tool's walk
  re-points from `hsh` slices to `userid` slices (#237 §6).
- **Migration numbers.** 34 is taken by PR #202 and 38a–d by PR #237. Use the
  next free number at merge time, suggested **39**.
- **Other open PRs touching this area:** #191 (run migrations as an in-cluster
  Job) would be the natural runner for the 3.2 migration if it merges first.
  Nothing else open touches `messages`, `chatbase`, scribble or the envelope.

---

## 3. Decisions the human must make

**All six decided by the user on 2026-12-03:**

| # | decision |
|---|---|
| D1 | **Flip production `STRICT_EVENT_ENVELOPE` now** (option a), while WhatsApp traffic is low. Done as a Phase 2.1 change, separate from Phase 3. |
| D2 | **Flip 2.2 `SYNTHETIC_REQUIRE_CONVERSATION` once moviehouse et al. are verified** to send the triple at their current deploys. Separate from Phase 3. |
| D3 | **3.2 before 3.1.** A successful `SET NOT NULL` is 3.1's gate. |
| D4 | **A NULL row the backfill rule can attribute gets the derived account**, counted and reported; the sentinel pass does not abort on it. |
| D5 | **Revised 2026-12-03 to (b):** a NULL row the rule cannot attribute gets its user's only account when the user has exactly one; otherwise `''`. See D5 below. (Originally (a): accept that ~54k `''` rows stop replaying.) |
| D6 | **scribble writes `''` plus a log tag** (`MESSAGES_ACCOUNT_MISSING`). |

The analysis that led to each decision follows, unchanged.


**D1 — 2.1 / W3: flip production `STRICT_EVENT_ENVELOPE`? Not required for
Phase 3. Your call.**

- The recorded "low risk because WhatsApp is test-only" premise died at 90%
  (2026-09-03). The 90% has since also gone: WhatsApp is 184 of ~32,300
  conversations in the last 7 days, but it bursts to thousands in a campaign
  week.
- The gate has never fired. `CHAT_EVENTS_ENVELOPE_MISSING` is 0 in every week
  since 2026-10-01 (prod), and staging has run strict since 2026-08-22.
- So flipping today changes nothing observable. The risk is a *future*
  message-worker regression. With strict on, it stalls every WhatsApp survey
  (echo dropped). With strict off, it archives an unattributed row and replays
  from the wrong account set.
- Options:
  - **(a)** Flip now, while WhatsApp traffic is low. The blast radius is
    smallest at the moment of flip.
  - **(b)** Flip before the next WhatsApp campaign.
  - **(c)** Leave it off, and rely on §4.1's archive-side fallback plus an alert
    on the log tag.

**D2 — 2.2 `SYNTHETIC_REQUIRE_CONVERSATION`. Also not required for Phase 3.**
hermes logged 0 `[INCOMPLETE_CONVERSATION]` in 38 days. The precondition in
`conversation-identity.md` §5.4 (moviehouse sends the triple) needs
re-verifying at moviehouse's current deploy before a flip. It remains a presence
gate, not a correctness gate (2.2's own warning).

**D3 — The Phase 3 order: 3.2 before 3.1 (recommended).**

- `multi-platform-plan.md` lists 3.1 first. `messages-account-not-null-todo.md`
  step 5 says to remove the clause "only then", that is, after NOT NULL.
- The test-plan's removal condition
  (`conversation-identity-test-plan.md:75-81`) requires "zero NULL rows in every
  environment". That is reachable only after 3.2's sentinel pass.
- Done 3.2-first, `SET NOT NULL` succeeding **is** 3.1's gate. It is exact, and
  it is enforced by the database.

**D4 — What the sentinel pass does with a row the rule *can* derive.** The sample
found 0 such rows. Recommended: write the derived value (exactly what the
backfill would), count it and report it, rather than abort.

**D5 — Should the `''` rows keep replaying?** After 3.1, the ~55k `''` rows drop
out of scoped replay. The sample says every affected conversation is dormant.

- Options:
  - **(a)** Accept. Recommended: the docs' principle is "NULL/'' is the honest
    answer".
  - **(b)** Attribute a row to the account when its user has exactly one other
    account. This is an inference, not a derivation, and the docs have argued
    against it.
  - **(c)** Keep `OR account_id = ''` in `get()`. This is not recommended: it
    reintroduces exactly the cross-account leak 3.1 removes.

**D5 revised (2026-12-03, user-approved): (b), as an ordered rule.** The P1 dry
run (§5.3) and a manual sample of 4 slices changed the picture: every one of the
214 sampled users with NULL rows has exactly one other distinct non-NULL,
non-`''` `account_id` in `messages`. Today `get()` matches
`account_id = $x OR account_id IS NULL`, so those rows already replay into each
of that user's conversations, which is to say into that one account's. Writing
that account is the true value, and it keeps replay exactly as it is after 3.1,
where `''` would silently drop the rows. The rule, in order:

1. the account the backfill rule derives from the event, if any (D4);
2. else the user's only account in `messages`, if exactly one distinct
   non-NULL, non-`''` value exists (`inferred_single_account`);
3. else `''`, reported as `no_other_account` (0 accounts) or
   `ambiguous (N accounts)` (2 or more).

`bad_json` is counted across the outcomes, since unparseable content still has a
`userid` and is inferred like any other row. Built in `devops/backfill`
(`ResolveAccount` in `sentinel.go`); `devops/backfill/README.md` describes the
lookup.

**D6 — The scribble fallback shape (§4.1).** Write `''` plus a log tag
(recommended). The alternatives are `''` with no tag, or a column `DEFAULT ''`.
A default does not help scribble, which passes an explicit NULL, and it would
mask any future writer that omits the column.

---

## 4. Work to build before anything is applied

### 4.1 scribble: never write NULL `account_id`

- `Message.AccountID` becomes a `string`. Absent is `''`. Log one greppable tag
  per event, suggested `MESSAGES_ACCOUNT_MISSING`. Keep the invariant "a missing
  identity must not fail the batch". The test changes from NULL to `''`.
- `platform` stays nullable. Its NOT NULL is out of scope
  (`multi-platform-plan.md` § Out of scope).
- Ship it to vstag, then vprod (scribble v0.0.35), **before** step 6. Under
  today's nullable schema it is harmless. NULL producers measure zero, so it
  should write no `''` rows at all.

### 4.2 `devops/backfill --mode=sentinel`: gate and sentinel in one resumable job

**Yes, reuse `devops/backfill`**, but not its read-write batch loop. That loop
cost 32.8 s per 20k-row batch because it rewrote every row. Here almost nothing
is written. Per slice:

1. **Read, without locks:** `AS OF SYSTEM TIME '-30s'`
   `SELECT hsh, userid, (<account expr>), (<platform expr>) FROM chatroach.messages WHERE hsh >= $lo AND hsh < $hi AND account_id IS NULL`.
   This is the measured 3.24 s query. It is a primary-key range scan, it holds
   no locks, and it does not conflict with scribble.
2. **Write, small:** `UPDATE chatroach.messages SET account_id = COALESCE(<derived>, ''), platform = COALESCE(platform, <derived platform>) WHERE (hsh, userid) IN (<≤ ~100 keys>) AND account_id IS NULL`.
   These are point writes by primary key. The `IS NULL` re-check makes them
   idempotent.
3. **Advance** `chatroach.backfill_cursor` under a new key such as
   `sentinel-3.2` (migration 31, already applied). This is the slice's `hi`, so a
   `57P01` restart resumes there.
4. **Report** per slice: `null_found`, `derived` (the REMOVAL GATE's numerator),
   and `sentinel` (rows set to `''`).

`--dry-run` does steps 1 and 4 only. **That dry run IS migration 26's REMOVAL
GATE, sliced, exact and resumable.** It also gives the exact unattributable
count.

Defaults: 1024 slices of 2^54 over the signed int64 range, so ~160 MB per slice.
`--parallel` defaults to 1.

The same image and Job template as Phase 1.5 (`devops/vlab/templates/messages-backfill-job.yaml`)
can run it. Add a `messagesSentinel` values block that is off by default. It
must connect as `root`: the `chatroach` service user has only `INSERT`/`SELECT`
on `messages` (`backfill-in-cluster-job.md`, "Three things this runbook did not
anticipate").

Estimate: about 1.5 days to build, with tests in the existing style
(`backfill_test.go`, `integration_test.go`). The integration suite runs against
the pre-NOT NULL schema (§2.6).

**As built (PR #243, image `backfill-v0.2.0`).** The design above, with these
differences. The full description is in `devops/backfill/README.md`, "`--mode=sentinel`".

- **No `--parallel`.** Serial is ~55 min on production, inside one off-peak
  window, and a single contiguous position keeps the cursor trivially correct.
- **Counts persist with the position**, as extra rows `<key>#<name>` in
  `backfill_cursor`, written in one UPSERT. No schema change. A dry run records
  progress too, which is what makes the gate resumable. A live run refuses a dry
  run's key and the reverse.
- **The Job is named after its key** (`gbv-messages-sentinel-<cursorKey>`), so
  each run is its own Job and a key change replaces the previous Job instead of
  failing on an immutable spec. Both Jobs render from `templates/_backfill-job.tpl`.
- **Migration 39 is `devops/migrations/gated/39-messages-account-not-null.sql`**,
  not top-level. Every test database is built from the top-level glob, and the
  five suites in §2.6 would break. It moves up with 3.1; applying it to a
  cluster does not wait for the move.
- **`''` rows are not free to write.** `messages` has no column families, so
  setting `account_id` rewrites the whole row, `content` included, into both
  indexes, and the old version is kept for `gc.ttlseconds`. On vstag the 8,791
  NULL rows held 1.39 GB of `content` (avg ~158 KB). Size production's before
  the live run (runbook step P2).
- **D5 revised: a per-slice account lookup** (after `backfill-v0.2.0`; not yet
  tagged). For the slice's rows the rule cannot attribute, the runner finds each
  user's distinct real accounts in `messages_userid_account_timestamp_idx`, as
  rounds of `UNION ALL`-ed, uncorrelated `ORDER BY account_id LIMIT 1` seeks:
  one index entry per user per round, however many messages the user has. A
  correlated, `LATERAL` or recursive form was tried first and is decorrelated
  into a lookup join that reads every one of the user's entries (with `content`,
  which the index stores). Same `AS OF SYSTEM TIME` as the slice read.

### 4.3 3.1 code (prepared now, deployed at step 8)

- Remove `OR m.account_id IS NULL` from `chatbase.js:85` and its TEMPORARY
  comment.
- Delete `put()`, or require an account in it.
- Delete B8-5a and B8-6. Tighten B8-5b. Retire `seedHistoricalArchivedEvent`.
- Edit the `NULL-ACCOUNT-ID TOLERANCE REMOVAL CONDITION` block in
  `planning/conversation-identity-test-plan.md` in the same change, because B8-6
  greps it.
- Rewrite the comments that describe the clause as present:
  `devops/migrations/26` §4, `29` header, and `message-worker/worker.go:275`.

---

## 5. Execution steps

Times are UTC. "Off-peak" means 00:00–03:00. Every apply goes through a repo
file. Use `kubectl exec -i ... cockroach sql < file` rather than
`run-migration.sh`, which can report a committed migration as failed
(`conversation-identity.md` §5.2 traps). Always verify against the schema, not
the exit code.

| # | what | how (IaC) | gate to proceed | verify | rollback | window / est. |
|---|---|---|---|---|---|---|
| 0 | Human decisions D1–D6 | **decided 2026-12-03** (§3) | — | — | — | — |
| 1 | scribble `''` fallback (§4.1) | PR; bump scribble tag in `values/staging.yaml`, then `values/production.yaml`; `helm upgrade`; rollout | vstag: 24 h, no scribble restarts, `MESSAGES_ACCOUNT_MISSING` = 0 | `kubectl get pods` (restarts flat); recent-NULL probe §2.2 still 0 | previous image tag | any time; ~1 day incl. review |
| 2 | Build `--mode=sentinel` (§4.2) | PR; CI publishes image | tests green | — | — | ~1.5 days |
| 3 | **Rehearse on vstag** (8,791 NULLs) — **DONE 2026-12-03, passed (§5.2)**: dry run → real run → NOT NULL migration → 3.1 replybot build | values `messagesSentinel` on vstag; migration `39-messages-account-not-null.sql` via `kubectl exec` | — | dry-run counts reconcile with stats; post-run `SHOW CREATE TABLE` shows `NOT NULL`; facebot suite green on the 3.1 build | `ALTER ... DROP NOT NULL`; replybot previous tag | ~0.5 day |
| 4 | **vprod dry run = REMOVAL GATE**, exact — **DONE 2026-12-03: 54,960 NULL, derived 0 (§5.3)** | `messagesSentinel.enabled: true, dryRun: true` in `values/production.yaml`; `helm upgrade` | step 3 clean; no #237 migration running; no CRDB node event in the last 24 h | the Job's summary line: `null_found` (expect ≈ 54,960), `derived` (expect 0); capture logs to `devops/backfill-logs/` | delete the Job (read-only) | off-peak; **~55 min** serial |
| 5 | **vprod sentinel run** — **DONE 2026-12-04: 54,960 written, then 0 NULL (§5.5)** | same block, `dryRun: false` | the human reviews step 4's numbers (D4 if `derived` > 0; D5's `inferred_single_account` / `no_other_account` / `ambiguous` split, which needs a dry run on the image that has it) | cursor `done=t`; re-run step 4 dry: `null_found` must be **0** | none needed: it only fills NULLs. Every row it fills is one the rule derives no account for, so it can be found again and reverted to NULL if ever required (see §5.1 Rollback) | off-peak; **~1 h** (read-dominated) + 2nd dry run ~55 min |
| 6 | **3.2 migration** `ALTER TABLE chatroach.messages ALTER COLUMN account_id SET NOT NULL` | new `devops/migrations/39-*.sql`, applied by `kubectl exec` | step 5 verified; step 1 live in vprod ≥ 24 h; no other schema job on `messages` | `SHOW JOBS` (match a short prefix; descriptions truncate at 69 chars); `SHOW CREATE TABLE` shows `account_id VARCHAR NOT NULL`; scribble-messages restarts flat | `ALTER ... DROP NOT NULL` (fast job) | off-peak; **~25–60 min** validation scan (est. from the 24.5 min full stats scan). A `23502` failure is safe: the column stays nullable |
| 7 | Disarm the Job | `messagesSentinel.enabled: false`, `helm upgrade` | logs captured | Job `NotFound` | — | minutes |
| 8 | **3.1** replybot release (§4.3) | replybot tag bump, staging → production | step 6 done (NOT NULL is the gate); vstag soak 24 h | replay p50/p99 unchanged; `EXPLAIN` of `get()` shows one span `/userid/acct`; no `HISTORY_LIMIT` / empty-replay spikes | previous replybot tag | business hours; ~1 day incl. soak |
| 9 | Disarm the stale gate | edit migration 26 §4 and the todo doc: gate satisfied, with date and counts | — | — | — | docs |
| 10 | **3.4** `pageid` → `account_id` rename | own PR, last | 3.1 soaked | — | — | separate plan |

**Critical path:** about 3 working days of build and review (1, 2 in parallel),
then about 0.5 day of staging, then 3 off-peak windows on prod (4 · 5 · 6; 5 and
6 can share one night), then about 1 day for 3.1. **About 1.5 weeks
end-to-end**, consistent with the plan's "~1 week" plus rehearsal.

**#237 interaction:** do not interleave its 38a–d with steps 4–6. If its
layout A is chosen, it goes after step 6.

### 5.1 Production runbook for 3.2: dry run → sentinel → dry run → migration 39

This expands steps 4–7. **Do not start without the main session's go-ahead.**
Every step runs **off-peak, 00:00–03:00 UTC**. Kube context is always
`gke_toixotoixo_europe-west1-b_toixo` (helm: `--kube-context`).

**Before every `helm upgrade`.** Other agents deploy to the same release. Fetch
and rebase onto `origin/main`. Merge the values change to `main` first. Then
render the diff against the live release and confirm that the only change is
the sentinel Job:

```bash
helm --kube-context gke_toixotoixo_europe-west1-b_toixo -n vprod get manifest gbv > /tmp/live.yaml
helm --kube-context gke_toixotoixo_europe-west1-b_toixo upgrade gbv devops/vlab -f devops/values/production.yaml -n vprod --dry-run=server \
  | sed -n '/^MANIFEST:/,/^NOTES:/p' | sed '1d;/^NOTES:/d' > /tmp/new.yaml
diff <(grep -v '^\s*#' /tmp/live.yaml) <(grep -v '^\s*#' /tmp/new.yaml)
```

If anything else differs, stop. If it is someone else's unreleased change,
coordinate before applying.

**Preconditions, checked on the night:**
- scribble's `''` fallback (§4.1) has been live in vprod for at least 24 h.
- No CRDB node event in the last 24 h. All 4 pods are Running with flat restarts.
- No schema job is running on `messages` (`SHOW JOBS`), and #237's 38a–d is not
  in flight.
- Each node has at least 30% free disk (`kubectl exec gbv-cockroachdb-N -- df -h /cockroach/cockroach-data`).

| step | values change (`devops/values/production.yaml`, `messagesSentinel`) | expect | stop if |
|---|---|---|---|
| **P1 gate** | `enabled: true`, `dryRun: true`, `cursorKey: prod-gate-1` | ~55 min at ~3.2 s/slice. `null_found` ≈ 54,960. **`derived` = 0.** By shape: mostly `synthetic:external` (linksniffer clicks) | a slice takes > 60 s, a CRDB restart, or p99 SQL latency on the dashboards visibly up |
| **P2 size it** | none: one read-only query, `SELECT count(*), sum(length(content)) FROM chatroach.messages AS OF SYSTEM TIME '-30s' WHERE account_id IS NULL` (an indexed scan is not available, so run it only if P1's per-slice timings were comfortable; otherwise extrapolate from staging's ~158 KB/row) | the bytes P3 rewrites, ×2 for the two indexes, divided by the store's compression ratio (`livebytes / capacity.used`). Kept for 25 h (`gc.ttlseconds` 90000) | that estimate exceeds 25% of the free disk on any node |
| review | none | **a human reads P1's summary.** If `derived` > 0, those rows get their derived account (D4); the `DERIVED` lines list them. Under D5 (revised) also read `inferred_single_account`, `no_other_account` and `ambiguous`: only the last two get `''`, and the `NO_OTHER_ACCOUNT` / `AMBIGUOUS` lines list them. P1 under `backfill-v0.2.0` predates this split, so re-run P1 on the image that has it (new key, e.g. `prod-gate-1b`) before P3 | — |
| **P3 sentinel** | `dryRun: false`, `cursorKey: prod-sentinel-1` | ~1 h, dominated by reads. `written` = P1's `null_found` (± rows that arrived since). Inferred rows get the user's account, the rest `''` | a write error, a CRDB restart (it resumes by itself, `backoffLimit: 3`; check the cursor afterwards), or disk falling below 25% free |
| **P4 gate again** | `dryRun: true`, `cursorKey: prod-gate-2` | ~55 min. **`null_found` = 0** | anything other than 0: do not apply 39. Find the rows from the `DERIVED`/per-slice lines, then rerun P3 under a new key |
| **P5 migration 39** | none: `kubectl exec -i ... cockroach sql < devops/migrations/gated/39-messages-account-not-null.sql` | ~25–60 min validation scan. `SHOW CREATE TABLE` shows `account_id VARCHAR NOT NULL` | `23502`: safe, the column stays nullable. Rerun P3 and P4 |
| **P6 disarm** | `enabled: false` | the Job is pruned | — |

P3 and P4 fit in one night. P5 can share it only if P4 finishes before ~02:00.

**Capture the logs before each upgrade.** A new `cursorKey` prunes the previous
run's Job, with its pods and their logs:

```bash
kubectl --context gke_toixotoixo_europe-west1-b_toixo -n vprod logs job/gbv-messages-sentinel-<key> \
  > devops/backfill-logs/sentinel-<key>.log
```

Commit the logs. The stored summary survives in `chatroach.backfill_cursor`:
re-arming a finished key prints it and exits.

**Rollback.** P1, P2 and P4 write nothing. P3 only fills NULLs. Its `''` rows
are identifiable (`account_id = ''`; no producer writes `''` before the scribble
fallback, and that logs `MESSAGES_ACCOUNT_MISSING`). Its inferred rows are the
rows with a non-`''` `account_id` for which `devops/sql/messages-account-id-expr.sql`
evaluates to NULL; every row the backfill wrote has the expression's own value.
Both sets can be set back to NULL if that were ever needed (a full scan). P5: `ALTER TABLE chatroach.messages ALTER COLUMN account_id DROP NOT NULL`.

### 5.2 Staging rehearsal (vstag), 2026-12-03: PASSED

This followed §5.1 exactly, with image `backfill-v0.2.0` (built from the #243
merge, 5cc7613c). Each step was one values PR merged to `main`, then a
`helm upgrade`. Before each upgrade, `helm upgrade --dry-run=server` from a
clean `origin/main` checkout was diffed against `helm get manifest`, and the
only change every time was the sentinel Job. The PRs were #249 (gate-1),
#250 (sentinel), #251 (gate-2) and #252 (disarm). Logs and Job YAML are in
`devops/backfill-logs/sentinel-vstag/`.

| step | key | result | wall clock | per slice (median / max) |
|---|---|---|---|---|
| gate 1 (dry) | `stag-gate-1` | null_found **8,791**: derived **0**, no_account 8,791, bad_json 0. By shape: `synthetic:machine_report` 8,790, `message_worker:message_sent` 1 | 4 min 02 s | 0.23 s / 0.55 s |
| sentinel (live) | `stag-sentinel-1` | written **8,791**, derived 0, 0 restarts. Afterwards: 0 NULL, 8,791 `''` | 7 min 40 s | 0.40 s / 2.64 s |
| gate 2 (dry) | `stag-gate-2` | null_found **0** | 45 s | — |
| disarm | `enabled: false` | Job pruned (revision 137) | — | — |
| migration 39 | `kubectl exec ... < devops/migrations/gated/39-messages-account-not-null.sql` | schema job **succeeded**; `account_id VARCHAR NOT NULL` | 26 s | — |

**Disk.** Before the live run, 1,477 MB was free on a 4,956 MB PVC. Afterwards
1,428 MB was free, and the low point during the run was 1,428 MB. That is about
50 MB for 1.39 GB of rewritten `content`. The 0.4 GB estimate in §4.2 was 8x
pessimistic, because these rows compress far better than the store's average.

**scribble after the migration.** All four pods (v0.0.35, with the `''`
fallback) stayed Running with 0 restarts. There were no 23502, not-null,
`MESSAGES_ACCOUNT_MISSING` or fatal log lines. Only `chatroach` (scribble) has
INSERT on `messages`, no test workload runs in vstag, and every CI suite uses
its own database. **But vstag has had no message traffic since 2026-10-29**,
so no insert has actually exercised the constraint there.

**Where staging does not predict production:**
- **The population is different.** vstag's NULL rows are `machine_report`
  synthetic events, ~158 KB each. Production's (§2.3 sample) are linksniffer
  clicks, which are small. Rewrite cost and disk will be far lower per row on
  production.
- **Read cost scales with rows scanned, not with NULLs.** gate 2 found nothing
  and still took 45 s for 163k rows. Gate 1 cost more because the rule
  evaluated 1.39 GB of NULL-row JSON. Production stays at ~3.2 s/slice ≈ 55 min,
  as measured.
- **Migration 39** took 26 s for ~5.8 GB per copy on one node. Production's
  ~164 GiB primary is ~28x that, which suggests ~12 min if the scan scales
  linearly. Keep the 25–60 min window.

**Changes to make before the production run:**
1. **Drop P2's full-scan size query.** It is a ~164 GiB scan to answer a
   question the sample already answers: production's NULL rows are small
   linksniffer clicks. Instead, estimate from P1's by-shape counts and the
   vstag ratio. Better still, add `sum(length(content))` to the dry run's
   per-shape output, which is cheap because the rows are already being read.
2. **Exercise the constraint before relying on it.** After applying 39 on
   vprod, watch `scribble-messages` restarts and 23502 for at least an hour
   under real traffic. The vstag rehearsal could not test this. Alternatively,
   push one synthetic event through vstag first.
3. **Diff with `--dry-run=server`, not `helm template`.** Offline rendering
   shows false differences (a random redis password and its checksum,
   CronJob API versions, hooks). The §5.1 snippet should use
   `helm upgrade --dry-run=server ... | sed -n '/^MANIFEST:/,/^NOTES:/p'`.
4. **Use one PR per key change.** Each was a values-only PR, merged in about a
   minute (netlify is the only check).

### 5.3 Production P1 (removal gate), 2026-12-03: PASSED, derived = 0

This ran early, at 17:59–18:22 UTC rather than off-peak. The main session made
that call because P1 only reads. It ran under key `prod-gate-1`, image
`backfill-v0.2.0`, on helm revision 704.

- PR #254 enabled the Job. The `--dry-run=server` diff against revision 703
  showed only the added Job.
- The Job was then disarmed by the PR that records this section.
- Logs, the Job YAML and `describe` are in `devops/backfill-logs/sentinel-vprod/`.

| | |
|---|---|
| **null_found** | **54,960**, exactly the `SHOW STATISTICS` `null_count` (§2.2), which is therefore exact |
| **derived (REMOVAL GATE)** | **0.** The backfill is complete and migration 26's gate passes. D4 has nothing to write |
| no_account / bad_json | 54,944 / 16 |
| by shape | `synthetic:external` (linksniffer clicks) 54,918 · `message_worker:message_sent` 21 · `<invalid-json>` 16 · `synthetic:machine_report` 5 |
| wall clock | 22 min 04 s (17:59:56 → 18:22:00), one pod, 0 restarts |
| per slice | median 1.07 s, p95 2.28 s, p99 2.94 s, max 7.54 s; sum 1,324 s. Faster than the 3.24 s/slice measured at peak in §2.3 |
| NULLs per slice | 35–76, spread evenly over the keyspace |

**Production impact: none observed.** Health was checked every 5 min:

- Under-replicated and unavailable ranges stayed at 0/0.
- No restarts of CRDB, scribble or replybot.
- CRDB CPU per pod ran 0.3–0.75 cores, with gbv-cockroachdb-3 at ~1.0–1.2
  (of 4) for the duration.
- Kafka consumer lag (kminion) stayed within the hour-before baseline: at most
  scribble-states 130 and scribble-messages 122 before the run, and 108 and 63
  during it.

**P2 size estimate for the live rewrite (no full scan).**

- **Sample:** a single read of 8 spread slices (`AS OF SYSTEM TIME`, 5.7 s)
  found 422 NULL rows, all `synthetic:external`, averaging **212 bytes** of
  `content` (max 254).
- **Content to rewrite:** 54,960 × ~212 B ≈ **12 MB**.
- **Bounding the other 42 rows:** 21 `message_sent`, 16 invalid, 5
  `machine_report`; even at vstag's 158 KB each they add ≤ 7 MB.
- **Total:** rewriting both indexes at RF3 is ≈ 0.1 GB logical cluster-wide,
  kept 25 h, before compression. Every node has ≥ 126 GB free. **Disk is not a
  constraint for P3.**

**P3 expectation.** P3 should take about as long as P1, ~22–25 min, since reads
dominate. The writes are 54,960 rows in ~550 UPDATEs of 100 rows each, about
54 per slice.

**Next** (steps 0–3 are done; see §5.5):
0. ~~Re-run P1 on the image with the D5 (revised) lookup.~~ **Done** as
   `prod-gate-1b` on `backfill-v0.3.0`; it matched the §5.4 census exactly.
1. ~~A human reviews these numbers.~~ The census (§5.4) was the review. The
   re-run P1 had to match it before P3 could start, and it did.
2. ~~**P3**~~ **Done**, under key `prod-live-1` rather than `prod-sentinel-1`.
3. ~~**P4**~~ **Done**, key `prod-gate-2`: `null_found` 0.
4. **P5** (migration 39). **Not run; still in `devops/migrations/gated/`.**
   Its time gate is scribble v0.0.35 having been live in vprod for 24 h,
   which it reaches at 2026-12-04 15:55 UTC. It is to be scheduled separately.

### 5.4 NULL-row census (2026-12-04)

Every one of the 54,960 NULL rows was found and classified, not a sample. The
read was read-only, `AS OF SYSTEM TIME '-30s'`, and seek-only on `messages`; the
method is at the end. All 54,960 have `platform` NULL. The row count and the
shape counts both equal P1's.

**Verdict: 0 platform mismatches.** Every inferred account is a Messenger page,
and no NULL-row user has any WhatsApp account. However, the 4-slice sample
behind D5 (revised) found that every user had exactly one account. The full
census finds 284 users with two, so 437 rows get `''` as `ambiguous`.

**Outcome under PR #261's rule** (what the re-run P1 should report):

| outcome | users | rows |
|---|---|---|
| derived | 0 | 0 |
| `inferred_single_account` | 37,676 | **54,477** |
| `ambiguous` (2 accounts) | 284 | **437** |
| `no_other_account` | 6 | **46** |
| **total** | **37,966** | **54,960** |

**What the rows are, by shape**

| shape | rows | users | first → last | content | outcome |
|---|---|---|---|---|---|
| `synthetic` `external` `linksniffer:click` | 54,823 | 37,949 | 2021-08-06 → 2026-08-17 | `{event:{type:external, value:{type:"linksniffer:click", url}}, page:"", source, timestamp, user}`, ~210 B. `page` is `""` in every row. There is no `form` and no `platform`. URL hosts: scribd.com 23,948, cov19reg.phd.iq 12,669, covax.moph.gov.lb 11,933, vaccinare-covid.gov.ro 3,216, bit.ly 2,946, typeform 50, other or malformed 61 | inferred 54,417 · ambiguous 367 · none 39 |
| `synthetic` `external` `moviehouse:{seeked,play,pause,ended}` | 95 (58/22/12/3) | 8 | 2020-02-13 → 2022-09-18 | `{data, event:{type:external, value:{id,type}}, source, …}`. `page` is absent in 87 rows and `""` in 8 | ambiguous 70 · inferred 23 · none 2 |
| `message_worker` `message_sent` | 21 | 4 | 2026-06-28 19:54 → 20:09 | `{conversation_id, event_id, payload, platform, source, timestamp, type, user_id}`. `platform` is a string-encoded `{"account_id": …, "type": "messenger"}`, which the backfill rule does not read | inferred 21 |
| `<invalid-json>` | 16 | 8 | 2026-07-11 07:57 → 21:20 | One pair per user. The first is a `synthetic` `machine_report` with `page` 101435865704727 and an inner `platform: messenger`. The second is its Messenger echo, with `sender.id` 101435865704727. Bad `\'` escapes in the message text make the JSON invalid | inferred 16 |
| `synthetic` `machine_report` | 5 | 2 | 2026-08-05 → 2026-08-17 | no `page`; `value` is `{error, newState, publish, …}` | none 5 |

**Dates** (`timestamp`, all shapes; min 2020-02-13, max 2026-08-17):

| year | rows | by month |
|---|---|---|
| 2020 | 8 | 02: 8 (moviehouse) |
| 2021 | 27,109 | 08: 3,734 · 09: 11,771 · 10: 4,685 · 11: 3,154 · 12: 3,765 |
| 2022 | 27,685 | 01: 276 · 02: 132 · 03: 72 · 04: 244 · 05: 444 · 06: 2,460 · **07: 23,965** · 08: 56 · 09: 6 · 10: 3 · 11: 5 · 12: 22 |
| 2023 | 30 | 01: 1 · 02: 4 · 03: 5 · 04: 9 · 05: 2 · 07: 4 · 08: 2 · 10: 1 · 12: 2 |
| 2024 | 68 | 02: 2 · 04: 63 · 07: 1 · 08: 1 · 09: 1 |
| 2025 | 14 | 02: 3 · 12: 11 |
| 2026 | 46 | 06: 21 (`message_sent`) · 07: 16 (invalid JSON) · 08: 9 (5 `machine_report`, 4 linksniffer) |

99.7% of the rows are 2021–22 linksniffer clicks. The 46 rows from 2026 are
the three newer shapes plus 4 linksniffer clicks from test userids.

**Inferred accounts.** There are 11. Every one is `entity = 'facebook_page'` in
`credentials`. A sample of each account's rows (40 users per account) shows
`messages.platform` as only `messenger` or NULL, never `whatsapp`.

| account | page | rows | users | the NULL rows' evidence |
|---|---|---|---|---|
| 105246245358509 | Nineveh TV | 23,962 | 18,688 | scribd.com clicks (23,944) |
| 108799718170394 | vaccination study, Iraq | 12,336 | 8,414 | cov19reg.phd.iq (12,333) |
| 102096262181249 | vaccination study, Lebanon | 11,936 | 7,310 | covax.moph.gov.lb (11,933) |
| 110760784778452 | perception study, Romania | 3,216 | 2,068 | vaccinare-covid.gov.ro (all) |
| 108855965065280 | Africa Health Study | 2,889 | 1,159 | bit.ly |
| 104662068658429 | (Arabic-named page) | 46 | 13 | bit.ly |
| 1855355231229529 | Virtual Lab | 30 | 5 | `message_sent` naming this account (12), moviehouse 8, typeform 10 |
| 106964348279583 | World Bank Surveys | 26 | 4 | typeform |
| 101435865704727 | Our World In Surveys | 22 | 9 | `message_sent` / `machine_report` naming this account (all 22) |
| 107875348595095 | (Arabic-named page) | 11 | 4 | bit.ly |
| 758018254333043 | Global Health Hub | 3 | 2 | `message_sent` naming this account (all 3) |

The countries line up, which supports the inference: each national
registration-site URL lands on that country's study page. The one exception is a
single cov19reg.phd.iq click inferred onto the Lebanon page. Each inferred user
has exactly one `states` row, and it is on the inferred account. That row's
`platform` is NULL for 37,663 users and `messenger` for 13. None is `whatsapp`.

**Mismatch count: 0.**

| check | rows | mismatches |
|---|---|---|
| row `platform` vs the inferred account's platform | 54,477 | 0: every row's `platform` is NULL, and every inferred account is Messenger |
| event-implied platform vs the inferred account | 37 rows that name an account and platform (21 `message_sent`, 16 invalid JSON) | 0: all say `messenger`, with **the same account** the lookup infers |
| linksniffer / moviehouse | 54,440 | 0 possible: the event carries no platform, and `page` is `""` or absent. The secondary evidence (URL country, the user's `states` row) agrees |

**Surprises**

1. **284 users are ambiguous, not 0.**
   - 283 of them pair the Iraq page 108799718170394 with the Virtual Lab page
     1855355231229529.
   - 230 have a `states` row on both pages; 53 have no `states` row on Virtual
     Lab.
   - The Virtual Lab rows of these users are synthetic: `machine_report`,
     `external`, `timeout` and so on. Of the 288 users with any row on that
     page, only 5 have Messenger rows there.
   - Their 437 rows get `''` and stop replaying after 3.1 (D5 (a) behaviour).
     316 of the rows are from 2021 and 102 from 2022.
2. **A malformed account id exists.** One ambiguous user has
   `account_id = '105246245358509)'`, with a trailing `)`. It appears in
   `messages` and in `states` (END, 2022-10), but not in `credentials`. The
   rule counts it as a second account.
3. **46 rows belong to junk userids** that are not in `states`, `responses` or
   `chat_log`. These are scanner, test or broken-link traffic, and all 46 get
   `''`:
   - the literal `'null'`: 29 linksniffer clicks, 2022-01 and 2024-04;
   - `'1'`: 3 rows;
   - `'1'''`: 5 rows;
   - `'23456'`: 2 moviehouse rows;
   - a Log4Shell `${jndi:ldap://…}` probe: 1 row;
   - one numeric id: 6 rows, 2024–25.
4. **The 37 rows from 2026 name their account in the content.** In
   `message_sent` it is the string-encoded `platform.account_id`. In the invalid
   JSON it is a valid page and echo sender. The backfill rule misses them only
   because of that encoding or escaping. The inference recovers exactly that
   account.
5. **16 inferred users are not dormant.** Their `states.updated` is after
   2026-09-05. Eight are BLOCKED Nineveh TV users (retry machinery), 7 are Our
   World In Surveys users, and 1 is a Virtual Lab user updated today. This
   contradicts §2.3's "none updated in the last 90 days". For these users,
   inference keeps replay unchanged, where `''` would not.
6. **linksniffer was still sending `page: ""` recently**: 11 rows in 2025-12,
   and test users on 2026-08-17. Those rows predate scribble's `''` fallback.

**Method.**

1. P1's log has only per-slice counts, no userids. So the userid set came from
   all 1,215,142 distinct `states.userid`, read from the narrow
   `states_auto_index_fk_pageid_ref_facebook_pages` (7 s).
2. 608 batched statements of the form
   `userid IN (2,000 ids) AND account_id IS NULL` ran on
   `messages_userid_account_timestamp_idx`. EXPLAIN shows one tight
   `/userid/NULL` span per id. They took ~1.4 s each and found 54,914 rows.
3. The other 46 came from a gap scan. Checking the userids that are only in
   `responses` or `chat_log` found no NULL rows. The scan then made one
   `ORDER BY userid LIMIT 1` seek between each pair of consecutive known
   userids. EXPLAIN ANALYZE showed 1 KV row read per seek. It repeated until no
   gap held a new userid, which took 3 rounds and found 7,394 userids that are
   not in `states`, `responses` or `chat_log`.
4. Row fields came from JSON extracts only, never the message text. Accounts
   came from PR #261's own round lookup (`account_id > $prev ORDER BY account_id
   LIMIT 1`, 2 rounds). Platforms came from `credentials` plus the 40-user
   sample per account.
5. The totals reconcile: 54,960 rows, the same as P1, and the per-shape counts
   equal P1's.

### 5.5 Production P1b, P3 and P4, 2026-12-04: PASSED, 0 NULL rows left

All three ran in one afternoon on image `backfill-v0.3.0` (#261, with the D5
(revised) account lookup), not off-peak. P1b and P4 only read. P3 wrote 54,960
rows, at most 100 per UPDATE, which §5.3 sized at about 0.1 GB cluster-wide.

Each step followed the same sequence: a values-only PR, merge, then
`helm upgrade`. Before each upgrade, `--dry-run=server` from a fresh
`origin/main` was diffed against `helm get manifest`. Every diff showed only
the sentinel Job: its name, `--dry-run` and the cursor key. On the first step
it also showed the image tag. Logs, Job YAML and `describe` for each key are
in `devops/backfill-logs/sentinel-vprod/`.

| step | key | PR · helm rev | window (UTC) | result | per slice (median / p95 / max) |
|---|---|---|---|---|---|
| P1b (dry) | `prod-gate-1b` | #266 · 706 | 12:46:47 → 13:13:13 (26 min) | null_found **54,960** · derived **0** · inferred_single_account **54,477** · ambiguous **437** · no_other_account **46** · bad_json **16** · sentinel 483. Shapes equal P1's. **Exactly the §5.4 census** | 1.31 / 2.61 / 12.79 s |
| P3 (live) | `prod-live-1` | #267 · 707 | 13:14:26 → 13:41:59 (28 min) | **written 54,960**, with the same split as P1b: 54,477 got the user's only account and 483 got `''` | 1.39 / 2.64 / 9.08 s |
| P4 (dry) | `prod-gate-2` | #268 · 708 | 13:43:12 → 14:06:38 (23 min) | **null_found 0**, with every count 0. No NULL `account_id` remains, so no producer wrote a NULL during the run | 1.21 / 2.21 / 9.52 s |
| P6 disarm | — | this PR · 709 | — | `enabled: false`. The Job is pruned | — |

P3 and P1b agree row for row, as `devops/backfill/README.md`
predicts when `derived` is 0. A gate dry run costs about the same whether or
not it finds NULLs: reads dominate.

**Production impact: none observed.** Health was checked every 5 min through
all three runs:

- Under-replicated and unavailable ranges stayed at 0/0.
- CRDB, scribble-* and replybot had 0 restarts.
- The live Job logged no `error`, `fail` or `panic` lines.
- In the 35 min after P3, `scribble-messages` and `replybot` logged no
  `23502`, not-null, `MESSAGES_ACCOUNT_MISSING`, fatal, panic or `40001`
  lines.
- Kafka max lag over each 5 min window stayed within the hour-before baseline
  (scribble-messages 127, scribble-states 136, replybot 6): at most 129, 128
  and 4.
- CRDB CPU was 0.3–1.5 cores per pod, with one pod at a time running hotter.
  The single peak was 2.3 of 4 cores on gbv-cockroachdb-3 at the end of P1b.
- Free disk did not move: 126–134 GB per node, before and after.

**What is now true on vprod:**

- `messages.account_id` has no NULL rows.
- 483 rows hold `''`: 437 ambiguous rows (284 users, 283 of them on the
  Iraq + Virtual Lab pair) and 46 rows with no other account (junk userids,
  §5.4 surprise 3).
- 54,477 rows hold the user's only account.
- Both sets can be found again; see §5.1 Rollback.

**Migration 39 has not been applied.** It stays in
`devops/migrations/gated/`, to be scheduled separately. Its gates are now:

- the NOT NULL precondition (0 NULL rows), met by P4;
- scribble v0.0.35 having been live in vprod for at least 24 h, met from
  2026-12-04 15:55 UTC.

Re-check P4 before applying it if any producer has changed since. The
constraint has still never been exercised by a real insert (§5.2, change 2),
so watch `scribble-messages` for an hour after applying it.

---

## 6. What this changes in the other docs

- `multi-platform-plan.md` Phase 3: links here. The 3.2 cost line is
  corrected: the gate is ~164 GiB, not 399, and is now an `AS OF SYSTEM TIME`
  sliced scan of ~55 min. The 7-day platform split is updated.
- `conversation-identity.md` §3.5 / §3.6 / §4: corrected. Migrations 26, 27,
  28a and 28b are applied on vprod (verified 2026-12-03: `chat_log` PK
  `(userid, timestamp, direction, pageid)`, `responses` PK
  `(userid, timestamp, question_ref, pageid)` and no retained old unique
  index), and the backfill has run.
