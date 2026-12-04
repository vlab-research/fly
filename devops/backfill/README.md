# messages account/platform backfill

Fills `chatroach.messages.account_id` and `.platform` from the per-shape account
fields inside each row's archived `content`.

Replaces `devops/backfill-messages-account.sh`. The rewrite bought one thing:
tests. The extraction *rule* was already covered by
`scribble.TestBackfillSQLMatchesGo`, but the orchestration around it — batching,
the cursor, resume, error detection, idempotency — was 240 lines of bash that
nothing executed, and two other files pointed at a test suite for it that did not
exist.

## Running it

```bash
go run ./devops/backfill --dsn "postgres://root@localhost:5455/chatroach" --dry-run
go run ./devops/backfill --dsn "$BACKFILL_DSN"
```

### Two things that will bite you first — both hit for real on 2026-08-24

**1. `--sql-dir` resolves against your cwd, not the binary.** The default is
"`../sql` relative to this binary's source", but in practice it is looked up as the
relative path `devops/sql/...`, so it only works from the repo root. Running from
`devops/backfill` — the obvious place — fails with:

```
ERROR: reading devops/sql/messages-account-id-expr.sql: no such file or directory
```

Pass it explicitly and the problem disappears: `--sql-dir "$PWD/../sql"`.

**2. Port 5455 in the example above is the LOCAL DEV CockroachDB.** It is very
likely already listening (docker-compose), so a `kubectl port-forward ... 5455`
fails with `address already in use` — and if you *don't* notice, following the
example verbatim points this tool at the wrong database. Forward a cluster to a
different port, and **prove which database you reached before pointing a write tool
at it**:

```bash
kubectl port-forward -n <ns> pod/gbv-cockroachdb-0 5457:26257 &
psql "postgres://root@localhost:5457/chatroach?sslmode=disable" \
  -c "SELECT count(*), count(account_id) FROM chatroach.messages;"
# must match what `kubectl exec -n <ns> gbv-cockroachdb-0 -- ./cockroach sql` reports
```

### Timing and disk

Counting (`--dry-run`) ran ~100 s per 20,000-row batch on vstag; real `UPDATE`s are
several times slower. Budget hours on production's 101M+ rows.

`messages` has no column families, so setting `account_id` rewrites the **whole
row** — `content` included — into every index. That MVCC garbage is held for
`gc.ttlseconds`: 14400 (4h) on vstag but **90000 (25h) on production**, so on a
multi-hour production run the garbage accumulates for the entire run rather than
being reclaimed behind you. Watch it:

```bash
kubectl exec -n <ns> gbv-cockroachdb-0 -- df -h /cockroach/cockroach-data
```

### Measured on vstag, 2026-08-24 — do not transfer these to production

| | |
|---|---|
| rows total / needing backfill | 162,691 / 162,567 |
| `--dry-run` | **153,776 attributable, 9 batches, reached END** |
| `--rehearse --max-batches 3` | 56,701, batch counts identical to the dry-run |
| permanently unattributable | **8,791** — synthetic events with no account in `content` |

Staging's data is synthetic-heavy, so that 8,791 is not a preview of production's
(~3,000 by an older estimate). Re-derive it. See
`planning/messages-account-not-null-todo.md`.

Against production, port-forward the cluster's CockroachDB and pass that DSN. The
prompt makes you type `vprod` when the DSN looks like production.

| Flag | Default | |
|---|---|---|
| `--dsn` | `$BACKFILL_DSN` | connection string |
| `--batch-size` | 20000 | rows per `UPDATE` |
| `--max-batches` | 20000 | safety stop |
| `--start-hsh` / `--start-userid` | — | resume cursor, printed every batch and on failure |
| `--dry-run` | false | count what each batch would update, write nothing |
| `--rehearse` | false | run the real `UPDATE` in a transaction and **roll it back** |
| `--statement-timeout` | 10m | per statement |
| `--yes` | false | skip the confirmation |
| `--cursor-key` | `$BACKFILL_CURSOR_KEY` | persist the cursor in `chatroach.backfill_cursor` under this key and resume from it automatically. Empty keeps the cursor on stdout only. |

