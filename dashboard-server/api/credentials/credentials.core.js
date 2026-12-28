'use strict';

/*
 * The redaction contract for everything the credentials API returns: the name
 * (entity + key) is public, and a details field is returned only when the
 * entity's registry entry declares it public. `secrets` and any entity not
 * listed here return no details at all, so a new entity type is invisible to
 * the API surface until it is registered — fail closed without freezing the
 * loose `secrets` entity, whose whole point is that researchers can store any
 * named value in it.
 */
const CREDENTIAL_REGISTRY = {
  facebook_page: {
    public: ['id', 'name'],
    secret: ['access_token', 'token'],
  },
  whatsapp_business: {
    public: ['id', 'waba_id', 'display_phone_number', 'verified_name', 'provider'],
    secret: ['access_token', 'token'],
  },
  // The whole OAuth response is secret; only the credential's existence is public.
  typeform_token: {
    public: [],
    secret: ['*'],
  },
  reloadly: {
    public: ['id'],
    secret: ['secret'],
  },
};

/*
 * Entities the generic POST/PUT/DELETE /credentials must refuse. `api_token` rows
 * carry the scopes the verifier honours, so a writer that could rewrite them
 * would let a credentials:write key unscope itself; `whatsapp_registration_pin`
 * is write-once by design. Both are written by their own dedicated routes.
 */
const WRITE_FORBIDDEN_ENTITIES = ['api_token', 'whatsapp_registration_pin'];

function withoutSecrets(row) {
  if (!row) return row;

  const entry = CREDENTIAL_REGISTRY[row.entity];
  if (!entry) {
    const { details, ...publicRow } = row;
    return publicRow;
  }

  const details = Object.fromEntries(
    Object.entries(row.details || {}).filter(([field]) => entry.public.includes(field)),
  );
  return { ...row, details };
}

/*
 * An absent or empty secret field in an update means "keep the stored one":
 * the browser never receives a secret, so an edit form can never echo one
 * back. Anything the caller does send overwrites, which is how a secret is
 * replaced. typeform_token is never field-merged — it is replaced wholesale
 * by re-authorizing.
 */
function mergeSecrets(entity, existingDetails, incomingDetails) {
  const secretFields = entity === 'secrets'
    ? ['value']
    : (CREDENTIAL_REGISTRY[entity] || {}).secret;

  if (!secretFields || secretFields.includes('*')) return incomingDetails;

  const merged = { ...incomingDetails };
  for (const field of secretFields) {
    const incoming = merged[field];
    const blank = incoming === undefined || incoming === null || incoming === '';
    if (blank && existingDetails && existingDetails[field] !== undefined) {
      merged[field] = existingDetails[field];
    }
  }
  return merged;
}

/*
 * What the generic credentials writer accepts. The schema stays loose on
 * purpose — typed writes arrive with the credentials management plane — but
 * the forbidden entities and the basics every downstream reader relies on
 * are checked here. A delete names a credential without details, so it is held
 * to validateCredentialName alone.
 */
function validateCredentialName({ entity, key } = {}) {
  if (typeof entity !== 'string' || !entity.trim()) {
    return { ok: false, code: 'invalid_request', message: 'A credential needs an entity.' };
  }
  if (typeof key !== 'string' || !key.trim()) {
    return { ok: false, code: 'invalid_request', message: 'A credential needs a key.' };
  }
  if (WRITE_FORBIDDEN_ENTITIES.includes(entity)) {
    return {
      ok: false,
      code: 'forbidden_entity',
      message: `Credentials of type '${entity}' are managed by their own dedicated route.`,
    };
  }
  return { ok: true };
}

function validateCredentialWrite({ entity, key, details } = {}) {
  const named = validateCredentialName({ entity, key });
  if (!named.ok) return named;
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    return { ok: false, code: 'invalid_request', message: 'A credential needs a details object.' };
  }
  return { ok: true };
}

module.exports = {
  CREDENTIAL_REGISTRY,
  WRITE_FORBIDDEN_ENTITIES,
  withoutSecrets,
  mergeSecrets,
  validateCredentialName,
  validateCredentialWrite,
};
