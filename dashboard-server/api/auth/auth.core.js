'use strict';

/*
 * Functional core of API-key authentication.
 *
 * PURE ONLY. No database, no network, no `Date.now()` — every function that
 * needs the clock takes `now`. The shells are `middleware/auth.js`
 * (verification) and `api/auth/auth.routes.js` (minting and management).
 *
 * THE MODEL
 *
 * A researcher API key is an opaque token `fly_<public_id>_<secret>`. The
 * secret is stored only as SHA-256; validity is POSITIVE — a key is live iff
 * its api_keys row exists, is unrevoked and unexpired. The public id is the
 * handle the UI shows and that every management route addresses; it is not
 * secret. Scopes live on the row and nowhere else, so narrowing a key takes
 * effect without reissuing it.
 *
 * THREE KINDS OF TOKEN reach the verifier, told apart by shape:
 *
 *   1. Auth0 RS256 — the dashboard SPA's token, verified against Auth0's
 *      JWKS. Unscoped: always full access for the account it names.
 *   2. `fly_` opaque keys — the API-key path this core exists for.
 *   3. HS256 against the shared server secret — INTERNAL SERVICE JWTs only
 *      (replybot signs `{}`, hermes `{iat, exp}`). No lookup, no scopes:
 *      unrestricted.
 *
 * Kind 3 is why `exp` is not required of HS256 tokens and why an absent
 * scopes claim means unrestricted rather than "no permissions". Researcher
 * keys no longer live in that space: every JWT the retired /auth/api-token
 * routes minted carried a jti, the token-name claim or the scopes claim, and
 * `isFormerApiKey` refuses those by shape — their rows are gone (migration 46
 * deleted every api_token row), so honouring one would be honouring a dead
 * credential. Splitting the shared secret itself is deliberately deferred to
 * Phase 3: the secret is deployed to replybot, hermes and the dashboard, so
 * separating them is a cross-service deploy-coordination problem, not a code
 * change.
 */

const crypto = require('crypto');

// Namespaced claim names from the retired JWT-key format. Nothing mints them
// any more; the verifier reads them only to refuse tokens that carry them.
// The namespace keeps them from colliding with Auth0's own claims.
const NAME_CLAIM = 'https://vlab.digital/token-name';
const SCOPES_CLAIM = 'https://vlab.digital/scopes';

// One lifetime for every key, fixed (plan §4, decided 2026-12-06): long
// enough that a year-long study never rotates mid-flight, short enough that
// a leaked key is dead within a year by construction.
const API_KEY_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/*
 * How long an api_keys-row lookup is cached in-process. Revocation therefore
 * takes effect within this window, per replica — eviction on revoke is local
 * and other replicas wait out the TTL. Short enough that a leaked key is dead
 * in well under a minute; long enough that a busy agent is not one DB
 * round-trip per request.
 */
const API_KEY_CACHE_TTL_MS = 30 * 1000;

const API_KEY_PREFIX = 'fly_';
// 43 base62 chars carry ~256 bits — the entropy of the 32 random bytes the
// plan specifies — and fixed lengths let one regex parse every token.
const PUBLIC_ID_LENGTH = 8;
const SECRET_LENGTH = 43;

const ANY = '*';
const READ = 'read';
const WRITE = 'write';
const READ_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/*
 * Top-level /api/v1 path segment -> scope resource.
 *
 * `responses` is deliberately NOT folded into `surveys`: survey definitions are
 * the researcher's own configuration, responses are respondent data. A key that
 * reads study structure without reading people's answers is the distinction
 * worth being able to express.
 *
 * A segment absent from this map has no scope, and a scoped token is DENIED on
 * it (fail closed). New routes must be added here to be reachable by scoped
 * keys; unscoped keys and internal services are unaffected.
 */
