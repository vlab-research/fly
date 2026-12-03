'use strict';

/*
 * A messaging account's credential (Meta page or system-user token, Turn
 * token, 360dialog API key) is used only server side, so GET /credentials
 * leaves it out. Other entities keep their details: the Reloadly and Secrets
 * forms read their stored values back to edit them.
 */
const SECRET_FIELDS = {
  facebook_page: ['access_token', 'token'],
  whatsapp_business: ['access_token', 'token'],
};

function withoutSecrets(row) {
  const secrets = SECRET_FIELDS[row && row.entity];
  if (!secrets || !row.details) return row;
  const details = Object.fromEntries(Object.entries(row.details).filter(([k]) => !secrets.includes(k)));
  return { ...row, details };
}

module.exports = { withoutSecrets };
