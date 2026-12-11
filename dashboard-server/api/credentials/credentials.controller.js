const { Credential } = require('../../queries');
const { syncAccountMedia } = require('../media/media.deps');
const { isUniqueViolation } = require('../../utils/db');
const { mergeSecrets, validateCredentialWrite, withoutSecrets } = require('./credentials.core');
const { log } = require('../../lib/log');

// Secret material crosses this API exactly once, on the write that stores it:
// every response — including create and update — goes through withoutSecrets,
// and no error ever echoes the request body or a driver error.
const invalid = (res, message, code) => res.status(400).json({ error: { message, code } });

const duplicate = res => res.status(400).json({
  error: {
    message: 'A credential of this type with that key already exists. If it is yours, use its update link; otherwise choose another.',
    code: 'duplicate',
  },
});

const internal = res => res.status(500).json({
  error: { message: 'Something went wrong saving the credential.', code: 'internal' },
});

exports.createCredential = async function (req, res) {
  const { email } = req.user;
  const { entity, key, details } = req.body || {};

  const valid = validateCredentialWrite({ entity, key, details });
  if (!valid.ok) return invalid(res, valid.message, valid.code);

  try {
    const cred = await Credential.create({ entity, key, details, email });
    syncAccountMedia({ entity, key, details });
    return res.status(201).json(withoutSecrets(cred));
  } catch (e) {
    log.error({ err: e }, 'credentials request failed');
    if (isUniqueViolation(e)) return duplicate(res);
    return internal(res);
  }
};

exports.updateCredential = async function (req, res) {
  const { email } = req.user;
  const { entity, key, details } = req.body || {};

  const valid = validateCredentialWrite({ entity, key, details });
  if (!valid.ok) return invalid(res, valid.message, valid.code);

  try {
    const existing = await Credential.getOne({ email, entity, key });
    const merged = mergeSecrets(entity, existing && existing.details, details);
    const cred = await Credential.update({ entity, key, details: merged, email });
    if (!cred) {
      return res.status(404).json({
        error: { message: 'No such credential for this account.', code: 'not_found' },
      });
    }
    syncAccountMedia({ entity, key, details: merged });
    return res.status(200).json(withoutSecrets(cred));
  } catch (e) {
    log.error({ err: e }, 'credentials request failed');
    return internal(res);
  }
};

exports.getCredentials = async function (req, res) {
  const { email } = req.user;

  try {
    const creds = await Credential.get({ email });
    return res.status(200).json(creds.map(withoutSecrets));
  } catch (e) {
    log.error({ err: e }, 'credentials request failed');
    return internal(res);
  }
};
