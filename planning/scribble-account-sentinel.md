# scribble: `''` instead of NULL for a missing `messages.account_id`

Phase 3.2 step 1 of the multi-platform migration
(`planning/multi-platform-plan.md` Phase 3). Approved 2026-12-03 as decision D6
(`''` plus a log tag) in `planning/multi-platform-phase3-execution.md`, PR #239.

## Why it has to ship first

scribble wrote NULL `account_id` on purpose for an event whose envelope has no
`account_id`. After `ALTER TABLE messages ALTER COLUMN account_id SET NOT NULL`,
one such event fails its whole batch with `23502`, and `scribble.go`'s
`checkError` is a `log.Fatalf`. `scribble-messages` would crash-loop and archive
nothing. This change must be live in vprod before the NOT NULL migration.

## The change

- `Conversation.MessagesAccountID()` (`scribble/account.go`) is the pure
  decision: the account, or `''` with `missing = true`.
- `MessageScribbler.Marshal` logs one line per missing account:
  `ERROR MESSAGES_ACCOUNT_MISSING: ... event=<topic>[<partition>]@<offset> platform="..."`.
  No user id: a WhatsApp user id is a phone number.
- `platform` is unchanged: still NULL when absent.
- Rationale and rejected alternatives: `scribble/README.md`, "Why `''` plus a
  log line for `account_id`".

## Verification before deploy

- Unit tests: the pure decision, the Marshal log line (exactly one, at ERROR,
  with Kafka coordinates, no user id), silence when the account is present.
- The whole scribble suite against CockroachDB v24.1.28 with every migration.
- Then `SET NOT NULL` applied to the same test DB. The new code passes every
  messages test. The old code fails `TestMessageWriterArchivesEvenWithoutIdentity`
  with `23502 null value in column "account_id" violates not-null constraint`,
  which is the crash loop this change prevents.

## Expected production effect

None observable. NULL producers measure zero (§2.1–2.2 of the execution plan),
so the expected `MESSAGES_ACCOUNT_MISSING` count is 0 and no `''` rows should
appear. A non-zero count is a producer regression, see `scribble/README.md`.

## Deploy record

All times UTC, 2026-12-03. PR #242, merged as `c11074ba`. Image
`ghcr.io/vlab-research/scribble:v0.0.35`, built by `release.yml` from tag
`scribble-v0.0.35`. The tag points at the pre-rebase commit `aae1b8e2`, whose
`scribble/` tree is identical to the merged one.

Before each upgrade: a `helm upgrade --dry-run=server` manifest was diffed
against `helm get manifest`, and the values file against `helm get values`. The
only change in both namespaces was the four scribble sink images, `v0.0.34` to
`v0.0.35`. Other agents were deploying Phase 2 flag flips to the same release.
vprod revision 701 (STRICT_EVENT_ENVELOPE) was already live when the diff ran.

| env | helm revision | upgraded | sinks rolled out |
|---|---|---|---|
| vstag | 132 | 15:22:47 | 15:23:05 |
| vprod | 702 | 15:55:01 | 15:55:16 (after the merge) |

Each was then watched for 30 minutes, checking every 5 minutes for: restarts on
the four sinks, kminion consumer lag, `MESSAGES_ACCOUNT_MISSING` lines in every
sink pod's log since the upgrade, and rows landing in `messages`. The rows check
was a bounded read: up to 500 `states` users updated in the last 30 min,
lookup-joined on `messages_userid_account_timestamp_idx`, `AS OF SYSTEM TIME
'-5s'`, with no scan of `messages`.

| | vstag 15:22 → 15:53 | vprod 15:55 → 16:25 |
|---|---|---|
| restarts | 0 on all four sinks | 0 on all four sinks |
| `MESSAGES_ACCOUNT_MISSING` | 0 | 0 |
| error lines in sink logs | 0 | 0 |
| consumer lag | 0 throughout | messages 20–116, states 11–114. It drains every interval and is within the previous 24 h (p90 ≈ 100, max ≈ 128). `states` moves in step and did not change, so this is traffic |
| rows, 30 min window (sampled users) | 0: no traffic | 5,423–6,443 per check, newest within seconds of each check |
| `account_id = ''` / NULL in those rows | — | 0 / 0 |

**Staging could not exercise the write path.** vstag has had no conversation
traffic since 2026-10-29 (`max(states.updated)`). Its soak shows only that the
image starts, joins its consumer groups and stays up. The `''` path itself is
covered by the integration tests, including the run against a NOT NULL schema
(above), and by production writing normally with zero tags.

vprod revision 703 (16:12, another agent) left the scribble images at `v0.0.35`
and did not restart the sinks.

**Next (Phase 3.2):** the sentinel and gate tool (§4.2 of the execution plan).
The NOT NULL migration's gate "step 1 live in vprod ≥ 24 h" is met from
2026-12-04 15:55 UTC.
