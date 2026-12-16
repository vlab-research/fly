const jwt = require('express-jwt');

const config = require('../config');
const { ApiKey } = require('../queries');
const { log } = require('../lib/log');
const {
  API_KEY_CACHE_TTL_MS,
  API_KEY_PREFIX,
  apiKeyCacheKey,
  apiKeyCacheValue,
  EMAIL_UNVERIFIED,
  EMAIL_UNVERIFIED_MESSAGE,
  hashSecret,
  isAuthorized,
  isEmailVerified,
  isFormerApiKey,
  keyStatus,
  makeTtlCache,
  parseApiKey,
  requiredScope,
  secretsMatch,
} = require('../api/auth/auth.core');

/*
 * cache key -> row snapshot for a live key, or null for one that is gone.
 * Both outcomes are cached: without negative caching, replaying random public
 * ids is one database read per request.
 *
 * Eviction on revoke/rotate is process-local, so in a multi-replica deployment
 * the old state stays usable on the OTHER replicas for up to
 * API_KEY_CACHE_TTL_MS (30s). That window is the price of not doing a
 * round-trip per request, and it is why revocation is stated as "dead within
 * a minute", not "dead instantly".
 */
const apiKeyCache = makeTtlCache({ ttlMs: API_KEY_CACHE_TTL_MS });

/*
 * Load the row snapshot for a public id, through the cache. Reports whether
 * the value came from the cache: last_used_at is touched only on a miss, so
 * an ordinary request is never a database write.
 */
async function loadApiKey(publicId) {
  const cacheKey = apiKeyCacheKey(publicId);
  const cached = apiKeyCache.get(cacheKey, Date.now());
  if (cached !== undefined) return { value: cached, fromCache: true };

  const row = await ApiKey.getForVerification({ publicId });
  const value = apiKeyCacheValue(row);
  apiKeyCache.set(cacheKey, value, Date.now());
  return { value, fromCache: false };
}

function unauthorized(res, message) {
  return res.status(401).json({ error: { message } });
}

function bearerToken(req) {
  const header = String(req.headers.authorization || '');
  const match = /^bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

/*
 * The fly_ opaque-key path.
 *
 * The hash compare happens on EVERY request — the cache saves the database
 * round trip, never the compare — so a rotated secret is refused on this
 * replica the moment the route evicts it, and a wrong secret never works even
 * inside the cache TTL.
 */
async function verifyApiKey(req, res, next) {
  const parsed = parseApiKey(bearerToken(req));
  if (!parsed) return unauthorized(res, 'Invalid API key.');

  let loaded;
  try {
    loaded = await loadApiKey(parsed.publicId);
  } catch (e) {
    // Fail closed. A key we cannot verify is a key we do not honour.
    return res.status(503).json({ error: { message: 'Could not verify API key.' } });
  }

  const { value: row, fromCache } = loaded;
  // The same answer for an unknown id and a wrong secret, so the response is
  // not an oracle on which public ids exist.
  if (!row || !secretsMatch(hashSecret(parsed.secret), row.secretHash)) {
    return unauthorized(res, 'Invalid API key.');
  }

  const now = Date.now();
  const status = keyStatus(row, now);
  if (status === 'revoked') return unauthorized(res, 'This API key was revoked.');
  if (status === 'expired') {
    return unauthorized(res, 'This API key has expired. Rotate it or create a new one on the Access page.');
  }

  if (!fromCache) {
    // Fire-and-forget: a lost write costs nothing (the next miss retries),
    // and the SQL bounds it to one per key per hour. Logged, not silent —
    // a persistent failure here is worth seeing in the logs.
    ApiKey.touchLastUsed({ publicId: parsed.publicId, at: new Date(now) })
      .catch(e => log.error({ err: e }, 'last_used_at touch failed'));
  }

  req.user = { email: row.email };
  // Handlers on delegated paths (/mcp) enforce their own scope and need this.
  // Always an array here: v2 rows carry explicit scopes.
  req.apiScopes = row.scopes;
  // Actor attribution for management mutations (credential_events).
  req.apiKey = { publicId: parsed.publicId };

  if (isAuthorized(row.scopes, req.method, req.path)) return next();

  // Answered here rather than through next(err): server.js's error handler only
  // writes a response for UnauthorizedError, so anything else would hang.
  return res.status(403).json({
    error: {
      message: `This API key is not permitted to ${req.method} ${req.path}.`,
      required: requiredScope(req.method, req.path),
      scopes: row.scopes,
    },
  });
}

/*
 * Everything that happens AFTER a token verifies against the server secret.
 *
 * Only internal service JWTs reach here: verifyApiKey intercepts fly_ tokens
 * before the JWT chain, and isFormerApiKey refuses the retired JWT-key
 * shapes, whose rows are gone.
 *
 * ON THE SHARED SIGNING SECRET: internal service JWTs (replybot signs `{}`,
 * hermes signs `{iat, exp}`) are signed with the same
 * AUTH0_DASHBOARD_SECRET the dashboard holds. Splitting the secrets is the
 * real fix and is deliberately NOT done on this branch — the secret is
 * deployed to replybot, hermes and the dashboard, so separating them is a
 * cross-service deploy-coordination problem rather than a code change. Two
 * consequences follow, and both are load-bearing:
 *
 *   - `exp` MUST NOT be required by the verifier. Internal JWTs carry none.
 *   - an ABSENT scopes claim MUST mean unrestricted. Internal JWTs carry none.
 */
async function checkServerToken(req, res, next) {
  const claims = req.user;

  if (isFormerApiKey(claims)) {
    return unauthorized(res, 'This API key format was retired. Create a new key on the Access page.');
  }

  req.apiScopes = null;
  return next();
}

// 403, not 401: a client answers 401 by signing in again, which cannot help
// until the email is verified, so it would loop.
function emailUnverified(res) {
  return res.status(403).json({
    error: { message: EMAIL_UNVERIFIED_MESSAGE, code: EMAIL_UNVERIFIED },
  });
}

// Auth0 (the browser's RS256 token) first, then the server secret (internal
// service JWTs). A fly_-prefixed bearer token is not a JWT and never enters
// the chain.
function makeAuth({ clientConfig, serverConfig }) {
  return function auth(req, res, next) {
    const token = bearerToken(req);
    if (token && token.startsWith(API_KEY_PREFIX)) {
      return verifyApiKey(req, res, next);
    }

    jwt(clientConfig)(req, res, err => {
      if (!err) return isEmailVerified(req.user) ? next() : emailUnverified(res);
      if (err.name !== 'UnauthorizedError') return next(err);

      return jwt(serverConfig)(req, res, err2 => {
        if (err2) return next(err2);

        return checkServerToken(req, res, next);
      });
    });
  };
}

const auth = makeAuth({ clientConfig: config.JWT, serverConfig: config.SERVER_JWT });

// Revoke and rotate evict locally so the owner's own next request is answered
// with the row's new state immediately rather than after the TTL.
auth.forgetCredential = cacheKey => apiKeyCache.delete(cacheKey);
auth.clearCredentialCache = () => apiKeyCache.clear();
auth.makeAuth = makeAuth;

module.exports = auth;