## The durable resume cursor

By default the cursor exists only in stdout. That was enough while this was a
25-minute run driven by hand; it is thin for the ~41-hour production run, where
recovery would mean scraping a log line out of a pod that may already have been
garbage collected — and failing that, restarting at the beginning of a 107M-row
keyspace.

Pass `--cursor-key <name>` and the position is written to
`chatroach.backfill_cursor` after every committed batch
(`devops/migrations/31-backfill-cursor.sql` — apply it first). Then:

- a restart with **no** `--start-*` flags resumes by itself, and says so;
- `--start-hsh`/`--start-userid` still win when given, because an operator
  overriding the stored position is doing it deliberately;
- a run that already reached the end exits immediately instead of re-walking the
  table to update nothing;
- `batches` and `rows_updated` accumulate **across restarts**, so the totals an
  operator is watching do not reset to zero when a pod is replaced.

```sql
SELECT * FROM chatroach.backfill_cursor;
```

Three properties are worth stating because they are what make it safe:

**The cursor is written after the batch, never before.** A cursor ahead of its
work would make a restart skip that batch's rows, and a skipped row is never
revisited. Lagging by one batch is harmless — `AND account_id IS NULL` makes
redoing it a no-op — so lagging is the correct direction to fail in.

**It is not written in the batch's transaction, deliberately.** Each batch is one
statement, which CockroachDB runs as an implicit transaction and can retry at the
gateway. An explicit `BEGIN`/`COMMIT` around the `UPDATE` and the cursor upsert
would push retryable serialization errors (40001) out to a client that has no
retry loop — trading a harmless one-batch race for a new way to abort a two-day
job.

**`--dry-run` and `--rehearse` never move it.** A rehearsal rolls its work back;
if it advanced the stored cursor, the next real run would skip every range it
rehearsed.

A missing table or a missing grant is fatal **at startup** — the tool reads the
cursor and writes a probe row before doing any work, so a broken sink cannot be
discovered 40 hours in. A write failure *during* the run is a loud warning and
the run continues: the batch is already durable and the cursor is still on
stdout.

## Running it in the cluster

Against production this is a ~41-hour run, so it ships as an image and runs as a
Kubernetes `Job` rather than through a port-forward. See
`planning/backfill-in-cluster-job.md` for the whole procedure and
`devops/vlab/templates/messages-backfill-job.yaml` for the Job itself.

```bash
git tag backfill-v0.1.0 && git push origin backfill-v0.1.0   # CI publishes to ghcr
# then set messagesBackfill.enabled: true in devops/values/production.yaml and
helm upgrade gbv vlab -f values/production.yaml -n vprod
```

Three things about the image, all of which are startup failures if missed:

- **The build context is `devops/`, not `devops/backfill/`** — the `*-expr.sql`
  files live outside this directory and Docker cannot reach above its context.
  `.github/workflows/release.yml` carries the matching `file:` input; this is the
  only service whose Dockerfile is not at `<context>/Dockerfile`.
- **`--sql-dir=/app/sql` must be passed**, because the default is a relative path
  resolved against the working directory.
- **`--yes` must be passed**, or the process blocks forever on a prompt no Job
  can answer.

### The database user must be `root`

Every service in the chart connects as `chatroach`. On `chatroach.messages` that
user holds only `INSERT` and `SELECT` — verified on vprod 2026-08-26:

```
chatroach | INSERT
chatroach | SELECT
```

So a backfill running as the service user connects cleanly, prints a healthy
banner, and then fails on its **first** `UPDATE`. The Job connects as `root`
(the cluster is insecure, so no password). Do not widen the service user's
grants to suit a one-off migration.

## How it works

The expressions run **server-side**. `messages` is 384 GiB; `content` never
crosses the wire. This process issues `UPDATE`s and moves a cursor, nothing more.

