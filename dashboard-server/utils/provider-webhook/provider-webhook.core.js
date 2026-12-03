'use strict';

const crypto = require('crypto');

/*
 * The partner-webhook contract shared with hermes, for every partner provider
 * (/turn, /360dialog): the provider presents webhookToken(key, account_id) in
 * this header or in the URL path. See documentation/360dialog-whatsapp.md.
 */
const WEBHOOK_TOKEN_HEADER = 'X-Vlab-Webhook-Token';

/**
 * hermes recomputes this token from the same key, so a number needs no
 * per-number secret and hermes needs no database.
 */
function webhookToken(tokenKey, accountId) {
  return crypto.createHmac('sha256', tokenKey).update(accountId).digest('hex');
}

module.exports = { WEBHOOK_TOKEN_HEADER, webhookToken };