const ROUTE_RESOURCES = {
  surveys: 'surveys',
  /*
   * Typeform is where survey content is authored, so it belongs to `surveys`
   * rather than to `credentials`: a survey key must be able to GET
   * /typeform/form to check a formid before registering it, which is the step
   * that catches a bad id before it becomes a silently broken survey. It reads
   * and spends only the caller's own typeform_token, which stays unreadable
   * through /credentials.
   */
  typeform: 'surveys',
  responses: 'responses',
  exports: 'exports',
  media: 'media',
  credentials: 'credentials',
  facebook: 'credentials',
  whatsapp: 'credentials',
  'message-templates': 'templates',
  tickets: 'tickets',
  users: 'users',
  platform: 'platform',
  // Key management. Never implicitly granted: a scoped key that could mint an
  // unscoped one is not scoped at all.
  auth: 'auth',
};

/*
 * Paths whose authorization this layer cannot decide, and must hand downstream.
 *
 * /mcp is a JSON-RPC tunnel: one POST reaches every tool and the tool name is
 * in the BODY, so no path-based map can see what is being asked for. Giving it
 * its own `mcp:*` resource was worse than useless — a `surveys:read` key could
 * not call list_surveys, while an `mcp:write` key could call every tool there
 * is. That is the opposite of scoping.
 *
 * So this layer lets any authenticated caller through. The MCP router refuses
 * every caller without a scope list (anything but a fly_ key), and the
 * dispatcher enforces the real scope per tool (TOOL_SCOPES in
 * api/mcp/mcp.tools.js) from the scopes this middleware leaves on
 * req.apiScopes. That check is NOT optional: it is the only scope enforcement
 * /mcp gets.
 */
const DELEGATED_RESOURCES = ['mcp'];

function isDelegatedPath(path) {
  const segment = String(path || '').split('?')[0].split('/').filter(Boolean)[0];
  return DELEGATED_RESOURCES.includes(segment);
}

const RESOURCES = Array.from(new Set(Object.values(ROUTE_RESOURCES)));
const ACTIONS = [READ, WRITE, ANY];

function parseScope(scope) {
  const [resource, action] = String(scope).split(':');
  return { resource, action };
}

function isKnownScope(scope) {
  if (scope === ANY) return true;
  const { resource, action } = parseScope(scope);
  return RESOURCES.includes(resource) && ACTIONS.includes(action);
}

/*
 * Does holding `granted` satisfy a need for `required`?
 *
 * `write` implies `read` on the same resource: every write route in this
 * codebase reads its own object back, and a key that can edit a survey but not
 * see it is not a permission anyone means to hand out.
 */
function scopeGrants(granted, required) {
  if (granted === ANY) return true;
  if (required === ANY) return false;

  const g = parseScope(granted);
  const r = parseScope(required);
  if (g.resource !== r.resource) return false;
  if (g.action === ANY) return true;
  if (r.action === ANY) return false;
  return g.action === r.action || (g.action === WRITE && r.action === READ);
}

function actionForMethod(method) {
  return READ_METHODS.includes(String(method || '').toUpperCase()) ? READ : WRITE;
}

/*
 * The scope a request needs, or null when the path maps to no known resource.
 * `path` is the URL as seen inside the middleware mounted on /api/v1, so it has
 * already been stripped of that prefix.
 */
function requiredScope(method, path) {
  // Strips a query string so this is correct whether it is handed req.path or
  // req.url — the difference is invisible until a scoped key hits a 403.
  const segment = String(path || '').split('?')[0].split('/').filter(Boolean)[0];
  const resource = segment && ROUTE_RESOURCES[segment];
  if (!resource) return null;
  return `${resource}:${actionForMethod(method)}`;
}

/*
 * null   -> unrestricted (internal service JWTs; Auth0 callers, which never
 *           reach the code that sets this)
 * array  -> restricted to exactly these, even when empty
 *
 * Anything that is neither absent nor a recognisable scope list becomes `[]`,
 * which denies everything, rather than falling back to unrestricted.
 */
function normalizeScopes(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.split(/\s+/).filter(Boolean);
  if (Array.isArray(value)) return value.map(String);
  return [];
}