It walks the primary key `(hsh, userid)` in order rather than filtering on
`account_id IS NULL`. That predicate is not an index prefix, so a `WHERE
account_id IS NULL LIMIT n` form is instant while most rows still match and
catastrophic at the end — the final batches scan all 384 GiB to find nothing.

**The cursor is an optimization; the predicate is the guarantee.** Every batch
carries `AND account_id IS NULL`, so re-running over completed rows is a no-op and
correctness never depends on resuming in the right place. Restarting from scratch
after a partial run is always safe.

## Running it safely against production

This walks a 384 GiB table. The order below is the point — each step is cheap and
answers one question before the next one costs anything.

1. **Size the work.** `--dry-run` counts using the same predicate as the real
   statement, takes no locks, and writes nothing.

   ```bash
   go run ./devops/backfill --dsn "$DSN" --dry-run
   ```

2. **Rehearse.** `--rehearse` runs the **real** `UPDATE` inside a transaction and
   rolls it back. Strictly stronger than a count: it proves the expressions
   evaluate against every real shape in the range, that the writes pass every
   constraint and index on the table, and that a batch fits in one transaction —
   then leaves nothing behind.

   ```bash
   go run ./devops/backfill --dsn "$DSN" --rehearse --max-batches 3
   ```

   A rehearsal is **not free**: the rollback discards the work but the work still
   happened, and it holds real locks for the batch. Rehearse a few batches, not
   the table.

3. **Run it on staging first**, to completion. Same command, same data shapes.

4. **Run it on production.** Start with a small `--max-batches` and widen once the
   per-batch timings look sane. It is interruptible: `^C` between batches loses
   nothing, and the cursor is printed every batch and again on failure.

   ```bash
   go run ./devops/backfill --dsn "$DSN" --max-batches 5
   go run ./devops/backfill --dsn "$DSN" --start-hsh <n> --start-userid '<u>'
   ```

5. **Verify.** The gate is in `devops/migrations/26-messages-account.sql` §4:
   rows still *attributable but not yet attributed* must reach 0. A plain
   `count(*) WHERE account_id IS NULL` never reaches 0 and should not — see
   `planning/messages-account-not-null-todo.md`.

### Why an interrupted run is safe

Each batch is **one statement**, so it lands whole or not at all; there is no
half-applied batch. The cursor only advances past a batch that committed. And
`AND account_id IS NULL` means re-running over completed rows is a no-op, so
even resuming at the wrong place — or from scratch — is correct, just slower.

Nothing here is destructive: the only write is filling a column that is NULL,
and rows already carrying an account are excluded by the predicate.

## The rule lives in one place

`devops/sql/messages-account-id-expr.sql` and `messages-platform-expr.sql` are
read at startup and substituted into the batch statement. The same two files are
evaluated by `scribble.TestBackfillSQLMatchesGo` against the shared fixture
`testdata/event-envelope/messenger-account-derivation.json`, which also pins
hermes' Rust and replybot's JS. There is deliberately no second copy of the rule
in this package.

## Tests

```bash
make -C devops test-db PORT=5455
TEST_DATABASE_URL=postgres://root@localhost:5455/chatroach go test ./devops/backfill/...
```

Unit tests cover the statements we build. Integration tests run the real loop
against a real CockroachDB seeded with one row per branch of the rule — including
a malformed-JSON row, because 106M rows of payload going back to 2020 contain
some, and an unguarded `::JSONB` cast on one kills the whole batch permanently.

They cover: every real shape, poison resilience, idempotency, resumability,
restart-from-scratch, coverage at five batch sizes, an empty table, awkward
userids surviving the cursor, a forward-written row arriving mid-run,
`--dry-run` writing nothing, and `--rehearse` executing the real statement while
persisting nothing and reporting the same count the real run writes.

The cursor tests need `devops/migrations/31-backfill-cursor.sql` applied to the
test database; they skip with a pointer to it if the table is absent. They cover
the round trip, an unset cursor staying distinguishable from `hsh = 0`, totals
accumulating across restarts, a resume from the *stored* position deriving a
correct table, and neither `--dry-run` nor `--rehearse` moving it.

