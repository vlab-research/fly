'use strict';

const chai = require('chai');
const should = chai.should(); // eslint-disable-line no-unused-vars

const { generateApiKey } = require('../../utils').AuthUtil;
const {
  NAME_CLAIM,
  SCOPES_CLAIM,
  API_KEY_TTL_MS,
  API_KEY_CACHE_TTL_MS,
  RESOURCES,
  actionForMethod,
  requiredScope,
  scopeGrants,
  normalizeScopes,
  isAuthorized,
  canGrantScopes,
  validateScopes,
  validateApiKeyScopes,
  parseApiKey,
  hashSecret,
  secretsMatch,
  apiKeyCacheValue,
  apiKeyCacheKey,
  keyStatus,
  isFormerApiKey,
  isEmailVerified,
  makeTtlCache,
} = require('./auth.core');

describe('auth.core: route -> required scope', () => {
  it('maps a method and path onto one scope', () => {
    requiredScope('GET', '/surveys/foo').should.equal('surveys:read');
    requiredScope('POST', '/surveys').should.equal('surveys:write');
    requiredScope('GET', '/responses?form=x').should.equal('responses:read');
    requiredScope('DELETE', '/message-templates/1').should.equal('templates:write');
  });

  it('treats survey sub-resources as surveys, not as their own thing', () => {
    requiredScope('GET', '/surveys/mysurvey/states').should.equal('surveys:read');
    requiredScope('GET', '/surveys/mysurvey/health').should.equal('surveys:read');
  });

  it('keeps responses separate from surveys — respondent data is not study structure', () => {
    requiredScope('GET', '/responses').should.not.equal(requiredScope('GET', '/surveys'));
  });

  it('counts GET, HEAD and OPTIONS as reads and everything else as writes', () => {
    actionForMethod('get').should.equal('read');
    actionForMethod('HEAD').should.equal('read');
    actionForMethod('OPTIONS').should.equal('read');
    ['POST', 'PUT', 'PATCH', 'DELETE'].forEach(m => actionForMethod(m).should.equal('write'));
  });

  it('returns null for a path that maps to no known resource', () => {
    should.equal(requiredScope('GET', '/nonsense'), null);
    should.equal(requiredScope('GET', '/'), null);
    should.equal(requiredScope('GET', ''), null);
  });
});

describe('auth.core: scopeGrants', () => {
  it('grants an exact match', () => {
    scopeGrants('surveys:read', 'surveys:read').should.equal(true);
  });

  it('does not leak across resources', () => {
    scopeGrants('surveys:read', 'responses:read').should.equal(false);
    scopeGrants('surveys:write', 'exports:write').should.equal(false);
  });

  it('lets write imply read on the same resource, but never the reverse', () => {
    scopeGrants('surveys:write', 'surveys:read').should.equal(true);
    scopeGrants('surveys:read', 'surveys:write').should.equal(false);
  });

  it('honours resource and global wildcards', () => {
    scopeGrants('surveys:*', 'surveys:write').should.equal(true);
    scopeGrants('*', 'anything:write').should.equal(true);
    scopeGrants('surveys:write', 'surveys:*').should.equal(false);
    scopeGrants('surveys:*', 'responses:read').should.equal(false);
  });
});

describe('auth.core: normalizeScopes', () => {
  it('reads an absent claim as unrestricted', () => {
    should.equal(normalizeScopes(undefined), null);
    should.equal(normalizeScopes(null), null);
  });

  it('reads an empty array as restricted-to-nothing, NOT as unrestricted', () => {
    normalizeScopes([]).should.deep.equal([]);
  });

  it('accepts a space-delimited string', () => {
    normalizeScopes('surveys:read responses:read').should.deep.equal(['surveys:read', 'responses:read']);
  });

  it('fails closed on a value that is neither absent nor a scope list', () => {
    normalizeScopes(42).should.deep.equal([]);
    normalizeScopes({ surveys: true }).should.deep.equal([]);
  });
});

