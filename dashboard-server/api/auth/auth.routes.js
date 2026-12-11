const router = require('express').Router();
const authMiddleware = require('../../middleware/auth');
const { ApiKey } = require('../../queries');
const { log } = require('../../lib/log');
const { generateApiKey } = require('../../utils').AuthUtil;
const {
  API_KEY_TTL_MS,
  apiKeyCacheKey,
  apiKeyToken,
  canGrantScopes,
  validateApiKeyScopes,
} = require('./auth.core');

/*
 * API key management, v2 (plan §1.4 / §3 Phase 1). Everything a key can do to
 * a key lives here; there is no other writer of api_keys rows.
 *
 * Every mutation emits a credential_events row. The insert runs before the
 * response but is logged-not-fatal: the mutation has already landed, and
 * failing the request afterwards would tell the caller a key was not created
 * that in fact was — for a mint or a rotate, that destroys the only view of
 * the secret.
 */
async function recordEvent({ email, objectKey, action, actor }) {
  try {
    await ApiKey.recordEvent({ email, entity: 'api_key', objectKey, action, actor });
  } catch (e) {
    log.error({ err: e }, 'credential_events insert failed');
  }
}

/*
 * Actor attribution (plan §1.6 invariant 4): a human in the browser is
 * 'dashboard', a key acting for its owner is 'api:<public_id>'.
 */
function actorFor(req) {
  return req.apiKey ? `api:${req.apiKey.publicId}` : 'dashboard';
}

function invalid(res, message, code) {
  return res.status(400).json({ error: { message, code } });
}

function notFound(res) {
  return res.status(404).json({ error: { message: 'No API key with that id', code: 'not_found' } });
}

/*
 * The pre-mutation read shared by PATCH and rotate: 404 for a key that does
 * not exist (or is someone else's — the same answer, so the response never
 * confirms another account's id), and 400 for a revoked one. Revoked is
 * history, not a parked key: everything but revoke refuses it. An EXPIRED
 * key is mutable — rotating it re-arms the same row for another 365 days.
 */
async function mutableKeyOrResponse(req, res) {
  const key = await ApiKey.getByOwner({ email: req.user.email, publicId: req.params.public_id });
  if (!key) {
    notFound(res);
    return null;
  }
  if (key.revoked_at) {
    invalid(res, 'This key was revoked. Create a new key instead.', 'key_revoked');
    return null;
  }
  return key;
}

async function listApiKeys(req, res) {
  const keys = await ApiKey.listByOwner({ email: req.user.email });
  return res.status(200).json({ keys });
}

async function createApiKey(req, res) {
  const { email } = req.user;
  const { name, scopes: requested } = req.body || {};

  if (!name || typeof name !== 'string') {
    return invalid(res, 'You must provide a name for the API key', 'invalid_request');
  }

  const validated = validateApiKeyScopes(requested);
  if (!validated.ok) {
    return res.status(400).json({ error: { message: validated.error, code: 'invalid_scopes' } });
  }

  // Attenuation: a key may only mint a key no more powerful than itself.
  // req.apiScopes is what the middleware actually authorized this request
  // with. A browser (Auth0) caller has none set and is unrestricted.
  const callerScopes = req.apiScopes !== undefined ? req.apiScopes : null;
  if (!canGrantScopes(callerScopes, validated.scopes)) {
    return res.status(403).json({
      error: { message: 'You cannot grant scopes beyond those of the key you are using', code: 'scope_escalation' },
    });
  }

  const { publicId, token, secretHash } = generateApiKey();
  const expiresAt = new Date(Date.now() + API_KEY_TTL_MS);

  let key;
  try {
    key = await ApiKey.create({
      email,
      publicId,
      secretHash,
      name,
      scopes: validated.scopes,
      expiresAt,
      createdVia: actorFor(req),
    });
  } catch (e) {
    log.error({ err: e }, 'api-keys request failed');
    if (e.code === '23505' && e.constraint === 'unique_active_key_name_per_user') {
      return invalid(res, `A key named "${name}" already exists. Revoke it first or choose another name.`, 'duplicate');
    }
    // Any other uniqueness hit is the generated public id: a bug, not user
    // input — fail loud rather than retrying over it.
    return res.status(500).json({ error: { message: 'Could not create the API key', code: 'internal' } });
  }

  await recordEvent({ email, objectKey: publicId, action: 'created', actor: actorFor(req) });

  // The secret's only appearance: shown once, stored as its hash.
  return res.status(201).json(Object.assign({}, key, { token }));
}

