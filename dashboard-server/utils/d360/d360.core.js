'use strict';

/*
 * 360dialog's Messaging API, pure parts: request shapes, response
 * normalisation and the webhook configuration we give a number. The HTTP
 * calls are in d360.util.js. Facts and open questions are in
 * planning/360dialog-integration.md ("What we know", "UNVERIFIED").
 */

const crypto = require('crypto');

const DEFAULT_BASE_URL = 'https://waba-v2.360dialog.io';

// The Graph phone-number fields /health_status returns on request. It has every
// field Graph's health read uses except throughput.
const HEALTH_FIELDS = [
  'display_phone_number', 'verified_name', 'quality_rating',
  'messaging_limit_tier', 'name_status', 'status',
];
const UNREPORTED_HEALTH_FIELDS = ['throughput'];

const IDENTITY_FIELDS = ['id', 'platform_type', 'display_phone_number', 'verified_name'];

const WEBHOOK_TOKEN_HEADER = 'X-Vlab-Webhook-Token';

/**
 * One Graph-shaped answer from whatever 360dialog sent. Meta-side failures
 * may come through as Graph's {"error": {code, message}}; 360dialog's own are
 * {"error": "<string>"} (403 adds "code": "insufficient_balance"). A failure
 * with no code of its own carries the HTTP status as its code, the rule
 * message-worker uses for provider errors.
 *
 * @param {number} status - HTTP status
 * @param {*} body - parsed JSON, or null when the body was empty or not JSON
 * @returns {Object|null}
 */
function normaliseResponse(status, body) {
  const ok = status >= 200 && status < 300;
  if (body && body.error && typeof body.error === 'object') return body;
  if (body && typeof body.error === 'string') {
    return { error: { code: body.code || status, message: body.error } };
  }
  if (!ok) return { error: { code: status, message: `360dialog answered HTTP ${status}` } };
  return body;
}

/**
 * Reads the number an API key belongs to from GET /health_status. Fly sends
 * through the Cloud API only, so an on-premise number is refused.
 *
 * @param {Object} body - normaliseResponse's output for IDENTITY_FIELDS
 * @returns {{ ok: true, phoneNumberId, displayPhoneNumber, verifiedName }
 *   | { ok: false, status: number, error: string }}
 */
function parseIdentity(body) {
  const b = body || {};
  if (b.error) {
    const code = b.error.code;
    const status = code === 401 || code === 403 ? 400 : 502;
    return {
      ok: false,
      status,
      error: `360dialog refused this API key${b.error.message ? `: ${b.error.message}` : ''}` +
        `${code ? ` (code ${code})` : ''}`,
    };
  }
  if (!b.id) {
    return { ok: false, status: 502, error: '360dialog did not return the phone number id for this API key' };
  }
  if (b.platform_type !== 'CLOUD_API') {
    return {
      ok: false,
      status: 400,
      error: `The number behind this API key runs on platform_type ${b.platform_type || 'unknown'}; ` +
        'Fly can only send through numbers on CLOUD_API',
    };
  }
  return {
    ok: true,
    phoneNumberId: String(b.id),
    displayPhoneNumber: b.display_phone_number || null,
    verifiedName: b.verified_name || null,
  };
}

/**
 * The credentials details for a 360dialog number. `access_token` is the field
 * message-worker already reads for every provider's key.
 */
function buildAccountDetails(apiKey, identity) {
  return {
    provider: '360dialog',
    access_token: apiKey,
    id: identity.phoneNumberId,
    display_phone_number: identity.displayPhoneNumber,
    verified_name: identity.verifiedName,
  };
}

/**
 * hermes recomputes this token from the same key, so a number needs no
 * per-number secret and hermes needs no database.
 */
function webhookToken(tokenKey, accountId) {
  return crypto.createHmac('sha256', tokenKey).update(accountId).digest('hex');
}

/**
 * The body of POST /v1/configs/webhook for one number.
 *
 * @param {Object} opts
 * @param {string} opts.baseUrl - hermes' public origin
 * @param {string} opts.tokenKey - the Virtual Lab webhook token key
 * @param {string} opts.accountId - the number's phone_number_id
 */
function buildWebhookConfig({ baseUrl, tokenKey, accountId }) {
  return {
    url: `${baseUrl.replace(/\/+$/, '')}/360dialog/${encodeURIComponent(accountId)}`,
    headers: { [WEBHOOK_TOKEN_HEADER]: webhookToken(tokenKey, accountId) },
  };
}

module.exports = {
  DEFAULT_BASE_URL,
  HEALTH_FIELDS,
  UNREPORTED_HEALTH_FIELDS,
  IDENTITY_FIELDS,
  WEBHOOK_TOKEN_HEADER,
  normaliseResponse,
  parseIdentity,
  buildAccountDetails,
  webhookToken,
  buildWebhookConfig,
};
