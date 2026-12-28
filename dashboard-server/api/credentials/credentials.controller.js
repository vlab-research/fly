const { ApiKey, Credential } = require('../../queries');
const { syncAccountMedia } = require('../media/media.deps');
const { isUniqueViolation, isForeignKeyViolation } = require('../../utils/db');
const {
  mergeSecrets, validateCredentialName, validateCredentialWrite, withoutSecrets,
} = require('./credentials.core');
const { actorFor } = require('../auth/auth.core');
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

const internal = (res, message = 'Something went wrong saving the credential.') => res.status(500).json({
  error: { message, code: 'internal' },
});

const notFound = res => res.status(404).json({
  error: { message: 'No such credential for this account.', code: 'not_found' },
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
      return notFound(res);
    }
    syncAccountMedia({ entity, key, details: merged });
    return res.status(200).json(withoutSecrets(cred));
  } catch (e) {
    log.error({ err: e }, 'credentials request failed');
    return internal(res);
  }
};

/*
 * Deletes without checking for dependents: knowing which surveys use a
 * credential is the owner's job (planning/credentials-and-api-keys.md §4).
 * The event is what remains of it. The delete has already happened by then,
 * so a failed event is logged rather than reported as a failed delete.
 */
exports.deleteCredential = async function (req, res) {
  const { email } = req.user;
  const { entity, key } = req.body || {};

  const valid = validateCredentialName({ entity, key });
  if (!valid.ok) return invalid(res, valid.message, valid.code);

  try {
    const removed = await Credential.remove({ entity, key, email });
    if (!removed) return notFound(res);
  } catch (e) {
    log.error({ err: e }, 'credentials request failed');
    if (isForeignKeyViolation(e)) {
      return res.status(409).json({
        error: { message: 'This credential is still used by an ad campaign.', code: 'in_use' },
      });
    }
    return internal(res, 'Something went wrong deleting the credential.');
  }

  try {
    await ApiKey.recordEvent({
      email, entity, objectKey: key, action: 'deleted', actor: actorFor(req),
    });
  } catch (e) {
    log.error({ err: e }, 'credential_events insert failed');
  }
  return res.status(204).end();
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
