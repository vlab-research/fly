'use strict';

const { PROVIDERS, accountProvider, accountKey, providerLabel } = require('../../utils/providers');
const { UNREPORTED_HEALTH_FIELDS: D360_UNREPORTED } = require('../../utils/d360/d360.core');

/**
 * Validates that code exchange input contains required fields.
 *
 * @param {Object} input
 * @param {string|undefined} input.code - OAuth authorization code from FB.login
 * @param {string|undefined} input.phone_number_id - WhatsApp Business Account phone number ID
 * @param {string|undefined} input.waba_id - WhatsApp Business Account id (webhook subscription target)
 * @returns {{ valid: true } | { valid: false, error: string }}
 */
function validateExchangeInput({ code, phone_number_id, waba_id }) {
  if (!code || typeof code !== 'string' || code.trim() === '') {
    return { valid: false, error: 'code is required' };
  }
  if (!phone_number_id || typeof phone_number_id !== 'string' || phone_number_id.trim() === '') {
    return { valid: false, error: 'phone_number_id is required' };
  }
  if (!waba_id || typeof waba_id !== 'string' || waba_id.trim() === '') {
    return { valid: false, error: 'waba_id is required' };
  }
  return { valid: true };
}

/**
 * Parses Facebook's OAuth access_token response.
 *
 * @param {Object} fbResponse - Raw JSON response from Facebook OAuth endpoint
 * @returns {{ ok: true, accessToken: string } | { ok: false, error: Object }}
 */
function parseExchangeResponse(fbResponse) {
  if (!fbResponse) {
    return { ok: false, error: { message: 'Empty response from Facebook' } };
  }
  if (fbResponse.error) {
    return { ok: false, error: fbResponse.error };
  }
  if (!fbResponse.access_token) {
    return { ok: false, error: { message: 'Facebook response missing access_token' } };
  }
  return { ok: true, accessToken: fbResponse.access_token };
}

/**
 * Parses Facebook's WABA subscribed_apps response.
 * Success shape is { success: true }.
 *
 * @param {Object} fbResponse - Raw JSON response from POST /{waba_id}/subscribed_apps
 * @returns {{ ok: true } | { ok: false, error: Object }}
 */
function parseSubscribeResponse(fbResponse) {
  if (!fbResponse) {
    return { ok: false, error: { message: 'Empty response from Facebook' } };
  }
  if (fbResponse.error) {
    return { ok: false, error: fbResponse.error };
  }
  if (fbResponse.success !== true) {
    return { ok: false, error: { message: 'WABA webhook subscription did not report success' } };
  }
  return { ok: true };
}

// Meta's phone-number fields for the number's sending health. health_status
// is returned as Meta sends it: its entities' errors and additional_info are
// the notes the WhatsApp Manager shows, and they hold no credential.
const HEALTH_FIELDS = [
  'display_phone_number', 'verified_name', 'quality_rating', 'health_status',
  'messaging_limit_tier', 'throughput', 'name_status', 'status',
];

/**
 * `?phone_number_id=` as Express parses it: absent, one value, a repeated
 * parameter (an array) or a comma-separated list.
 *
 * @returns {string[]}
 */
function parsePhoneNumberIds(query) {
  if (query === undefined) return [];
  return [].concat(query).flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);
}

/**
 * Picks the caller's WhatsApp numbers to read. `requested` empty means all of
 * them; an id the caller does not own is refused with the ids they do own.
 *
 * @param {Array<{entity, key, details}>} rows - the caller's newest messaging credentials
 * @param {string[]} requested - phone_number_ids, possibly empty
 * @returns {{ ok: true, numbers: Array<{ id, accessToken }> } | { ok: false, error: string, known: string[] }}
 */
function selectNumbers(rows, requested) {
  const owned = rows.filter(r => r.entity === 'whatsapp_business');
  const known = owned.map(r => r.key);
  const missing = requested.filter(id => !known.includes(id));
  if (missing.length) {
    return {
      ok: false,
      error: `No WhatsApp number connected to your account with phone_number_id ${missing.join(', ')}`,
      known,
    };
  }
  const chosen = requested.length ? owned.filter(r => requested.includes(r.key)) : owned;
  return {
    ok: true,
    numbers: chosen.map(r => ({
      id: r.key,
      accessToken: accountKey(r.details),
      provider: accountProvider(r.details),
    })),
  };
}

// Meta's health error for a number that passed OTP verification but was never
// registered with the Cloud API; every send fails until it is.
const NOT_REGISTERED_ERROR = 141000;

const NOT_REGISTERED_HINT =
  'Error 141000: this number is not registered with the WhatsApp Cloud API. Register it with ' +
  'the register_whatsapp_number MCP tool or POST /api/v1/whatsapp/register.';

function hasNotRegisteredError(healthStatus) {
  const entities = (healthStatus && Array.isArray(healthStatus.entities)) ? healthStatus.entities : [];
  return entities.some(e => Array.isArray(e.errors) && e.errors.some(err => err.error_code === NOT_REGISTERED_ERROR));
}

const D360_NOT_REGISTERED_HINT =
  'Error 141000: this number is not registered with the WhatsApp Cloud API. 360dialog registers ' +
  'its numbers during onboarding, so finish the number\'s setup in the 360dialog Hub.';