describe('auth.core: isAuthorized', () => {
  /*
   * THE INTERNAL-SERVICE INVARIANT. replybot signs `{}`, hermes signs
   * `{iat, exp}`, and the email-only test convention carries no scopes. If
   * this ever flips to deny, every one of them breaks.
   */
  it('gives a token with NO scopes full access', () => {
    isAuthorized(null, 'GET', '/surveys').should.equal(true);
    isAuthorized(null, 'DELETE', '/credentials/x').should.equal(true);
    isAuthorized(null, 'PATCH', '/message-templates').should.equal(true);
    isAuthorized(null, 'POST', '/auth/api-keys').should.equal(true);
    isAuthorized(undefined, 'GET', '/nonsense').should.equal(true);
  });

  it('restricts a survey-only key to reading surveys', () => {
    const scopes = ['surveys:read'];
    isAuthorized(scopes, 'GET', '/surveys').should.equal(true);
    isAuthorized(scopes, 'GET', '/surveys/abc/states').should.equal(true);
    isAuthorized(scopes, 'POST', '/surveys').should.equal(false);
    isAuthorized(scopes, 'GET', '/responses').should.equal(false);
    isAuthorized(scopes, 'GET', '/credentials').should.equal(false);
  });

  it('lets a survey key reach typeform, which is where survey content lives', () => {
    // GET /typeform/form is how you check a formid before registering it.
    isAuthorized(['surveys:read'], 'GET', '/typeform/form').should.equal(true);
    isAuthorized(['responses:read'], 'GET', '/typeform/form').should.equal(false);
  });

  /*
   * The JSON-RPC tunnel is one POST for every tool, so this layer cannot decide
   * it at all and delegates: any key gets through the route, and TOOL_SCOPES in
   * api/mcp/mcp.tools.js decides which tools it may actually run. A survey key
   * must reach list_surveys — that is the point of the endpoint — so gating the
   * route on its own `mcp:*` resource was backwards.
   */
  it('delegates the MCP endpoint rather than gating it on a scope', () => {
    isAuthorized(['surveys:read'], 'POST', '/mcp').should.equal(true);
    isAuthorized([], 'POST', '/mcp').should.equal(true);
  });

  it('no longer knows mcp as a resource, so no key can be minted for it', () => {
    validateScopes(['mcp:write']).ok.should.equal(false);
  });

  it('never lets a scoped key reach key management implicitly', () => {
    isAuthorized(['surveys:*', 'responses:*'], 'POST', '/auth/api-keys').should.equal(false);
    isAuthorized(['auth:write'], 'POST', '/auth/api-keys').should.equal(true);
  });

  it('denies a scoped key on any path it cannot map to a resource', () => {
    isAuthorized(['*'], 'GET', '/nonsense').should.equal(true);
    isAuthorized(['surveys:read'], 'GET', '/nonsense').should.equal(false);
    isAuthorized([], 'GET', '/surveys').should.equal(false);
  });
});

describe('auth.core: canGrantScopes', () => {
  it('lets an unscoped key grant anything', () => {
    canGrantScopes(null, ['*']).should.equal(true);
    canGrantScopes(null, ['surveys:read']).should.equal(true);
  });

  it('reads a request for NO scopes as a request for full access', () => {
    canGrantScopes(['surveys:read'], null).should.equal(false);
    canGrantScopes(['auth:write'], undefined).should.equal(false);
    canGrantScopes(null, null).should.equal(true);
  });

  it('refuses to let a scoped key mint a more powerful one', () => {
    canGrantScopes(['surveys:read'], ['*']).should.equal(false);
    canGrantScopes(['surveys:read'], ['surveys:write']).should.equal(false);
    canGrantScopes(['surveys:read'], ['responses:read']).should.equal(false);
  });

  it('lets a scoped key mint an equal or narrower one', () => {
    canGrantScopes(['surveys:*'], ['surveys:read']).should.equal(true);
    canGrantScopes(['surveys:write'], ['surveys:read']).should.equal(true);
    canGrantScopes(['surveys:read', 'responses:read'], ['surveys:read']).should.equal(true);
  });

  it('is the same test that answers "is this a narrowing?" for PATCH', () => {
    canGrantScopes(['surveys:write', 'responses:read'], ['surveys:read']).should.equal(true);
    canGrantScopes(['surveys:read'], ['surveys:write']).should.equal(false);
    canGrantScopes(['*'], ['surveys:read']).should.equal(true);
  });
});