The suite is mutation-checked. Dropping the `account_id IS NULL` guard fails three
tests; turning the batch upper bound from `<=` into `<` fails four, including rows
silently skipped — the failure mode that matters, because a skipped row is never
revisited. Removing the dry-run/rehearse guard on the cursor save fails two;
moving the save ahead of its batch fails with rows left NULL — the same
silent-skip signature.

## `--mode=sentinel`: the removal gate and the sentinel pass (Phase 3.2)

The backfill leaves NULL wherever the rule finds no account, and `SET NOT NULL`
cannot proceed while any NULL exists. `--mode=sentinel` finds those rows and,
for each one, writes what the rule derives; where it derives nothing, the user's
only account when they have exactly one; and otherwise the sentinel `''`. With
`--dry-run` it writes nothing and is migration 26's REMOVAL GATE: exact, sliced
and resumable. Plan, decisions and production runbook:
`planning/multi-platform-phase3-execution.md`.

```bash
go run ./devops/backfill --mode=sentinel --dry-run --dsn "$DSN" --sql-dir devops/sql --cursor-key gate-1
go run ./devops/backfill --mode=sentinel           --dsn "$DSN" --sql-dir devops/sql --cursor-key live-1
```

### Why it does not reuse the batch loop

The backfill loop rewrote almost every row it visited, and paid ~33 s per
20,000-row batch for it. Here almost nothing is written (~55k rows of ~118M on
production), so the cost is reading, and the loop is built around that:

1. **Read, without locks.** The `hsh` keyspace (`fnv64a(content)`, uniform over
   int64) is cut into `--slices` equal ranges, 1024 by default. Each slice is
   one `AS OF SYSTEM TIME '-30s'` primary-key range scan of `messages@primary`
   for `account_id IS NULL`, evaluating the rule server-side on the rows found.
   An historical read holds no locks and cannot conflict with scribble. Measured
   on vprod: 3.24 s per slice at peak.
2. **Look up the users' accounts.** For the slice's rows the rule cannot
   attribute, find each distinct user's real accounts (non-NULL, not `''`) in
   `messages_userid_account_timestamp_idx`. See "The account lookup" below.
3. **Decide, purely** (`ResolveAccount` in `sentinel.go`, decision D5 as
   revised). In order: the account the rule derives (`derived`; exactly what the
   backfill would have written, D4); else the user's only account
   (`inferred_single_account`); else `''`, as `no_other_account` (the user has
   none) or `ambiguous` (two or more). `platform` is filled from the rule when
   the row has none, and never overwritten.
4. **Write, small.** Primary-key point UPDATEs of at most `--write-batch` (100)
   rows, each carrying `AND account_id IS NULL`. That re-check is what makes the
   stale read safe and every write idempotent: a row filled since the read is
   left alone, so a restart mid-slice or a concurrent writer changes nothing that
   is already set.
5. **Record** the position and the counts, then log the slice.

The `@primary` hint is forced. The only other index leads with `userid`, and a
plan that chose it would scan the whole table once per slice.

### The account lookup

Why infer at all: nearly every production user with NULL rows (mostly 2021–22
linksniffer clicks with `page: ""`) has exactly one other account. The full
vprod census found 37,676 users with one account, 284 with two and 6 with none,
and every inferred account is a Messenger page
(`planning/multi-platform-phase3-execution.md` §5.4). `chatbase.get()` already
replays NULL rows into that user's conversations. The
single account is the true value, and writing it keeps replay unchanged after
3.1 drops `OR account_id IS NULL`. Two or more accounts would be a guess, so
those rows get `''`.

The lookup is one statement per round per 100 users, `UNION ALL` of one
uncorrelated branch per user:

```sql
(SELECT $1::STRING AS userid, account_id
   FROM chatroach.messages@messages_userid_account_timestamp_idx
  WHERE userid = $1 AND account_id > $2::STRING
  ORDER BY account_id LIMIT 1)
```

