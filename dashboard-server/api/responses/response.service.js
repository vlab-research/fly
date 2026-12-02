'use strict';

/*
 * Response reads, req-free, shared by GET /responses and the MCP get_responses
 * tool. Cursor paging is the query's own: every row carries an opaque `token`
 * encoding (timestamp, userid, question_ref), and passing the last row's token
 * as `after` fetches the next page. The token is stable, so a caller can stop
 * and resume later.
 */

const { Response } = require('../../queries');

/*
 * Response data is paginated with cursor tokens. Ownership is enforced inside
 * the query: it joins on the caller's email and survey_name. For nonexistent
 * surveys or users, the query returns an empty page, not an error.
 */
async function getResponses({ email, survey_name, after = null, pageSize = 25 }) {
  const { responses } = await Response.all(email, survey_name, after, pageSize);
  return { responses };
}

module.exports = { getResponses };