describe('auth.core: validateScopes', () => {
  it('accepts an absent list as "unscoped, full access"', () => {
    const r = validateScopes(undefined);
    r.ok.should.equal(true);
    should.equal(r.scopes, null);
  });

  it('accepts and dedupes a known list', () => {
    const r = validateScopes(['surveys:read', 'surveys:read', 'responses:read']);
    r.ok.should.equal(true);
    r.scopes.should.deep.equal(['surveys:read', 'responses:read']);
  });

  it('rejects a typo instead of silently minting a key that denies everything', () => {
    const r = validateScopes(['surveys:reed']);
    r.ok.should.equal(false);
    r.error.should.match(/unknown scope/);
  });

  it('rejects an unknown resource', () => {
    validateScopes(['banking:write']).ok.should.equal(false);
  });

  it('rejects an empty list and a non-list', () => {
    validateScopes([]).ok.should.equal(false);
    validateScopes(7).ok.should.equal(false);
    validateScopes({ a: 1 }).ok.should.equal(false);
  });

  it('names every valid resource in its error, so the message is actionable', () => {
    const r = validateScopes(['nope:read']);
    RESOURCES.forEach(resource => r.error.should.contain(resource));
  });
});

describe('auth.core: validateApiKeyScopes', () => {
  /*
   * THE H1 PIN. Minting with no scopes used to produce an unrestricted key;
   * v2 requires the list, and full access has to be asked for as ["*"].
   */
  it('requires scopes — absence is no longer full access', () => {
    const r = validateApiKeyScopes(undefined);
    r.ok.should.equal(false);
    r.error.should.match(/full access/);
    should.equal(validateApiKeyScopes(null).ok, false);
  });

  it('requires a non-empty list', () => {
    validateApiKeyScopes([]).ok.should.equal(false);
    validateApiKeyScopes('').ok.should.equal(false);
  });

  it('takes an array only — the space-delimited string died with the JWT claim', () => {
    validateApiKeyScopes('surveys:read').ok.should.equal(false);
    validateApiKeyScopes(7).ok.should.equal(false);
    validateApiKeyScopes({ a: 1 }).ok.should.equal(false);
  });

  it('accepts an explicit full-access request', () => {
    const r = validateApiKeyScopes(['*']);
    r.ok.should.equal(true);
    r.scopes.should.deep.equal(['*']);
  });

  it('keeps validateScopes\' rejection of unknown scopes', () => {
    validateApiKeyScopes(['surveys:reed']).ok.should.equal(false);
  });
});

describe('auth.core: parseApiKey', () => {
  const id = 'k7Q2mX9a';
  const secret = 'B3nR8vT2qL5wY9cX1dF4gH6jK7mN8pQ0rSaBcDeFgHi';

  it('parses a well-formed token into its id and secret', () => {
    const parsed = parseApiKey(`fly_${id}_${secret}`);
    parsed.publicId.should.equal(id);
    parsed.secret.should.equal(secret);
  });

  it('is strict about both lengths', () => {
    should.equal(parseApiKey(`fly_${'a'.repeat(7)}_${'b'.repeat(43)}`), null);
    should.equal(parseApiKey(`fly_${'a'.repeat(9)}_${'b'.repeat(43)}`), null);
    should.equal(parseApiKey(`fly_${'a'.repeat(8)}_${'b'.repeat(42)}`), null);
    should.equal(parseApiKey(`fly_${'a'.repeat(8)}_${'b'.repeat(44)}`), null);
  });

  it('accepts only base62 in both halves', () => {
    should.equal(parseApiKey(`fly_${'a'.repeat(8)}_${'b'.repeat(42)}-`), null);
    should.equal(parseApiKey(`fly_${'a'.repeat(8)}_${'b'.repeat(42)}_`), null);
    should.equal(parseApiKey(`fly_${'a'.repeat(7)}!_${'b'.repeat(43)}`), null);
  });

  it('refuses anything that is not a fly_ token at all', () => {
    should.equal(parseApiKey('eyJhbGciOiJIUzI1NiJ9.e30.sig'), null);
    should.equal(parseApiKey('fly_nonsense'), null);
    should.equal(parseApiKey(''), null);
    should.equal(parseApiKey(null), null);
    should.equal(parseApiKey(undefined), null);
  });
});

