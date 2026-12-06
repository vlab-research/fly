'use strict';

/*
 * Which API a messaging account is reached through. The provider belongs to
 * the account (credentials.details.provider), not to the platform: a Turn or
 * 360dialog number is still a `whatsapp_business` row. See
 * documentation/turn-whatsapp.md, "The account".
 */

const PROVIDERS = Object.freeze({
  META: 'meta',
  TURN: 'turn',
  D360: '360dialog',
});

/*
 * What Fly can do with a number on each provider. Callers look a provider up
 * here rather than branching on its name, so a new provider is one entry.
 *
 *   health    which health reader answers for it ('graph', 'd360'), or null
 *   templates which template API manages its templates ('graph', 'd360'), or null
 *   flyRegistersNumbers  whether Fly registers its numbers with the Cloud API;
 *             a partner provider registers its own numbers
 *   unreportedHealthFields  health fields its reader does not return
 *   healthNote / notRegisteredHint / registrationNote  operator advice
 */
const CAPABILITIES = Object.freeze({
  [PROVIDERS.META]: {
    label: 'Meta',
    health: 'graph',
    templates: 'graph',
    flyRegistersNumbers: true,
    unreportedHealthFields: [],
  },
  [PROVIDERS.D360]: {
    label: '360dialog',
    health: 'd360',
    templates: 'd360',
    flyRegistersNumbers: false,
    unreportedHealthFields: ['throughput'],
    notRegisteredHint: 'Error 141000: this number is not registered with the WhatsApp Cloud API. 360dialog registers ' +
      'its numbers during onboarding, so finish the number\'s setup in the 360dialog Hub.',
    registrationNote: 'which registers the number itself during onboarding; Fly does not register it with Meta. ' +
      'Check it with get_whatsapp_health and finish any setup in the 360dialog Hub.',
  },
  [PROVIDERS.TURN]: {
    label: 'Turn',
    health: null,
    templates: null,
    flyRegistersNumbers: false,
    unreportedHealthFields: [],
    healthNote: 'Turn has no health API, so Fly cannot read this number\'s health; check it in Turn',
    registrationNote: 'which registers the number itself; Fly does not register Turn numbers with Meta.',
  },
});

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
  return isKnownProvider(provider) ? CAPABILITIES[provider].label : `an unknown provider ("${provider}")`;
}

/**
 * The provider's CAPABILITIES entry. An unknown provider can do nothing, so
 * no call is ever made with its credential.
 *
 * @param {string} provider - accountProvider's value
 */
function providerCapabilities(provider) {
  if (isKnownProvider(provider)) return CAPABILITIES[provider];
  return {
    label: providerLabel(provider),
    health: null,
    templates: null,
    flyRegistersNumbers: false,
    unreportedHealthFields: [],
  };
}

module.exports = {
  PROVIDERS, CAPABILITIES, accountProvider, accountKey, isKnownProvider, providerLabel, providerCapabilities,
};
