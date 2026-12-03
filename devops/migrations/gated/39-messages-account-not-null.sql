/*
 * Migration 39: chatroach.messages.account_id NOT NULL (Phase 3.2).
 *
 * Plan and runbook: planning/multi-platform-phase3-execution.md (§4.2, §5).
 *
 * WHY. Every conversation is identified by (platform, account_id, user_id).
 * The production backfill filled account_id wherever the archived content
 * names an account; the sentinel pass (devops/backfill --mode=sentinel) set
 * the remainder, rows that name no account anywhere, to ''. After both, a
 * NULL account_id can only come from a writer that regressed, and this
 * constraint makes the database refuse it instead of archiving it. It is
 * also Phase 3.1's gate: once this holds, the `OR account_id IS NULL` branch
 * in replybot's chatbase.get() matches nothing and can be removed.
 *
 * WHY IT LIVES IN devops/migrations/gated/. Test databases are built from
 * every .sql file at the top level of devops/migrations, and five suites still
 * insert messages rows with no account_id (listed in the plan, §2.6). This file moves to the top level in
 * the change that rewrites them. Applying it to a cluster does not wait for
 * that move.
 *
 * PRECONDITIONS, all required:
 *   1. scribble writes '' rather than NULL when an event has no account, and
 *      that release has been live for at least 24 h. Under this constraint a
 *      NULL fails scribble's whole batch and it crash-loops.
 *   2. A sentinel dry run with a fresh cursor key reports null_found = 0.
 *   3. No other schema change is running on messages (SHOW JOBS).
 *
 * COST. Not a rewrite: a schema-change job that validates with
 *   SELECT ... FROM messages WHERE NOT (account_id IS NOT NULL) LIMIT 1
 * which plans as a full scan of messages@primary, ~164 GiB on production,
 * comparable to the ~25 min automatic statistics scan. Run it off-peak. While
 * it validates, a NULL insert is already refused.
 *
 * FAILURE IS SAFE. If a NULL row exists, the job fails with SQLSTATE 23502
 * ("validation of column "account_id" NOT NULL failed on row: ...") and the
 * column stays nullable. Run the sentinel pass again and retry.
 *
 * APPLY with kubectl exec, not devops/run-migration.sh, whose client can report
 * failure over SQL that committed:
 *   kubectl --context gke_toixotoixo_europe-west1-b_toixo exec -i -n <ns> \
 *     gbv-cockroachdb-0 -- ./cockroach sql --insecure --database=chatroach \
 *     < devops/migrations/gated/39-messages-account-not-null.sql
 * Then check the schema, not the exit code.
 */

ALTER TABLE chatroach.messages ALTER COLUMN account_id SET NOT NULL;

/*
 * VERIFY:
 *   SHOW CREATE TABLE chatroach.messages;      -- account_id VARCHAR NOT NULL
 *   SELECT job_id, status, description FROM [SHOW JOBS]
 *    WHERE description LIKE 'ALTER TABLE chatroach.public.messages ALTER COL%'
 *    ORDER BY created DESC LIMIT 1;           -- succeeded
 *   kubectl get pods -l app.kubernetes.io/name=scribble    -- restarts flat
 *
 * ROLLBACK (a fast schema-change job; leaves nothing behind):
 *   ALTER TABLE chatroach.messages ALTER COLUMN account_id DROP NOT NULL;
 */