describe('auth.core: secret hashing and compare', () => {
  const secretOf = c => c.repeat(43);

  it('hashes the same secret to the same 32 bytes', () => {
    hashSecret('abc').should.deep.equal(hashSecret('abc'));
    hashSecret('abc').length.should.equal(32);
    hashSecret('abc').should.be.an.instanceOf(Buffer);
  });

  it('differs for different secrets, however slightly', () => {
    secretsMatch(hashSecret('abc'), hashSecret('abd')).should.equal(false);
    secretsMatch(hashSecret(secretOf('a')), hashSecret(secretOf('b'))).should.equal(false);
  });

  it('matches a stored hash of the same secret', () => {
    secretsMatch(hashSecret('abc'), hashSecret('abc')).should.equal(true);
  });

  /*
   * timingSafeEqual throws on unequal lengths; a corrupted or empty stored
   * hash must land as a non-match, not a 500 on the verifier's hot path.
   */
  it('treats a stored hash of the wrong shape as a non-match, not a crash', () => {
    secretsMatch(hashSecret('abc'), Buffer.from('short')).should.equal(false);
    secretsMatch(hashSecret('abc'), Buffer.alloc(0)).should.equal(false);
    secretsMatch(hashSecret('abc'), null).should.equal(false);
    secretsMatch(hashSecret('abc'), undefined).should.equal(false);
  });
});

describe('auth.core: keyStatus', () => {
  const expiresAt = new Date('2027-01-01T00:00:00.000Z');

  it('is ok for a live, unexpired key', () => {
    keyStatus({ revokedAt: null, expiresAt }, Date.parse('2026-12-06')).should.equal('ok');
  });

  it('is expired the instant now reaches expires_at', () => {
    keyStatus({ revokedAt: null, expiresAt }, Date.parse('2026-12-31T23:59:59.999Z')).should.equal('ok');
    keyStatus({ revokedAt: null, expiresAt }, Date.parse('2027-01-01T00:00:00.000Z')).should.equal('expired');
    keyStatus({ revokedAt: null, expiresAt }, Date.parse('2027-06-01')).should.equal('expired');
  });

  it('revoked wins over expired', () => {
    keyStatus({ revokedAt: new Date('2026-12-01'), expiresAt }, Date.parse('2027-06-01')).should.equal('revoked');
  });
});

describe('auth.core: apiKeyCacheValue and cache keys', () => {
  it('normalizes a database row into the fields the verifier re-checks', () => {
    const row = {
      secret_hash: Buffer.alloc(32),
      scopes: ['surveys:read'],
      expires_at: new Date('2027-01-01'),
      revoked_at: null,
      email: 'a@b.com',
    };
    const value = apiKeyCacheValue(row);
    value.secretHash.should.equal(row.secret_hash);
    value.scopes.should.deep.equal(['surveys:read']);
    value.expiresAt.should.equal(row.expires_at);
    should.equal(value.revokedAt, null);
    value.email.should.equal('a@b.com');
  });

  it('maps a missing row to null — the negative cache value', () => {
    should.equal(apiKeyCacheValue(undefined), null);
  });

  it('derives the cache key from the public id alone', () => {
    apiKeyCacheKey('k7Q2mX9a').should.equal('apikey:k7Q2mX9a');
  });
});