Round one starts every user at `''`, which skips NULL and `''` both. Each later
round carries only the users the previous one found an account for, starting
after it, so a user's distinct accounts cost N+1 single-entry index seeks
however many messages they have. The obvious forms (`DISTINCT`, a correlated
subquery, `LATERAL`, a recursive CTE) are all planned as a lookup join that
reads every one of the user's index entries, and this index stores `content`.
Reads are `AS OF SYSTEM TIME`, like the slice read.

Two consequences:

- **Dry and live runs can differ only through `derived` rows.** A live run's
  derived write adds an account the lookup sees in later slices. Inferred
  writes add nothing (they write the account the user already had), and `''` is
  not an account. The gate expects `derived` = 0, which makes the two agree.
- **The lookup does not check `platform`.** A user's only account is taken
  whatever platform it is on.

### Counts and the summary

Every slice logs `null`, `derived`, `inferred`, `no_other_account`,
`ambiguous`, `bad_json` and `written`, and the run ends with a `SUMMARY` block
that also breaks the rows down by shape (`source:event.type`, e.g.
`synthetic:external`). The four outcomes add up to `null_found`; `bad_json`
counts rows whose content is not JSON across them. `sentinel` is
`no_other_account + ambiguous`, the rows that get `''`.

Every row that is not a plain inference is listed individually, the first 200
per outcome, as `DERIVED|NO_OTHER_ACCOUNT|AMBIGUOUS slice=... hsh=... userid=...
account=... reason=...`, where the reason reads e.g. `ambiguous (3 accounts)`.
The gate expects zero derived rows, and the `''` rows are the ones a human may
want to look at.

- **Dry run:** `derived` is the REMOVAL GATE's numerator, and `null_found` is the
  exact number of rows the live run will touch.
- **Live run:** `written` is exact. `null_found` can over-count if a pod restarts
  within 30 s of writing a slice, because the historical read may still see the
  rows it just filled; the writes themselves are not repeated. The gate after a
  live run is a second **dry** run under a new key, which must report
  `null_found 0`.

### The durable cursor, without a schema change

Progress lives in `chatroach.backfill_cursor` (migration 31) under
`--cursor-key`, as in backfill mode, with two differences:

- **A dry run records progress too.** That is what makes the gate resumable. The
  key's own row holds the position: `hsh` is the lower bound of the next slice,
  so every primary key below `(hsh, '')` is done.
- **Each count is its own row**, `<key>#null_found`, `<key>#derived`,
  `<key>#inferred_single_account`, `<key>#label:<shape>` and so on, with the value in `rows_updated`. One
  multi-row `UPSERT` writes the position and every count, so a restart never sees
  them disagree. Keys under `<key>#` are read with a range scan, `[key#, key$)`.

```sql
SELECT cursor_key, hsh, batches AS slices_done, rows_updated, done
  FROM chatroach.backfill_cursor WHERE cursor_key LIKE 'gate-1%' ORDER BY 1;
```

Three refusals keep a key from being misused, all at startup:

- a **live run on a dry run's key** (or the reverse): it would skip every slice
  the other run recorded;
- a **different `--slices`** from the one the key was written with;
- a key **written by `--mode=backfill`**, which has no counts.

A key that records a finished run prints its stored summary and exits. (A key
written before the D5 lookup stored `no_account`, which today's summary does not
read; its `null_found`, `derived` and shapes still print.) **Use a
new key for each run**: the first dry run, the live run and the confirming dry
run are three keys.

### Measured on vstag (2026-12-03)

The staging rehearsal is in `planning/multi-platform-phase3-execution.md` §5.2,
with logs in `devops/backfill-logs/sentinel-vstag/`. In short:

| run | result | time |
|---|---|---|
| dry run | 8,791 NULL rows, 0 derived | 4 min |
| live run | 8,791 rows written, ~50 MB of disk | 7.7 min |
| second dry run | 0 NULL rows | 45 s |

Read time follows the rows scanned plus the JSON evaluated on the NULL rows.