function isAuthorized(scopes, method, path) {
  if (scopes === null || scopes === undefined) return true;
  // `*` means exactly what an absent claim means, including on routes that
  // ROUTE_RESOURCES does not know about yet.
  if (scopes.includes(ANY)) return true;

  // Deferred to the handler, which can see the tool name. An empty scope list
  // still reaches the dispatcher and is denied by every tool there.
  if (isDelegatedPath(path)) return true;

  const required = requiredScope(method, path);
  if (!required) return false;
  return scopes.some(granted => scopeGrants(granted, required));
}

/*
 * Attenuation: a key may only mint a key no more powerful than itself.
 *
 * `callerScopes === null` is an unscoped caller (Auth0, internal services)
 * and can grant anything. A `requested` of null is the same thing on the
 * other side — "no scopes" is a request for FULL ACCESS, not for nothing, so
 * it is checked as `*`. Reading it as an empty list instead would let any
 * scoped key mint an unscoped one and make the whole scheme decorative.
 *
 * The same test answers "is this a narrowing?" for PATCH: new scopes must
 * every one be granted by the scopes already on the row.
 */
function canGrantScopes(callerScopes, requested) {
  if (callerScopes === null || callerScopes === undefined) return true;
  const wanted = requested === null || requested === undefined ? [ANY] : requested;
  return wanted.every(r => callerScopes.some(granted => scopeGrants(granted, r)));
}

/*
 * Validate a scopes list supplied at mint time. Unknown scopes are rejected
 * rather than ignored: `surveys:reed` that silently denied every request would
 * be indistinguishable from a broken key.
 */
function validateScopes(requested) {
  if (requested === null || requested === undefined) return { ok: true, scopes: null };

  const scopes = normalizeScopes(requested);
  if (!Array.isArray(requested) && typeof requested !== 'string') {
    return { ok: false, error: 'scopes must be an array of strings' };
  }
  if (!scopes.length) return { ok: false, error: 'scopes must not be empty' };

  const unknown = scopes.filter(s => !isKnownScope(s));
  if (unknown.length) {
    return {
      ok: false,
      error: `unknown scope(s): ${unknown.join(', ')}. Valid resources: ${RESOURCES.join(', ')}; valid actions: ${ACTIONS.join(', ')}`,
    };
  }
  return { ok: true, scopes: Array.from(new Set(scopes)) };
}

/*
 * v2 mint validation: scopes are REQUIRED. "Full access" is the explicit,
 * badged choice ["*"], never the absence of a list (plan §1.4) — an absent
 * list used to mean unrestricted, which is exactly the H1 hole v2 closes.
 */
function validateApiKeyScopes(requested) {
  if (requested === null || requested === undefined) {
    return { ok: false, error: 'scopes are required — for full access, request ["*"] explicitly' };
  }
  // The v2 surface takes an array, full stop: the space-delimited string was
  // an artifact of the retired JWT scopes claim.
  if (!Array.isArray(requested)) {
    return { ok: false, error: 'scopes must be an array of strings' };
  }
  return validateScopes(requested);
}

/*
 * Token grammar: fly_ + 8 base62 public id + "_" + 43 base62 secret. Parsing
 * is strict — anything else is not ours to interpret, and the verifier
 * answers it with the same 401 as an unknown id so the response is not an
 * oracle on which ids exist.
 */
const API_KEY_RE = new RegExp(
  `^${API_KEY_PREFIX}([A-Za-z0-9]{${PUBLIC_ID_LENGTH}})_([A-Za-z0-9]{${SECRET_LENGTH}})$`,
);

function parseApiKey(token) {
  const match = API_KEY_RE.exec(String(token || ''));
  return match ? { publicId: match[1], secret: match[2] } : null;
}

/*
 * The token a key's owner presents: the ROW's public id plus the current
 * secret. Mint and rotate both build it from the row's own id — the id
 * generateApiKey draws is for new rows only, and a rotate that returned a
 * token under a fresh id would mint a token that verifies against nothing.
 */
function apiKeyToken(publicId, secret) {
  return `${API_KEY_PREFIX}${publicId}_${secret}`;
}

/*
 * SHA-256 is the whole storage story: the secret is 256-bit random, so there
 * is no offline brute-force to slow down and no slow hash is needed.
 */
function hashSecret(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest();
}