describe('auth.core: isFormerApiKey', () => {
  /*
   * THE CUTOVER PIN. Every JWT the retired /auth/api-token routes minted
   * carried one of these three claims; their rows are gone, so each shape
   * must be refused rather than falling through to the internal-service
   * branch.
   */
  it('flags every retired JWT-key shape', () => {
    isFormerApiKey({ jti: 'x', email: 'a@b.com', [NAME_CLAIM]: 'k' }).should.equal(true);
    isFormerApiKey({ email: 'a@b.com', [NAME_CLAIM]: 'legacy' }).should.equal(true);
    isFormerApiKey({ email: 'a@b.com', [SCOPES_CLAIM]: ['surveys:read'] }).should.equal(true);
  });

  it('passes the internal service JWT shapes and the email-only test convention', () => {
    isFormerApiKey({}).should.equal(false);
    isFormerApiKey({ iat: 1, exp: 2 }).should.equal(false);
    isFormerApiKey({ iat: 1 }).should.equal(false);
    isFormerApiKey({ email: 'a@b.com' }).should.equal(false);
    isFormerApiKey(undefined).should.equal(false);
  });
});

describe('auth.core: isEmailVerified', () => {
  it('accepts only the boolean true', () => {
    isEmailVerified({ email: 'a@b.com', email_verified: true }).should.equal(true);
  });

  it('refuses false, a missing claim, a string and no claims at all', () => {
    isEmailVerified({ email: 'a@b.com', email_verified: false }).should.equal(false);
    isEmailVerified({ email: 'a@b.com' }).should.equal(false);
    isEmailVerified({ email: 'a@b.com', email_verified: 'true' }).should.equal(false);
    isEmailVerified(undefined).should.equal(false);
  });
});

describe('auth.core: key lifetime', () => {
  it('is exactly 365 days, fixed', () => {
    API_KEY_TTL_MS.should.equal(365 * 24 * 60 * 60 * 1000);
  });

  it('caches lookups for at most a minute, so revocation is bounded', () => {
    API_KEY_CACHE_TTL_MS.should.be.at.most(60 * 1000);
  });
});

describe('generateApiKey', () => {
  it('mints a token that parses back to its own id and secret', () => {
    const { publicId, secret, token, secretHash } = generateApiKey();
    const parsed = parseApiKey(token);
    parsed.publicId.should.equal(publicId);
    parsed.secret.should.equal(secret);
    secretsMatch(hashSecret(secret), secretHash).should.equal(true);
  });

  it('keeps the id and secret at their fixed base62 lengths', () => {
    for (let i = 0; i < 50; i++) {
      const { publicId, secret } = generateApiKey();
      publicId.should.match(/^[A-Za-z0-9]{8}$/);
      secret.should.match(/^[A-Za-z0-9]{43}$/);
    }
  });

  it('does not mint the same key twice in any small sample', () => {
    const seen = new Set();
    for (let i = 0; i < 200; i++) seen.add(generateApiKey().token);
    seen.size.should.equal(200);
  });
});

describe('auth.core: makeTtlCache', () => {
  it('returns a hit before the TTL and a miss after it', () => {
    const cache = makeTtlCache({ ttlMs: 1000 });
    cache.set('k', { email: 'a@b.com' }, 0);
    cache.get('k', 999).email.should.equal('a@b.com');
    should.equal(cache.get('k', 1000), undefined);
  });

  it('distinguishes a cached negative from a miss', () => {
    const cache = makeTtlCache({ ttlMs: 1000 });
    cache.set('gone', null, 0);
    should.equal(cache.get('gone', 10), null);
    should.equal(cache.get('never-seen', 10), undefined);
  });

  it('evicts on delete, so revocation is immediate on this replica', () => {
    const cache = makeTtlCache({ ttlMs: 1000 });
    cache.set('k', { email: 'a@b.com' }, 0);
    cache.delete('k');
    should.equal(cache.get('k', 10), undefined);
  });

  it('is bounded, so replaying random public ids cannot grow it without limit', () => {
    const cache = makeTtlCache({ ttlMs: 1000, maxEntries: 3 });
    ['a', 'b', 'c', 'd', 'e'].forEach(k => cache.set(k, null, 0));
    cache.size().should.equal(3);
    should.equal(cache.get('a', 10), undefined);
    should.equal(cache.get('e', 10), null);
  });
});