// Fields a provider's health read does not have, listed so a null there reads
// as "not reported" rather than as Meta's answer.
const UNREPORTED_FIELDS = {
  [PROVIDERS.META]: [],
  [PROVIDERS.D360]: D360_UNREPORTED,
};

function bodyError(body, provider) {
  if (!body) return { code: null, message: `Empty response from ${providerLabel(provider)}` };
  if (!body.error) return null;
  if (typeof body.error === 'string') return { code: null, message: body.error };
  return { code: body.error.code || null, message: body.error.message || null };
}

/**
 * Shapes one number's health read, from Graph or a provider that answers in
 * Graph's fields. Every field is named, so nothing added later passes through
 * unseen; an error is kept per number so one broken credential does not hide
 * the others.
 *
 * @param {string} phoneNumberId
 * @param {Object} body - the JSON for HEALTH_FIELDS
 * @param {string} [provider] - accountProvider's value; Meta when omitted
 */
function shapeNumberHealth(phoneNumberId, body, provider = PROVIDERS.META) {
  const b = body || {};
  const pick = k => (b[k] === undefined ? null : b[k]);
  const notRegistered = hasNotRegisteredError(b.health_status);
  return {
    phone_number_id: phoneNumberId,
    provider,
    ...Object.fromEntries(HEALTH_FIELDS.map(k => [k, pick(k)])),
    unreported_fields: UNREPORTED_FIELDS[provider] || [],
    hint: !notRegistered ? null : provider === PROVIDERS.D360 ? D360_NOT_REGISTERED_HINT : NOT_REGISTERED_HINT,
    error: bodyError(body, provider),
  };
}

/**
 * The health record for a number whose provider has no health read we can
 * make. It says why rather than calling Meta with a credential Meta did not
 * issue.
 */
function unsupportedNumberHealth(phoneNumberId, provider) {
  const why = provider === PROVIDERS.TURN
    ? 'Turn has no health API, so Fly cannot read this number\'s health; check it in Turn'
    : `This number is connected through ${providerLabel(provider)}, which Fly cannot read health from`;
  return {
    ...shapeNumberHealth(phoneNumberId, {}, provider),
    unreported_fields: [...HEALTH_FIELDS],
    error: { code: null, message: why },
  };
}

/**
 * Why a number cannot be registered with the Cloud API from Fly, or null when
 * it can. Only Meta-direct numbers are registered by us: a provider registers
 * the numbers it serves, with its own credentials.
 */
function registrationUnsupported(phoneNumberId, provider) {
  if (provider === PROVIDERS.META) return null;
  if (provider === PROVIDERS.D360) {
    return `phone_number_id ${phoneNumberId} is connected through 360dialog, which registers the number ` +
      'itself during onboarding; Fly does not register it with Meta. Check it with get_whatsapp_health ' +
      'and finish any setup in the 360dialog Hub.';
  }
  if (provider === PROVIDERS.TURN) {
    return `phone_number_id ${phoneNumberId} is connected through Turn, which registers the number itself; ` +
      'Fly does not register Turn numbers with Meta.';
  }
  return `phone_number_id ${phoneNumberId} is connected through ${providerLabel(provider)}; ` +
    'Fly registers only numbers connected directly to Meta.';
}

/**
 * Whether a number needs POST /{id}/register. A CONNECTED number without the
 * 141000 error is left alone: Meta rate-limits registration per number, and
 * re-registering a live number buys nothing. An unreadable health answer
 * decides nothing, because the token that failed it would fail registration too.
 *
 * @param {Object} health - shapeNumberHealth's output
 */
function registrationNeeded(health) {
  if (health.error) return false;
  return health.status !== 'CONNECTED' || hasNotRegisteredError(health.health_status);
}

/**
 * A six-digit two-step verification PIN, leading zeros kept.
 *
 * @param {Function} randomInt - (min, max) => integer in [min, max); crypto.randomInt in production
 */
function generatePin(randomInt) {
  return String(randomInt(0, 1000000)).padStart(6, '0');
}

/**
 * Parses Meta's answer to POST /{phone_number_id}/register, whose success
 * shape is { success: true }. The PIN is scrubbed from Meta's message in case
 * it is ever echoed back.
 *
 * @returns {{ ok: true } | { ok: false, error: { code, message } }}
 */
function parseRegisterResponse(fbResponse, pin) {
  if (fbResponse && fbResponse.success === true) return { ok: true };
  const e = (fbResponse && fbResponse.error) || {};
  const message = e.message
    || (fbResponse ? 'Registration did not report success' : 'Empty response from Facebook');
  return {
    ok: false,
    error: { code: e.code || null, message: pin ? message.split(pin).join('REDACTED') : message },
  };
}

module.exports = {
  validateExchangeInput,
  parseExchangeResponse,
  parseSubscribeResponse,
  HEALTH_FIELDS,
  parsePhoneNumberIds,
  selectNumbers,
  shapeNumberHealth,
  unsupportedNumberHealth,
  registrationUnsupported,
  hasNotRegisteredError,
  registrationNeeded,
  generatePin,
  parseRegisterResponse,
};
