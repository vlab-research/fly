'use strict';
const { Credential } = require('../../queries');
const { TypeformUtil } = require('../../utils');
const { listForms } = require('./typeform.service');
const { log } = require('../../lib/log');


exports.authorize = async (req, res) => {
  try {
    const r = await TypeformUtil.TypeformToken(req.params.code);
    if (!r.access_token) {
      return res.status(500).json(r)
    }

    const {email} = req.user;


    const data = { entity: 'typeform_token', key: TypeformUtil.makeKey(email), details: r, email };

    const cred = await Credential.create(data)
    res.status(201).json(cred);

  } catch (err) {
    log.error({ err: err }, 'typeform request failed');
    res.status(500).send(err);
  }
};

exports.getForm = async (req, res) => {
  try {
    const { email } = req.user;
    const result = await listForms({ email });

    if (!result.ok) return res.status(401).send('Do not have Typeform Token for user');

    res.status(200).send(result.forms);
  } catch (err) {
    log.error({ err: err }, 'typeform request failed');
    res.status(500).send(err);
  }
};
