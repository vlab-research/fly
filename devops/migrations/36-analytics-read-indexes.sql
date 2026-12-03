/*
 * Migration 36: narrow and partial indexes for the monitoring and dashboard
 * reads that churn the block cache.
 *
 * Background, measurements and per-query reasoning:
 * planning/cockroachdb-memory-and-topology-plan.md, Part 5.
 *
 * WHY. The top bytes-read statements on production (statement_statistics, 24h
 * to 2026-12-01) are not missing a key. They reach rows through an index that
 * stores too little, then fetch the row from a primary index that stores far
 * too much. Every table here has one column family, so fetching any column
 * from primary reads the whole row:
 *   - surveys rows average ~60 KB (form, messages, form_json). Resolving a
 *     survey_name for a (shortcode, account) pair goes through primary or
 *     through surveys_shortcode_userid_created_idx, which stores the form.
 *     The sql_exporter payment_waiting metric full-scans surveys@primary
 *     every minute: ~390 MB per run, ~480 GiB a day.
 *   - states rows carry state_json (1.7-3 KB). states_current_state_updated_idx
 *     stores nothing, so every per-minute health metric index-joins to primary
 *     for current_form, error_tag, platform and so on.
 *   - export_status has no index on status, so four exporter threads full-scan
 *     it twice every five seconds (~136k scans a day).
 *
 * WHAT. Six indexes, none of which stores state_json across the whole table:
 *   1. surveys (shortcode, userid, created DESC) STORING (survey_name)
 *        survey_name label lookup in every sql_exporter collector and the
 *        dashboard's per-row survey resolution (SCOPE_SQL).
 *   2. surveys (userid, created DESC) STORING (the survey-list columns)
 *        dashboard-server Survey.retrieve, which runs on every health poll.
 *   3. states (current_state, updated) STORING (small computed columns)
 *        replaces states_current_state_updated_idx: same key, so the same
 *        spans, with the columns the health metrics read. The old index is
 *        made NOT VISIBLE below and dropped by a later migration.
 *   4. states (updated) STORING (current_form, platform, state_json),
 *        partial: only respondents parked on a payment wait (~1,700 rows).
 *        sql_exporter payment_waiting and Dean's Payments sweep.
 *   5. export_status (updated) STORING (id) WHERE status = 'Requested'
 *        exporter claim_job's candidate SELECT.
 *   6. export_status (locked_at) WHERE status is an in-flight one
 *        exporter claim_job's stale-lock UPDATE. Indexes 5 and 6 hold only
 *        rows waiting for or being worked on by a worker, usually none.
 *
 * WRITE COST. Index 3 is a replacement, and `updated` changes on every states
 * write, so that entry is already rewritten each time; the stored columns add
 * ~60 bytes to it. Index 4 is written only for rows inside its predicate.
 * Every other states write pays one predicate evaluation and nothing else.
 * surveys and export_status are written a handful of times a day.
 *
 * DISK. Estimated from production column widths: index 3 ~180 MB (the index
 * it replaces is 109 MB), index 4 ~5 MB, indexes 1, 2, 5 and 6 under 2 MB
 * together. All fit in one range each at migration 35's 512 MiB.
 *
 * BUILD IMPACT. Each states index backfill reads the whole primary
 * (states is ~11-12 GiB, ~1.2M rows), so this file scans states twice.
 * surveys (~5,800 rows, ~350 MB) and export_status (~820 rows) build in
 * seconds. Apply after migration 35's range merges have settled, outside a
 * traffic peak, and with zero under-replicated ranges. A backfill pauses if
 * any store has under 5% free disk.
 *
 * Every statement is idempotent; the file can be re-run after a partial
 * failure.
 *
 * ROLLBACK, instant and without a rebuild:
 *   ALTER INDEX chatroach.public.states@states_current_state_updated_idx VISIBLE;
 * then drop any new index with DROP INDEX IF EXISTS chatroach.public.<table>@<name>;
 *
 * APPLY with kubectl exec, not devops/run-migration.sh, whose client can report
 * failure over SQL that committed:
 *   kubectl exec -i -n <ns> gbv-cockroachdb-0 -- ./cockroach sql --insecure \
 *     --database=chatroach < devops/migrations/36-analytics-read-indexes.sql
 */