async function updateApiKey(req, res) {
  const { email } = req.user;
  const { name, scopes } = req.body || {};

  if (name === undefined && scopes === undefined) {
    return invalid(res, 'Provide a new name and/or new (narrower) scopes', 'invalid_request');
  }
  if (name !== undefined && (!name || typeof name !== 'string')) {
    return invalid(res, 'The key name must be a non-empty string', 'invalid_request');
  }

  const key = await mutableKeyOrResponse(req, res);
  if (!key) return;

  let newScopes = key.scopes;
  if (scopes !== undefined) {
    const validated = validateApiKeyScopes(scopes);
    if (!validated.ok) {
      return res.status(400).json({ error: { message: validated.error, code: 'invalid_scopes' } });
    }
    // Scopes narrow in place, never widen: every requested scope must be
    // granted by the scopes already on the row.
    if (!canGrantScopes(key.scopes, validated.scopes)) {
      return res.status(403).json({
        error: { message: 'Scopes can only be narrowed, not widened', code: 'scope_escalation' },
      });
    }
    newScopes = validated.scopes;
  }

  try {
    const updated = await ApiKey.update({
      email,
      publicId: key.public_id,
      name: name !== undefined ? name : key.name,
      scopes: newScopes,
    });
    if (!updated) return notFound(res); // revoked between the read and the write

    await recordEvent({ email, objectKey: key.public_id, action: 'updated', actor: actorFor(req) });
    // Narrowing must reach the verifier at once on this replica: without the
    // eviction, a key already in the wild keeps its old scopes until the
    // cache TTL expires.
    authMiddleware.forgetCredential(apiKeyCacheKey(key.public_id));
    return res.status(200).json(updated);
  } catch (e) {
    log.error({ err: e }, 'api-keys request failed');
    if (e.code === '23505' && e.constraint === 'unique_active_key_name_per_user') {
      return invalid(res, `A key named "${name}" already exists. Revoke it first or choose another name.`, 'duplicate');
    }
    return res.status(500).json({ error: { message: 'Could not update the API key', code: 'internal' } });
  }
}

async function rotateApiKey(req, res) {
  const { email } = req.user;

  const key = await mutableKeyOrResponse(req, res);
  if (!key) return;

  // Rotate: a brand-new secret on the same row — public_id, name and scopes
  // stay — and a fresh 365 days. No grace period on the old secret: it dies
  // the moment this replica evicts it, and everywhere within the cache TTL.
  const { secret, secretHash } = generateApiKey();
  const expiresAt = new Date(Date.now() + API_KEY_TTL_MS);

  const rotated = await ApiKey.rotate({ email, publicId: key.public_id, secretHash, expiresAt });
  if (!rotated) return notFound(res); // revoked between the read and the write

  await recordEvent({ email, objectKey: key.public_id, action: 'rotated', actor: actorFor(req) });
  authMiddleware.forgetCredential(apiKeyCacheKey(key.public_id));

  return res.status(200).json(Object.assign({}, rotated, { token: apiKeyToken(key.public_id, secret) }));
}

async function revokeApiKey(req, res) {
  const { email } = req.user;
  const publicId = req.params.public_id;

  const revoked = await ApiKey.revoke({ email, publicId, revokedAt: new Date() });
  if (!revoked) {
    // Missing, someone else's, or already revoked. Idempotent for the last
    // one: revoking again changes nothing and says so with the same 200.
    const key = await ApiKey.getByOwner({ email, publicId });
    if (!key) return notFound(res);
    return res.status(200).json({ public_id: publicId, revoked: true });
  }

  await recordEvent({ email, objectKey: publicId, action: 'revoked', actor: actorFor(req) });
  authMiddleware.forgetCredential(apiKeyCacheKey(publicId));

  return res.status(200).json({ public_id: publicId, revoked: true });
}

router.get('/api-keys', listApiKeys);
router.post('/api-keys', createApiKey);
router.patch('/api-keys/:public_id', updateApiKey);
router.post('/api-keys/:public_id/rotate', rotateApiKey);
router.delete('/api-keys/:public_id', revokeApiKey);

module.exports = router;
