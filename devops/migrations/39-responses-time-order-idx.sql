/*
 * Migration 39: time-ordered key index on responses, per survey version
 *
 * Design and measurements: planning/cockroachdb-memory-and-topology-plan.md,
 * Part 5, entry "#11 `Response.all` page".
 *
 * WHY. GET /responses and MCP get_responses page a study's answers in
 * (timestamp, userid, question_ref) order with a keyset cursor
 * (dashboard-server/queries/responses/response.queries.js, `_all`). A study
 * spans many survey versions, and the only per-version index,
 * responses_surveyid_userid_timestamp_question_ref_idx, is in user order, so
 * it cannot bound a page by time. With this index, `timestamp >= cursor`
 * becomes a range on each version, and a page reads only the keys after the
 * cursor. Incremental readers (vlab's inference connector) resume near the end,
 * so their pages read little more than the new answers.
 *
 * WHAT. Key columns only, no STORING: the query fetches full rows from the
 * primary key for the page alone. The primary key (userid, timestamp,
 * question_ref, pageid) is implicitly part of the index key.
 *
 * COST. Production responses is ~19M rows, primary ~12.3 GiB. The backfill reads
 * the primary index once (migration 36's states backfill, a similar size, took
 * seconds). Each response insert writes one more small key, and there are about
 * 9,000 a day.
 *
 * ROLLBACK.
 *   DROP INDEX IF EXISTS chatroach.public.responses@responses_surveyid_timestamp_userid_question_ref_idx;
 * The query stays correct without the index; it only reads more.
 */

CREATE INDEX IF NOT EXISTS responses_surveyid_timestamp_userid_question_ref_idx
ON chatroach.public.responses (surveyid, timestamp, userid, question_ref);
