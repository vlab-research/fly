'use strict';

const {
  validateExchangeInput,
  parseExchangeResponse,
  parseSubscribeResponse,
  parsePhoneNumberIds,
} = require('./whatsapp.core');
const { log, providerErrFields } = require('../../lib/log');

/**
 * Factory that creates handler functions with injected IO dependencies.
 *
 * @param {Object} deps
 * @param {Function} deps.facebookClient - async (code) => fbResponseBody
 * @param {Function} deps.subscribeClient - async (wabaId, accessToken) => fbResponseBody
 * @param {Function} deps.numberHealth - whatsapp.service#makeNumberHealth's function
 * @param {Function} deps.registerNumber - whatsapp.service#makeRegisterNumber's function
 * @param {Function} deps.connectD360 - whatsapp.service#makeConnectD360's function
 * @returns {Object} - Express handler functions
 */
function makeHandlers({ facebookClient, subscribeClient, numberHealth, registerNumber, connectD360 }) {

  async function exchangeCode(req, res) {
    const { code, phone_number_id, waba_id } = req.body;

    // 1. Validate inputs (pure)
    const validation = validateExchangeInput({ code, phone_number_id, waba_id });
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    try {
      // 2. Exchange code for access token (IO)
      const fbResponseBody = await facebookClient(code);

      // 3. Parse Facebook response (pure)
      const parsed = parseExchangeResponse(fbResponseBody);
      if (!parsed.ok) {
        log.error(providerErrFields(parsed.error), 'facebook oauth exchange failed');
        return res.status(400).json({ error: parsed.error });
      }

      // 4. Subscribe our app to the WABA's webhooks (IO). Fail loudly:
      // a credential without a webhook subscription receives no inbound
      // messages, which is a silently-broken integration.
      const subscribeBody = await subscribeClient(waba_id, parsed.accessToken);
      const subscribed = parseSubscribeResponse(subscribeBody);
      if (!subscribed.ok) {
        log.error(providerErrFields(subscribed.error), 'waba subscribe failed');
        return res.status(502).json({ error: subscribed.error });
      }

      // 5. Return access token and phone_number_id (both needed by frontend)
      return res.status(200).json({
        access_token: parsed.accessToken,
        phone_number_id,
      });
    } catch (e) {
      log.error({ err: e }, 'whatsapp request failed');
      return res.status(500).json({ error: e.message || 'Internal server error' });
    }
  }

  async function getNumberHealth(req, res) {
    try {
      const result = await numberHealth({
        email: req.user.email,
        phoneNumberIds: parsePhoneNumberIds(req.query.phone_number_id),
      });
      if (!result.ok) return res.status(404).json({ error: result.error, known: result.known });
      return res.status(200).json({ numbers: result.numbers });
    } catch (e) {
      log.error({ err: e }, 'whatsapp request failed');
      return res.status(500).json({ error: e.message || 'Internal server error' });
    }
  }

  // 200 when the number is registered (now or already); 502 when Meta refused
  // the registration or the health read, with the number's health either way;
  // 409 when a provider, not Fly, registers the number.
  async function postRegisterNumber(req, res) {
    const phoneNumberId = req.body && req.body.phone_number_id;
    if (!phoneNumberId || typeof phoneNumberId !== 'string' || phoneNumberId.trim() === '') {
      return res.status(400).json({ error: 'phone_number_id is required' });
    }
    try {
      const result = await registerNumber({ email: req.user.email, phoneNumberId: phoneNumberId.trim() });
      if (!result.ok && result.unsupported) return res.status(409).json({ error: result.error });
      if (!result.ok) return res.status(404).json({ error: result.error, known: result.known });
      const { registration, registration_error, number } = result;
      const status = registration_error ? 502 : 200;
      return res.status(status).json({ registration, registration_error, number });
    } catch (e) {
      log.error({ err: e }, 'whatsapp request failed');
      return res.status(500).json({ error: e.message || 'Internal server error' });
    }
  }

  async function postConnectD360(req, res) {
    try {
      const result = await connectD360({ email: req.user.email, apiKey: req.body && req.body.api_key });
      if (!result.ok) return res.status(result.status).json({ error: result.error, account: result.account });
      return res.status(result.status).json(result.account);
    } catch (e) {
      log.error({ err: e }, '360dialog connect failed');
      return res.status(500).json({ error: 'Internal server error' });
    }
  }

  return { exchangeCode, getNumberHealth, postRegisterNumber, postConnectD360 };
}

module.exports = { makeHandlers };
