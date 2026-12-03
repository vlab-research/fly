'use strict';

/*
 * Which API a messaging account is reached through. The provider belongs to
 * the account (credentials.details.provider), not to the platform: a Turn or
 * 360dialog number is still a `whatsapp_business` row. See
 * planning/provider-scaling.md, "Where providers live".
 */

const PROVIDERS = Object.freeze({
  META: 'meta',
  TURN: 'turn',
  D360: '360dialog',
});

const LABELS = {
  [PROVIDERS.META]: 'Meta',
  [PROVIDERS.TURN]: 'Turn',
  [PROVIDERS.D360]: '360dialog',
};

/**
 * Absent or empty means Meta, which is every account that predates the field.
 * Any other value is returned as written, so an unknown provider is never
 * mistaken for Meta; message-worker's ParseProvider reads it the same way.
 *
 * @param {Object} details - a credentials row's details
 * @returns {string}
 */
function accountProvider(details) {
  const raw = (details || {}).provider;
  if (raw === undefined || raw === null || raw === '') return PROVIDERS.META;
  return String(raw);
}

/**
 * The secret the account's API calls are made with. message-worker reads
 * COALESCE(access_token, token), so a row written with either field works in
 * both places.
 *
 * @param {Object} details - a credentials row's details
 * @returns {string|null}
 */
function accountKey(details) {
  const d = details || {};
  return d.access_token || d.token || null;
}

/**
 * Whether a provider name, as accountProvider returns it, is one this server
 * knows. Matching is exact: testdata/provider/provider-spellings.json is the
 * shared contract with message-worker.
 *
 * @param {string} provider
 * @returns {boolean}
 */
function isKnownProvider(provider) {
  return Object.values(PROVIDERS).includes(provider);
}

function providerLabel(provider) {
  return LABELS[provider] || `an unknown provider ("${provider}")`;
}

module.exports = { PROVIDERS, accountProvider, accountKey, isKnownProvider, providerLabel };
