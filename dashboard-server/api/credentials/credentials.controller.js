const { Credential } = require('../../queries');
const { syncAccountMedia } = require('../media/media.deps');
const { withoutSecrets } = require('./credentials.core');
const { log } = require('../../lib/log');

// TODO: create unified error handler to clean this up!
// and make useful error codes

exports.createCredential = async function (req, res) {
  const { email } = req.user;

  try {
    const cred = await Credential.create({ ...req.body, email });
    syncAccountMedia({ entity: req.body.entity, key: req.body.key, details: req.body.details });
    return res.status(201).json(cred);
  } catch (e) {
    log.error({ err: e }, 'credentials request failed');

    if (e.code && e.code === '23505') {
      return res.status(400).json(e);
    }

    if (e.code) {
      return res.status(500).json(e);
    }

    return res.status(500).send(e);
  }
}


exports.updateCredential = async function (req, res) {
  const { email } = req.user;

  try {
    const cred = await Credential.update({ ...req.body, email });
    if (!cred) {
      return res.status(404).json({ 'error': `Could not find credentials to match: ${JSON.stringify(req.body)}` })
    }
    syncAccountMedia({ entity: req.body.entity, key: req.body.key, details: req.body.details });
    return res.status(200).json(cred);
  } catch (e) {
    log.error({ err: e }, 'credentials request failed');
    return res.status(500).send(e);
  }
}

exports.getCredentials = async function (req, res) {
  const { email } = req.user;

  try {
    const creds = await Credential.get({ email });
    return res.status(200).json(creds.map(withoutSecrets));
  } catch (e) {
    log.error({ err: e }, 'credentials request failed');
    return res.status(500).send(e);
  }
}
