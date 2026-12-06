'use strict';

const router = require('express').Router();
const { makeHandlers } = require('./whatsapp.controller');
const { facebookExchangeCode, facebookSubscribeWaba } = require('./whatsapp.facebook');
const { numberHealth, registerNumber, connectD360 } = require('./whatsapp.deps');

// Wire real IO dependencies into the controller
const handlers = makeHandlers({
  facebookClient: facebookExchangeCode,
  subscribeClient: facebookSubscribeWaba,
  numberHealth,
  registerNumber,
  connectD360,
});

router.post('/exchange-code', handlers.exchangeCode);
router.get('/health', handlers.getNumberHealth);
router.post('/register', handlers.postRegisterNumber);
router.post('/360dialog/connect', handlers.postConnectD360);

module.exports = router;
