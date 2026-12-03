'use strict';

const { PROVIDERS, accountProvider, providerLabel, providerCapabilities } = require('../../utils/providers');
const {
  HEALTH_FIELDS: D360_HEALTH_FIELDS,
  IDENTITY_FIELDS: D360_IDENTITY_FIELDS,
  parseIdentity,
  buildAccountDetails,
  buildWebhookConfig,
} = require('../../utils/d360/d360.core');
const {
  selectNumbers,
  shapeNumberHealth,
  unsupportedNumberHealth,
  registrationUnsupported,
  registrationNeeded,
  generatePin,
  parseRegisterResponse,
} = require('./whatsapp.core');

/**
 * One number's health, read from the API its provider offers. A provider with
 * no health read gets a record that says so; nothing is sent to Meta with a
 * credential Meta did not issue.
 */
function makeReadHealth({ healthClient, d360Client }) {
  const readers = {
    graph: (id, accessToken) => healthClient(id, accessToken),
    d360: (id, apiKey) => d360Client.healthStatus(apiKey, D360_HEALTH_FIELDS),
  };
  return async function readHealth({ id, accessToken, provider }) {
    const { health, label } = providerCapabilities(provider);
    if (!health) return unsupportedNumberHealth(id, provider);
    if (!accessToken && provider !== PROVIDERS.META) {
      return { ...shapeNumberHealth(id, {}, provider), error: { code: null, message: `No ${label} API key is stored for this number` } };
    }
    return shapeNumberHealth(id, await readers[health](id, accessToken), provider);
  };
}

/**
 * Live sending health of the caller's WhatsApp numbers, shared by the REST
 * route and the MCP tool. The access token is used here and never returned.
 *
 * @param {Object} deps
 * @param {Function} deps.listAccounts - async ({ email }) => messaging credential rows
 * @param {Function} deps.healthClient - async (phoneNumberId, accessToken) => Graph JSON
 * @param {Object} deps.d360Client - utils/d360's client, for 360dialog numbers
 * @returns {Function} async ({ email, phoneNumberIds }) =>
 *   { ok: true, numbers } | { ok: false, error, known }
 */
function makeNumberHealth({ listAccounts, healthClient, d360Client }) {
  const readHealth = makeReadHealth({ healthClient, d360Client });
  return async function numberHealth({ email, phoneNumberIds = [] }) {
    const selected = selectNumbers(await listAccounts({ email }), phoneNumberIds);
    if (!selected.ok) return selected;
    const numbers = await Promise.all(selected.numbers.map(readHealth));
    return { ok: true, numbers };
  };
}

/**
 * Registers one of the caller's WhatsApp numbers with the Cloud API, shared by
 * the REST route and the MCP tool. Safe to repeat: a number already CONNECTED
 * is not registered again, and the PIN is created once and reused. Neither the
 * PIN nor the token is returned or logged.
 *
 * @param {Object} deps
 * @param {Function} deps.listAccounts - async ({ email }) => messaging credential rows
 * @param {Function} deps.healthClient - async (phoneNumberId, accessToken) => Graph JSON
 * @param {Function} deps.registerClient - async (phoneNumberId, pin, accessToken) => Graph JSON
 * @param {Object} deps.pinStore - { get({ email, phoneNumberId }) => pin | undefined,
 *   createIfAbsent({ email, phoneNumberId, pin }) }
 * @param {Function} deps.randomInt - crypto.randomInt
 * @returns {Function} async ({ email, phoneNumberId }) =>
 *   { ok: true, registration, registration_error, number }
 *   | { ok: false, error, known } (not the caller's number)
 *   | { ok: false, error, unsupported: true } (a provider registers it, not Fly)
 */
