'use strict';

/*
 * The number-health read and registration wired to the real credential
 * queries and Graph client, built once and shared by the REST route and the
 * MCP layer.
 */

const { randomInt } = require('crypto');
const { Credential } = require('../../queries');
const { PROVIDER_WEBHOOKS } = require('../../config');
const { d360Client } = require('../../utils/d360');
const { isUniqueViolation } = require('../message-templates/message-templates.service');
const { facebookNumberHealth, facebookRegisterNumber } = require('./whatsapp.facebook');
const { makeNumberHealth, makeRegisterNumber, makeConnectD360 } = require('./whatsapp.service');
const { syncAccountMedia } = require('../media/media.deps');

/*
 * A number's registration PIN is its own credentials row, keyed like the
 * number's whatsapp_business row, so replacing that row's details (token
 * rotation) cannot lose the PIN Meta now expects. Stored as Fly stores the
 * token beside it; see documentation/agent-api.md §6.
 */
const PIN_ENTITY = 'whatsapp_registration_pin';

const pinStore = {
  async get({ email, phoneNumberId }) {
    const row = await Credential.getOne({ email, entity: PIN_ENTITY, key: phoneNumberId });
    return row && row.details && row.details.pin;
  },
  createIfAbsent({ email, phoneNumberId, pin }) {
    return Credential.createIfAbsent({ entity: PIN_ENTITY, key: phoneNumberId, details: { pin }, email });
  },
};

const NUMBER_ENTITY = 'whatsapp_business';

// Writing a number's credentials also starts a media reconcile for it.
async function written(phoneNumberId, details, write) {
  const row = await write;
  if (row) syncAccountMedia({ entity: NUMBER_ENTITY, key: phoneNumberId, details });
  return row;
}

const numberAccounts = {
  getOwn: ({ email, phoneNumberId }) => Credential.getOne({ email, entity: NUMBER_ENTITY, key: phoneNumberId }),
  create: ({ email, phoneNumberId, details }) =>
    written(phoneNumberId, details, Credential.create({ entity: NUMBER_ENTITY, key: phoneNumberId, details, email })),
  update: ({ email, phoneNumberId, details }) =>
    written(phoneNumberId, details, Credential.update({ entity: NUMBER_ENTITY, key: phoneNumberId, details, email })),
};

module.exports = {
  PIN_ENTITY,
  numberHealth: makeNumberHealth({
    listAccounts: Credential.getMessagingAccounts,
    healthClient: facebookNumberHealth,
    d360Client,
  }),
  connectD360: makeConnectD360({
    d360Client,
    accounts: numberAccounts,
    webhook: PROVIDER_WEBHOOKS,
    isUniqueViolation,
  }),
  registerNumber: makeRegisterNumber({
    listAccounts: Credential.getMessagingAccounts,
    healthClient: facebookNumberHealth,
    registerClient: facebookRegisterNumber,
    pinStore,
    randomInt,
  }),
};
