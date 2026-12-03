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

(filled in below as it happens)