function makeRegisterNumber({ listAccounts, healthClient, registerClient, pinStore, randomInt }) {
  async function readHealth(id, accessToken) {
    return shapeNumberHealth(id, await healthClient(id, accessToken));
  }

  // The insert is a no-op when a PIN already exists, so of two concurrent
  // first registrations both end up using whichever PIN was stored first.
  async function pinFor(email, phoneNumberId) {
    const existing = await pinStore.get({ email, phoneNumberId });
    if (existing) return existing;
    await pinStore.createIfAbsent({ email, phoneNumberId, pin: generatePin(randomInt) });
    const stored = await pinStore.get({ email, phoneNumberId });
    if (!stored) throw new Error(`No registration PIN could be stored for phone_number_id ${phoneNumberId}`);
    return stored;
  }

  return async function registerNumber({ email, phoneNumberId }) {
    const selected = selectNumbers(await listAccounts({ email }), [phoneNumberId]);
    if (!selected.ok) return selected;
    const [{ id, accessToken, provider }] = selected.numbers;
    const unsupported = registrationUnsupported(id, provider);
    if (unsupported) return { ok: false, unsupported: true, error: unsupported };

    const before = await readHealth(id, accessToken);
    if (before.error) {
      return { ok: true, registration: 'health_unreadable', registration_error: before.error, number: before };
    }
    if (!registrationNeeded(before)) {
      return { ok: true, registration: 'already_registered', registration_error: null, number: before };
    }

    const pin = await pinFor(email, id);
    const registered = parseRegisterResponse(await registerClient(id, pin, accessToken), pin);
    const after = await readHealth(id, accessToken);
    return registered.ok
      ? { ok: true, registration: 'registered', registration_error: null, number: after }
      : { ok: true, registration: 'failed', registration_error: registered.error, number: after };
  };
}

/**
 * Connects a WhatsApp number through 360dialog from the API key its owner
 * generated (route A, planning/360dialog-integration.md): learn the number
 * from the key, store the key on the caller's credentials row, and point the
 * number's webhook at hermes with its derived token. Safe to repeat, which is
 * also how a key is rotated or a failed webhook step retried. The key is never
 * returned or logged.
 *
 * @param {Object} deps
 * @param {Object} deps.d360Client - utils/d360's client
 * @param {Object} deps.accounts - { getOwn({ email, phoneNumberId }), create({ email, phoneNumberId, details }),
 *   update({ email, phoneNumberId, details }) } over whatsapp_business credentials
 * @param {Object} deps.webhook - { baseUrl, tokenKey }
 * @param {Function} deps.isUniqueViolation - (err) => boolean
 * @returns {Function} async ({ email, apiKey }) =>
 *   { ok: true, status, account } | { ok: false, status, error, account? }
 */
function makeConnectD360({ d360Client, accounts, webhook, isUniqueViolation }) {
  const failure = (status, error, extra) => ({ ok: false, status, error, ...extra });

  return async function connectD360({ email, apiKey }) {
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!key) return failure(400, 'api_key is required');
    if (!webhook.baseUrl || !webhook.tokenKey) {
      return failure(503, 'Connecting 360dialog numbers is not configured on this server');
    }

    const identity = parseIdentity(await d360Client.healthStatus(key, D360_IDENTITY_FIELDS));
    if (!identity.ok) return failure(identity.status, identity.error);
    const phoneNumberId = identity.phoneNumberId;

    const existing = await accounts.getOwn({ email, phoneNumberId });
    const existingProvider = existing && accountProvider(existing.details);
    if (existing && existingProvider !== PROVIDERS.D360) {
      return failure(409, `phone_number_id ${phoneNumberId} is already connected through ` +
        `${providerLabel(existingProvider)}. Moving a live number to 360dialog follows the provider-move ` +
        'runbook; ask Virtual Lab to do it.');
    }

    const details = { ...(existing ? existing.details : {}), ...buildAccountDetails(key, identity) };
    try {
      if (existing) await accounts.update({ email, phoneNumberId, details });
      else await accounts.create({ email, phoneNumberId, details });
    } catch (e) {
      if (isUniqueViolation(e)) {
        return failure(409, `phone_number_id ${phoneNumberId} is already connected to another Fly account`);
      }
      throw e;
    }

    const hook = buildWebhookConfig({ baseUrl: webhook.baseUrl, tokenKey: webhook.tokenKey, accountId: phoneNumberId });
    const account = {
      phone_number_id: phoneNumberId,
      display_phone_number: identity.displayPhoneNumber,
      verified_name: identity.verifiedName,
      provider: PROVIDERS.D360,
      webhook_url: hook.url,
    };
    const answer = await d360Client.setWebhook(key, hook);
    if (answer && answer.error) {
      return failure(502, `The number is connected, but 360dialog refused its webhook: ` +
        `${answer.error.message || 'no reason given'}. Participants' messages will not reach Fly until ` +
        'it is set; submit the API key again to retry.', { account });
    }
    return { ok: true, status: existing ? 200 : 201, account };
  };
}

module.exports = { makeNumberHealth, makeRegisterNumber, makeConnectD360 };