### Measured on vprod (2026-12-04)

On ~108M rows, with the 1024-slice default, a full pass takes 23–28 min
whether it finds NULLs or not, because reads dominate. Details are in
`planning/multi-platform-phase3-execution.md` §5.5.

| run | result | time |
|---|---|---|
| dry run | 54,960 NULL rows, 0 derived, 54,477 inferred, 483 `''` | 26 min |
| live run | 54,960 rows written, no production impact | 28 min |
| second dry run | 0 NULL rows | 23 min |

### Flags

| Flag | Default | |
|---|---|---|
| `--mode` | `backfill` | `sentinel` selects this mode |
| `--dry-run` | false | count and classify, write nothing to `messages` (the cursor is still recorded) |
| `--slices` | 1024 | equal `hsh` slices, a power of two from 2 to 2^20 |
| `--write-batch` | 100 | rows per UPDATE |
| `--max-slices` | 0 | stop after this many slices in this process; 0 runs to the end |
| `--as-of` | `-30s` | `AS OF SYSTEM TIME` for the reads; empty reads current data. Validated, because it is interpolated |
| `--cursor-key`, `--statement-timeout`, `--yes`, `--sql-dir`, `--dsn` | | as in backfill mode |

`--rehearse` and `--start-hsh`/`--start-userid` are backfill-mode flags and are
refused here.

### In the cluster

`devops/vlab/templates/messages-sentinel-job.yaml`, configured by the
`messagesSentinel` block in `devops/values/<env>.yaml` (defaults and comments in
`devops/vlab/values.yaml`). Both Jobs render from one named template,
`templates/_backfill-job.tpl`, so the sentinel Job connects as `root` for the
same reason the backfill Job does.

The Job is named `gbv-messages-sentinel-<cursorKey>`, and the chart refuses to
render without a key. Each run is therefore its own Job: changing `cursorKey`
and upgrading replaces the previous run's Job instead of failing on an immutable
spec. **The replaced Job is pruned with its pods and their logs, so capture the
summary before the next upgrade.**

### Tests

`sentinel_test.go` covers the pure core: slices tile the signed keyspace with no
gap or overlap, slice index and stored position invert each other, `--as-of`
validation, every JSON cast in the read is guarded, `ResolveAccount` (derived
wins, a single account is inferred, none and two get `''`, `''` is not a
candidate, bad JSON infers), the lookup statement and its rounds, chunking, the UPDATE's re-check and platform rule, and the
progress round trip through the cursor table's rows.

`sentinel_integration_test.go` runs against the real schema: the dry run is the
exact gate and writes nothing; the live run writes derived accounts or `''`
(D4) and a second dry run then reads 0; a user's only account is inferred, `''`
does not count, two accounts are ambiguous (D5); the lookup finds every user
when a slice holds more than one statement's worth; idempotency; full coverage at 2, 16 and
1024 slices; a row filled after the read is not overwritten; an existing
platform is kept; the `AS OF SYSTEM TIME` form runs; a run stopped after five
slices and resumed from the stored progress reaches the same table and totals,
dry and live; a dry run's key refuses a live run; and counts do not disturb a
neighbouring key.

Mutation-checked: removing the UPDATE's `account_id IS NULL` fails two tests,
making the slice upper bound inclusive fails one, and saving progress before a
slice's writes fails two. CI runs the whole package against `make test-db`
(`.github/workflows/backfill-test.yml`), and treats a skipped integration test
as a failure.

## Not done here

`account_id` is still **nullable** until `devops/migrations/gated/39-messages-account-not-null.sql`
is applied. Roughly 55,000 production rows (not the ~3,000 an early sample
suggested) carry no account in any field; the backfill leaves them NULL, which
is the honest answer. `--mode=sentinel` gives each its user's only account
where there is exactly one, and otherwise `''`, the convention `chat_log.pageid`
already uses (migration 26 §4). Migration 39 lives outside the
top-level glob because five test suites still insert NULL `account_id`
(`planning/multi-platform-phase3-execution.md` §2.6).
