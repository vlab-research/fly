'use strict';

const token = require('./token');

const {
  ClientCursorStream,
  cursorResult,
} = require('@vlab-research/client-cursor-stream');


// `ad_id` is projected out of the `metadata` JSONB rather than left buried in
// the blob: it is the key researchers join vlab's (network, ad_id) -> stratum
// mapping on, so it belongs in the curated column list next to `pageid`, the
// same way `clusterid` is promoted out of metadata at the schema level
// (devops/migrations/01-init.sql). Done as a query-level projection, not a
// STORED computed column — it needs no migration, works retroactively on every
// existing row, and avoids a backfill on a very large production table.
//
// Adding it does not disturb the pagination cursors: `_all` encodes its token
// from (timestamp, userid, question_ref) and `responsesQuery` builds its cursor
// from (userid, timestamp, question_ref). Neither the ORDER BY tuple nor the
// WHERE tuple changes, and `ad_id` collides with no cursor key.

// A study spans many survey versions and no index can merge them into one
// time-ordered stream, so a page sorts every candidate key. The plain
// `timestamp >= $3` bound is what keeps that cheap: CockroachDB turns it into
// a range on responses_surveyid_timestamp_userid_question_ref_idx (migration
// 39) for each version, so a page reads only the keys after the cursor. It
// cannot use the tuple comparison for that. Full rows are fetched for the page
// alone. Incremental readers such as vlab's inference connector resume near
// the end, so their pages stay small.
async function _all(email, surveyName, timestamp, userid, ref, pageSize, pool) {
  const query = `
    WITH survey_versions AS (
      SELECT s.id
      FROM surveys s
      JOIN users u ON s.userid = u.id
      WHERE u.email = $1
      AND s.survey_name = $2
    ),
    page_keys AS (
      SELECT r.userid, r.timestamp, r.question_ref, r.pageid
      FROM survey_versions v
      JOIN responses r ON r.surveyid = v.id
      WHERE r.timestamp >= $3
      AND (r.timestamp, r.userid, r.question_ref) > ($3, $4, $5)
      ORDER BY r.timestamp, r.userid, r.question_ref
      LIMIT $6
    )
    SELECT r.parent_surveyid,
      r.parent_shortcode,
      r.surveyid,
      s.shortcode,
      r.flowid,
      r.userid,
      r.question_ref,
      r.question_idx,
      r.question_text,
      r.response,
      r.timestamp::string,
      r.metadata,
      r.metadata->>'ad_id' AS ad_id,
      r.pageid,
      r.translated_response
    FROM page_keys k
    JOIN responses r
      ON r.userid = k.userid
      AND r.timestamp = k.timestamp
      AND r.question_ref = k.question_ref
      AND r.pageid = k.pageid
    LEFT JOIN surveys s ON s.id = r.surveyid
    ORDER BY r.timestamp, r.userid, r.question_ref
    LIMIT $6
  `;

  const { rows } = await pool.query(query, [
    email,
    surveyName,
    timestamp,
    userid,
    ref,
    pageSize,
  ]);

  return rows;
}

async function all(email, surveyName, after = null, pageSize = 25) {
  var [timestamp, userid, ref] =
    after !== null
      ? token.decoded(after)
      : '1970-01-01 00:00:00+00:00,,'.split(',');

  let responses = await _all(
    email,
    surveyName,
    timestamp,
    userid,
    ref,
    pageSize,
    this,
  );

  responses = responses.map(r => (
    {
      ...r,
      timestamp: new Date(r.timestamp).toISOString(),
      token: token.encoded([r.timestamp, r.userid, r.question_ref])
    }
  ))

  return { responses };
}


// TODO: remove question_text and push to another download? save space.
async function responsesQuery(pool, email, name, time, lim) {
  // TODO: put back in the clause: AS OF SYSTEM TIME $3
  // was removed because cockroach was freakin out and not working mysteriously
  // probably will be fine after upgrade.

  const query = `SELECT parent_surveyid,
                        parent_shortcode,
                        surveyid,
                        flowid,
                        responses.userid,
                        question_ref,
                        question_idx,
                        question_text,
                        response,
                        timestamp::string,
                        responses.metadata,
                        responses.metadata->>'ad_id' AS ad_id,
                        pageid,
                        translated_response
                 FROM responses
                 LEFT JOIN surveys ON responses.surveyid = surveys.id
                 LEFT JOIN users ON surveys.userid = users.id
                 WHERE users.email = $1
                 AND surveys.survey_name = $2
                 AND (responses.userid, timestamp, question_ref) > ($3, $4, $5)
                 ORDER BY (responses.userid, timestamp, question_ref)
                 LIMIT 100000`;

  const res = await pool.query(query, [email, name, ...lim]);
  const fin = res.rows.slice(-1)[0];

  if (!fin) return cursorResult(null, null);

  // function to extract limit from single row
  return cursorResult(res.rows, [
    fin['userid'],
    fin['timestamp'],
    fin['question_ref'],
  ]);
}

async function formResponses(email, survey) {
  const fn = (lim, time) => responsesQuery(this, email, survey, time, lim);
  const stream = new ClientCursorStream(fn, ['', new Date('1970-01-01'), '']);
  return stream;
}

async function formData(email, survey) {
  // Adds "version" following same logic as per dashboard.
  // TODO: clean this up, there is duplicated logic with surveys
  // controller -- make surveys controller get by survey_name instead
  // of all surveys? hrm...
  const query = `WITH t AS (
                   SELECT surveys.*, row_number() OVER (partition BY shortcode ORDER BY created) AS version
                   FROM surveys
                   LEFT JOIN users ON surveys.userid = users.id
                   WHERE users.email = $1
                   AND survey_name = $2
                 )
                 SELECT id as surveyid,
                        shortcode,
                        survey_name,
                        version,
                        created::string as survey_created,
                        metadata
                 FROM t
                 ORDER BY shortcode, created`;

  const { rows } = await this.query(query, [email, survey]);
  return rows;
}

module.exports = {
  name: 'Response',
  _all,
  queries: pool => ({
    all: all.bind(pool),
    formResponses: formResponses.bind(pool),
    formData: formData.bind(pool),
  }),
};