CREATE INDEX IF NOT EXISTS surveys_shortcode_userid_created_name_idx
  ON chatroach.public.surveys (shortcode, userid, created DESC)
  STORING (survey_name);

CREATE INDEX IF NOT EXISTS surveys_userid_created_idx
  ON chatroach.public.surveys (userid, created DESC)
  STORING (shortcode, title, survey_name, metadata, translation_conf, formid);

CREATE INDEX IF NOT EXISTS states_current_state_updated_covering_idx
  ON chatroach.public.states (current_state, updated)
  STORING (current_form, form_start_time, error_tag, fb_error_code,
           stuck_on_question, timeout_date, platform, ad_id);

-- The predicate must stay textually identical to the payment-wait filter in
-- sql_exporter's payment_health and Dean's Payments query; the optimizer only
-- uses a partial index when the query's WHERE implies its predicate.
CREATE INDEX IF NOT EXISTS states_payment_wait_idx
  ON chatroach.public.states (updated)
  STORING (current_form, platform, state_json)
  WHERE current_state = 'WAIT_EXTERNAL_EVENT'
    AND state_json->'wait'->>'type' = 'external'
    AND state_json->'wait'->'value'->>'type' LIKE 'payment:%';

-- Both partial predicates match claim_job's WHERE clauses exactly. A plain
-- (status) index does not help the UPDATE: v24.1 builds no spans from a
-- NOT IN over strings, and full-scans instead.
CREATE INDEX IF NOT EXISTS export_status_requested_idx
  ON chatroach.public.export_status (updated)
  STORING (id)
  WHERE status = 'Requested';

CREATE INDEX IF NOT EXISTS export_status_in_flight_idx
  ON chatroach.public.export_status (locked_at)
  WHERE status NOT IN ('Requested', 'Finished', 'Failed');

-- Retire the index the covering one replaces only once the replacement is
-- public: SHOW INDEXES omits an index whose backfill has not finished.
SELECT crdb_internal.force_error('XXUUU',
  'states_current_state_updated_covering_idx is not public yet; wait for its job, then re-run')
WHERE NOT EXISTS (
  SELECT 1 FROM [SHOW INDEXES FROM chatroach.public.states]
  WHERE index_name = 'states_current_state_updated_covering_idx');

ALTER INDEX chatroach.public.states@states_current_state_updated_idx NOT VISIBLE;

/*
 * VERIFY right after:
 *   SELECT index_name, visible FROM [SHOW INDEXES FROM chatroach.public.states]
 *    WHERE seq_in_index = 1 AND index_name LIKE 'states_current_state_updated%'
 *       OR index_name = 'states_payment_wait_idx';
 *   SELECT job_id, status, description FROM [SHOW JOBS]
 *    WHERE job_type = 'NEW SCHEMA CHANGE' ORDER BY created DESC LIMIT 10;
 *   Then EXPLAIN the five sql_exporter states queries and the payment_waiting
 *   query (devops/sql-exporter/templates/configmap.yaml): states must read
 *   states_current_state_updated_covering_idx or states_payment_wait_idx with
 *   no index join to states@primary, and surveys must read
 *   surveys_shortcode_userid_created_name_idx, never surveys@primary FULL SCAN.
 *
 * VERIFY after a day (the payoff), the statement_statistics query in Part 5
 * of the memory plan: payment_waiting should fall from ~390 MB to under 1 MB
 * read per run, survey_recent_states from ~100 MB to ~1-2 MB, and the two
 * export_status statements from 820 rows read to 0.
 *
 * FOLLOW-UP after a clean soak (one week): a new migration that runs
 *   DROP INDEX IF EXISTS chatroach.public.states@states_current_state_updated_idx;
 */