/*
 * Constant-time compare of the presented secret's hash against the stored
 * one. timingSafeEqual throws on unequal lengths, so a stored hash that is
 * not a SHA-256-length buffer (a corrupted row) is a non-match, not a crash.
 */
function secretsMatch(presentedHash, storedHash) {
  if (!Buffer.isBuffer(storedHash) || storedHash.length !== presentedHash.length) return false;
  return crypto.timingSafeEqual(presentedHash, storedHash);
}

/*
 * The cache value for a public id: the row fields the verifier re-checks on
 * every request. expiresAt and revokedAt ride along so those checks run
 * against the clock each time — a key expires exactly at expires_at, and a
 * revocation lands at eviction time locally and within the TTL elsewhere,
 * rather than whenever a lookup happened to re-run.
 */
function apiKeyCacheValue(row) {
  return row ? {
    secretHash: row.secret_hash,
    scopes: row.scopes,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    email: row.email,
  } : null;
}

function keyStatus(value, now) {
  if (value.revokedAt) return 'revoked';
  if (now >= new Date(value.expiresAt).getTime()) return 'expired';
  return 'ok';
}

/*
 * Cache keys, derived here so the verifier that fills the cache and the
 * routes that evict from it cannot disagree about a key's identity.
 */
function apiKeyCacheKey(publicId) {
  return `apikey:${publicId}`;
}

/*
 * The retired JWT-key detector. Every researcher key the old /auth/api-token
 * routes minted carried a jti, the token-name claim or the scopes claim;
 * their rows are gone, so any of these on an HS256 token is a dead
 * credential. Internal service JWTs ({} / {iat, exp}) and the email-only
 * test convention carry none of them.
 */
function isFormerApiKey(claims) {
  return Boolean(claims && (claims.jti || claims[NAME_CLAIM] || claims[SCOPES_CLAIM]));
}

const EMAIL_UNVERIFIED = 'email_unverified';
const EMAIL_UNVERIFIED_MESSAGE =
  'Verify your email address to use Fly: open the link in the verification email we sent you, then sign in again.';

// Strictly the boolean true: a missing claim or a string is not a verified email.
function isEmailVerified(claims) {
  return Boolean(claims) && claims.email_verified === true;
}

/*
 * Bounded TTL cache. Stateful but IO-free and clock-injected, so its expiry and
 * eviction behaviour is asserted by passing `now` rather than by sleeping.
 *
 * `get` returns `undefined` for a miss and the stored value otherwise, so a
 * cached `null` (public id known not to exist) is distinguishable from a miss.
 * Negative caching is the point: an attacker replaying random public ids must
 * not turn into one database read per request.
 */
function makeTtlCache({ ttlMs, maxEntries = 5000 }) {
  const entries = new Map();

  return {
    get(key, now) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (now >= entry.expiresAt) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value, now) {
      // Map iterates in insertion order, so the first key is the oldest write.
      if (!entries.has(key) && entries.size >= maxEntries) {
        entries.delete(entries.keys().next().value);
      }
      entries.set(key, { value, expiresAt: now + ttlMs });
    },
    delete(key) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}

module.exports = {
  NAME_CLAIM,
  SCOPES_CLAIM,
  API_KEY_PREFIX,
  PUBLIC_ID_LENGTH,
  SECRET_LENGTH,
  API_KEY_TTL_MS,
  API_KEY_CACHE_TTL_MS,
  ROUTE_RESOURCES,
  DELEGATED_RESOURCES,
  isDelegatedPath,
  RESOURCES,
  ACTIONS,
  actionForMethod,
  requiredScope,
  scopeGrants,
  normalizeScopes,
  isAuthorized,
  canGrantScopes,
  validateScopes,
  validateApiKeyScopes,
  parseApiKey,
  apiKeyToken,
  hashSecret,
  secretsMatch,
  apiKeyCacheValue,
  keyStatus,
  apiKeyCacheKey,
  isFormerApiKey,
  EMAIL_UNVERIFIED,
  EMAIL_UNVERIFIED_MESSAGE,
  isEmailVerified,
  makeTtlCache,
};
