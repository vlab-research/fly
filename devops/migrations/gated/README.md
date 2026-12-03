# Gated migrations

Migrations that are ready to apply to a cluster but cannot yet join the
top-level `devops/migrations/*.sql`, because the test databases built from that
glob (`make test-db`, every CI suite) would break.

Like `prod/`, this subdirectory is skipped by every bulk runner, which globs
`migrations/*.sql` and does not recurse. Apply a file here by its explicit path,
as its header says.

Each file's header names its gate: the change that moves it to the top level.
Keep the number when it moves.

| file | gate | applied to |
|---|---|---|
| `39-messages-account-not-null.sql` | the Phase 3.1 change that stops five test suites inserting NULL `messages.account_id` (`planning/multi-platform-phase3-execution.md` §2.6) | vstag (2026-12-03). Not vprod |
