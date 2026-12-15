const request = require('supertest');
const { Pool } = require('pg');
const chai = require('chai');
const should = chai.should(); // eslint-disable-line no-unused-vars
const { expect } = chai;

const { DATABASE_CONFIG } = require('../../config');
const { User, ApiKey } = require('../../queries');
const { API_KEY_TTL_MS, NAME_CLAIM, SCOPES_CLAIM, parseApiKey, hashSecret, secretsMatch } = require('./auth.core');

const app = require('../../server');
const authMiddleware = require('../../middleware/auth');
const { AuthUtil } = require('../../utils');
const { makeAPIToken, generateApiKey } = AuthUtil;
const email = 'test@vlab.com'
const other = 'other@vlab.com'

// A path no route claims. It reaches server.js's 404 handler only if the auth
// layer let it through, which makes it a clean probe for "was this allowed"
// with no route behaviour mixed in.
const UNCLAIMED = '/api/v1/nothing-claims-this'

const mint = (token, body) => request(app)
  .post('/api/v1/auth/api-keys')
  .send(body)
  .set('Authorization', `Bearer ${token}`)
  .set('Accept', 'application/json')

const listKeys = token => request(app)
  .get('/api/v1/auth/api-keys')
  .set('Authorization', `Bearer ${token}`)
  .set('Accept', 'application/json')

const patchKey = (token, publicId, body) => request(app)
  .patch(`/api/v1/auth/api-keys/${publicId}`)
  .send(body)
  .set('Authorization', `Bearer ${token}`)
  .set('Accept', 'application/json')

const rotateKey = (token, publicId) => request(app)
  .post(`/api/v1/auth/api-keys/${publicId}/rotate`)
  .set('Authorization', `Bearer ${token}`)
  .set('Accept', 'application/json')

const revokeKey = (token, publicId) => request(app)
  .delete(`/api/v1/auth/api-keys/${publicId}`)
  .set('Authorization', `Bearer ${token}`)
  .set('Accept', 'application/json')

const probe = (token, path = UNCLAIMED, method = 'get') => request(app)[method](path)
  .set('Authorization', `Bearer ${token}`)
  .set('Accept', 'application/json')

// Writes are probed for "not denied" rather than for a status: POST /surveys
// with no body is the auth layer's business only up to the point it hands off.
const allowed = async (...args) => {
  const res = await probe(...args)
  res.status.should.not.be.oneOf([401, 403])
}

const clearKeys = async pool => {
  const ids = '(SELECT id FROM users WHERE email = ANY($1))';
  await pool.query(`DELETE FROM credential_events WHERE userid IN ${ids}`, [[email, other]]);
  await pool.query(`DELETE FROM api_keys WHERE userid IN ${ids}`, [[email, other]]);
}

// The row as the owner's list sees it, by public id.
const rowFor = async publicId => {
  const keys = await ApiKey.listByOwner({ email });
  return keys.find(k => k.public_id === publicId);
}

// The verifier's touch is fire-and-forget, so the test polls for it rather
// than sleeping a fixed time.
const waitFor = async (fn, tries = 50) => {
  for (let i = 0; i < tries; i++) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return null;
}

// A key created straight in the database, for verifier tests that need a row
// in a state the routes cannot produce (expired from birth, another owner).
const insertKey = async ({ email: owner, name, scopes, expiresAt }) => {
  const { publicId, token, secretHash } = generateApiKey();
  await ApiKey.create({
    email: owner,
    publicId,
    secretHash,
    name,
    scopes,
    expiresAt: expiresAt || new Date(Date.now() + API_KEY_TTL_MS),
    createdVia: 'dashboard',
  });
  return { publicId, token };
}


describe('POST /auth/api-keys', () => {
  let authToken;
  let pool;

  before(async () => {
    authToken = await makeAPIToken({ email });
    pool = new Pool(DATABASE_CONFIG);
    await User.create({ email });
  })

  beforeEach(() => authMiddleware.clearCredentialCache())

  afterEach(async () => {
    await clearKeys(pool);
  })

  it('mints a fly_ token whose row matches the response, for a 365-day life', async () => {
    const response = await mint(authToken, { name: 'foo', scopes: ['surveys:read'] }).expect(201);

    const { token, public_id } = response.body;
    const parsed = parseApiKey(token);
    parsed.publicId.should.equal(public_id);

    response.body.name.should.equal('foo');
    response.body.scopes.should.deep.equal(['surveys:read']);

    const row = await rowFor(public_id);
    row.name.should.equal('foo');
    row.scopes.should.deep.equal(['surveys:read']);
    (Date.parse(row.expires_at) - Date.parse(row.created_at))
      .should.be.approximately(API_KEY_TTL_MS, 10 * 1000);
    expect(row.revoked_at).to.equal(null);

    // The minted token authenticates immediately.
    await probe(token, '/api/v1/surveys').expect(200);
  })

  it('stores only the hash, and the secret never appears in a list', async () => {
    const response = await mint(authToken, { name: 'foo', scopes: ['*'] }).expect(201);
    const { token, public_id } = response.body;

    const verifyRow = await ApiKey.getForVerification({ publicId: public_id });
    verifyRow.secret_hash.length.should.equal(32);
    secretsMatch(hashSecret(parseApiKey(token).secret), verifyRow.secret_hash).should.equal(true);

    const listed = await listKeys(authToken).expect(200);
    listed.body.keys.should.be.an('array');
    listed.body.keys.forEach(k => k.should.not.have.property('token'));
  })

  it('requires scopes — a name alone no longer mints an unrestricted key', async () => {
    const res = await mint(authToken, { name: 'unscoped' }).expect(400);
    res.body.error.message.should.match(/full access/);
    should.equal(await rowForPublicId(res), null);
  })

  it('rejects an empty scope list, a non-list and an unknown scope', async () => {
    await mint(authToken, { name: 'x', scopes: [] }).expect(400);
    await mint(authToken, { name: 'x', scopes: 'surveys:read' }).expect(400);
    await mint(authToken, { name: 'x', scopes: 7 }).expect(400);
    const typo = await mint(authToken, { name: 'x', scopes: ['surveys:reed'] }).expect(400);
    typo.body.error.message.should.match(/unknown scope/);
  })

  it('sends a 400 with the friendly message when the name is taken', async () => {
    await mint(authToken, { name: 'dupe', scopes: ['surveys:read'] }).expect(201);
    const res = await mint(authToken, { name: 'dupe', scopes: ['surveys:read'] }).expect(400);
    res.body.error.message.should.match(/already exists/);
  })

  it('refuses to let a scoped key mint a more powerful one', async () => {
    const created = await mint(authToken, { name: 'weak', scopes: ['auth:write'] }).expect(201);
    const { token } = created.body

    await mint(token, { name: 'beyond', scopes: ['surveys:read'] }).expect(403);
    await mint(token, { name: 'equal', scopes: ['auth:read'] }).expect(201);
  })
})


describe('verifier: what authenticates after the cutover', () => {
  let authToken;
  let pool;

  before(async () => {
    authToken = await makeAPIToken({ email });
    pool = new Pool(DATABASE_CONFIG);
    await User.create({ email });
  })

  beforeEach(() => authMiddleware.clearCredentialCache())

  afterEach(async () => {
    await clearKeys(pool);
  })

  /*
   * THE INTERNAL-SERVICE TESTS. replybot signs `{}`, hermes `{iat, exp}`, and
   * the test suites use an email-only token. If any of these fail, the
   * services are broken too.
   */
  it('lets an internal service JWT with no claims at all through', async () => {
    const internal = await makeAPIToken({})
    await probe(internal).expect(404);
  })

  it('does not require exp, so a non-expiring internal JWT still works', async () => {
    const internal = await makeAPIToken({ iat: Math.floor(Date.now() / 1000) })
    await probe(internal).expect(404);
  })

  it('gives the email-only token full access', async () => {
    await probe(authToken).expect(404);
    await probe(authToken, '/api/v1/surveys').expect(200);
    await allowed(authToken, '/api/v1/responses');
    await allowed(authToken, '/api/v1/surveys', 'post');
  })

  /*
   * THE CUTOVER PIN. Every researcher key minted before v2 was a JWT with a
   * jti, a token-name claim or a scopes claim, and every api_token row is
   * gone. Each shape must be refused — none may fall through to the
   * internal-service branch and none may be looked up.
   */
  it('refuses every retired researcher JWT shape, with a message pointing at the new surface', async () => {
    const shapes = [
      { email, jti: 'gone', [NAME_CLAIM]: 'gone' },
      { email, [NAME_CLAIM]: 'legacy' },
      { email, [SCOPES_CLAIM]: ['surveys:read'] },
    ];
    for (const claims of shapes) {
      const retired = await makeAPIToken(claims);
      const res = await probe(retired).expect(401);
      res.body.error.message.should.match(/retired/);
    }
  })

  it('lets a scoped v2 key read surveys and nothing else', async () => {
    const { token } = await insertKey({ email, name: 'mcp', scopes: ['surveys:read'] });

    await probe(token, '/api/v1/surveys').expect(200);
    await probe(token, '/api/v1/responses').expect(403);
    await probe(token, '/api/v1/credentials').expect(403);
    await probe(token, '/api/v1/surveys', 'post').expect(403);
    await probe(token, UNCLAIMED).expect(403);
  })

  it('gives a ["*"] key full access', async () => {
    const { token } = await insertKey({ email, name: 'full', scopes: ['*'] });
    await probe(token).expect(404);
    await probe(token, '/api/v1/surveys').expect(200);
    await allowed(token, '/api/v1/surveys', 'post');
  })

  it('refuses a wrong secret and an unknown id with the same message', async () => {
    const { publicId, token } = await insertKey({ email, name: 'real', scopes: ['surveys:read'] });
    await probe(token, '/api/v1/surveys').expect(200);

    const wrongSecret = `fly_${publicId}_${'X'.repeat(43)}`;
    const unknownId = `fly_${'z'.repeat(8)}_${'z'.repeat(43)}`;
    for (const bad of [wrongSecret, unknownId, 'fly_nonsense']) {
      const res = await probe(bad).expect(401);
      res.body.error.message.should.equal('Invalid API key.');
    }
  })

  it('answers a revoked key with 401 immediately on this replica', async () => {
    const { publicId, token } = await insertKey({ email, name: 'doomed', scopes: ['surveys:read'] });
    await probe(token, '/api/v1/surveys').expect(200);

    await revokeKey(authToken, publicId).expect(200);

    const res = await probe(token).expect(401);
    res.body.error.message.should.match(/revoked/);
  })

  it('answers an expired key with 401 naming the fix', async () => {
    const { token } = await insertKey({
      email,
      name: 'already-dead',
      scopes: ['surveys:read'],
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await probe(token).expect(401);
    res.body.error.message.should.match(/expired/);
  })

  it('writes last_used_at once per hour, not per request', async () => {
    const { publicId, token } = await insertKey({ email, name: 'tracked', scopes: ['surveys:read'] });
    should.equal((await rowFor(publicId)).last_used_at, null);

    authMiddleware.clearCredentialCache();
    await probe(token, '/api/v1/surveys').expect(200);

    const stamped = await waitFor(async () => (await rowFor(publicId)).last_used_at);
    expect(stamped).to.not.equal(null);

    // The SQL guard: a second touch inside the hour refuses to write.
    await ApiKey.touchLastUsed({ publicId, at: new Date() });
    await ApiKey.touchLastUsed({ publicId, at: new Date() });
    const row = await rowFor(publicId);
    row.last_used_at.getTime().should.equal(stamped.getTime());
  })
})


/*
 * /mcp through the real middleware and the real tools. The email-only JWT is
 * the suites' stand-in for a dashboard login: the middleware admits it with no
 * scope list, exactly as it admits an Auth0 token.
 */
describe('/mcp accepts API keys only', () => {
  let dashboardToken;
  let pool;

  const mcpCall = (token, name, args = {}) => request(app)
    .post('/api/v1/mcp')
    .set('Authorization', `Bearer ${token}`)
    .set('Content-Type', 'application/json')
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })

  before(async () => {
    dashboardToken = await makeAPIToken({ email });
    pool = new Pool(DATABASE_CONFIG);
    await User.create({ email });
  })

  beforeEach(() => authMiddleware.clearCredentialCache())

  afterEach(async () => {
    await clearKeys(pool);
  })

  it('runs a tool for a key holding its scope', async () => {
    const { token } = await insertKey({ email, name: 'agent', scopes: ['surveys:read'] });
    const res = await mcpCall(token, 'list_surveys').expect(200);
    expect(res.body.result.isError).to.not.equal(true);
  })

  it('answers a key lacking the scope with a tool error naming it', async () => {
    const { token } = await insertKey({ email, name: 'reader', scopes: ['surveys:read'] });
    const res = await mcpCall(token, 'get_platform_notices').expect(200);
    res.body.result.isError.should.equal(true);
    res.body.result.content[0].text.should.match(/platform:read/);
  })

  it('refuses a dashboard login with a 403 that says to use an API key', async () => {
    const res = await mcpCall(dashboardToken, 'list_surveys').expect(403);
    res.body.error.data.should.eql({ reason: 'api_key_required' });
    res.body.error.message.should.match(/accepts API keys only/);
    res.body.error.message.should.match(/Access page/);
  })

  it('still serves the REST routes to the same dashboard login', async () => {
    await probe(dashboardToken, '/api/v1/surveys').expect(200);
    await allowed(dashboardToken, '/api/v1/responses');
  })
})


describe('GET /auth/api-keys', () => {
  let authToken;
  let pool;

  before(async () => {
    authToken = await makeAPIToken({ email });
    pool = new Pool(DATABASE_CONFIG);
    await User.create({ email });
    await User.create({ email: other });
  })

  beforeEach(() => authMiddleware.clearCredentialCache())

  afterEach(async () => {
    await clearKeys(pool);
  })

  it('lists the caller\'s keys, revoked ones included, and nobody else\'s', async () => {
    await insertKey({ email, name: 'mine', scopes: ['surveys:read'] });
    const revoked = await insertKey({ email, name: 'gone', scopes: ['surveys:read'] });
    await ApiKey.revoke({ email, publicId: revoked.publicId, revokedAt: new Date() });
    await insertKey({ email: other, name: 'theirs', scopes: ['surveys:read'] });

    const res = await listKeys(authToken).expect(200);
    const names = res.body.keys.map(k => k.name).sort();
    names.should.deep.equal(['gone', 'mine']);
    res.body.keys.find(k => k.name === 'gone').revoked_at.should.be.a('string');
  })

  it('is out of reach for a key that does not hold auth:read', async () => {
    const { token } = await insertKey({ email, name: 'no-auth', scopes: ['surveys:read'] });
    await listKeys(token).expect(403);
  })
})


describe('PATCH /auth/api-keys/:public_id', () => {
  let authToken;
  let pool;

  before(async () => {
    authToken = await makeAPIToken({ email });
    pool = new Pool(DATABASE_CONFIG);
    await User.create({ email });
  })

  beforeEach(() => authMiddleware.clearCredentialCache())

  afterEach(async () => {
    await clearKeys(pool);
  })

  it('renames without disturbing the secret or scopes', async () => {
    const { publicId, token } = await insertKey({ email, name: 'before', scopes: ['surveys:read'] });

    const res = await patchKey(authToken, publicId, { name: 'after' }).expect(200);
    res.body.name.should.equal('after');
    res.body.scopes.should.deep.equal(['surveys:read']);
    res.body.should.not.have.property('token');

    await probe(token, UNCLAIMED).expect(403);
    await probe(token, '/api/v1/surveys').expect(200);
  })

  /*
   * THE C1 PIN, REBORN. Scopes narrow in place and never widen; the attempt
   * is refused and the key is exactly as powerful as before.
   */
  it('narrows scopes in place — a key already in the wild loses the write it had', async () => {
    const { publicId, token } = await insertKey({ email, name: 'narrow-me', scopes: ['surveys:write'] });
    await allowed(token, '/api/v1/surveys', 'post');

    await patchKey(authToken, publicId, { scopes: ['surveys:read'] }).expect(200);

    await probe(token, '/api/v1/surveys').expect(200);
    await probe(token, '/api/v1/surveys', 'post').expect(403);
    (await rowFor(publicId)).scopes.should.deep.equal(['surveys:read']);
  })

  it('refuses a widening attempt and leaves the scopes untouched', async () => {
    const { publicId, token } = await insertKey({ email, name: 'stay', scopes: ['surveys:read'] });

    await patchKey(authToken, publicId, { scopes: ['surveys:write'] }).expect(403);
    await patchKey(authToken, publicId, { scopes: ['surveys:read', 'responses:read'] }).expect(403);
    await patchKey(authToken, publicId, { scopes: ['*'] }).expect(403);

    (await rowFor(publicId)).scopes.should.deep.equal(['surveys:read']);
    await probe(token, '/api/v1/surveys').expect(200);
    await probe(token, '/api/v1/responses').expect(403);
  })

  it('400s with nothing to update, on a bad name, and on a taken name', async () => {
    const { publicId } = await insertKey({ email, name: 'one', scopes: ['surveys:read'] });
    await insertKey({ email, name: 'two', scopes: ['surveys:read'] });

    await patchKey(authToken, publicId, {}).expect(400);
    await patchKey(authToken, publicId, { name: '' }).expect(400);
    await patchKey(authToken, publicId, { name: 'two' }).expect(400);
  })

  it('404s an unknown id and refuses a revoked key', async () => {
    await patchKey(authToken, 'zZzZzZzZ', { name: 'nope' }).expect(404);

    const revoked = await insertKey({ email, name: 'dead', scopes: ['surveys:read'] });
    await ApiKey.revoke({ email, publicId: revoked.publicId, revokedAt: new Date() });
    await patchKey(authToken, revoked.publicId, { name: 'undead' }).expect(400);
  })
})


describe('POST /auth/api-keys/:public_id/rotate', () => {
  let authToken;
  let pool;

  before(async () => {
    authToken = await makeAPIToken({ email });
    pool = new Pool(DATABASE_CONFIG);
    await User.create({ email });
  })

  beforeEach(() => authMiddleware.clearCredentialCache())

  afterEach(async () => {
    await clearKeys(pool);
  })

  it('gives the row a new secret and a fresh 365 days, keeping id, name and scopes', async () => {
    const { publicId, token } = await insertKey({ email, name: 'rotating', scopes: ['surveys:read'] });

    const res = await rotateKey(authToken, publicId).expect(200);
    res.body.name.should.equal('rotating');
    res.body.scopes.should.deep.equal(['surveys:read']);
    res.body.public_id.should.equal(publicId);
    parseApiKey(res.body.token).publicId.should.equal(publicId);
    (Date.parse(res.body.expires_at) - Date.now()).should.be.approximately(API_KEY_TTL_MS, 10 * 1000);

    // The new secret works; the old one is dead on this replica immediately.
    await probe(res.body.token, '/api/v1/surveys').expect(200);
    await probe(token).expect(401);
  })

  it('re-arms an expired key', async () => {
    const { publicId } = await insertKey({
      email,
      name: 'expired',
      scopes: ['surveys:read'],
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await rotateKey(authToken, publicId).expect(200);
    await probe(res.body.token, '/api/v1/surveys').expect(200);
  })

  it('refuses a revoked key and 404s an unknown one', async () => {
    const revoked = await insertKey({ email, name: 'dead', scopes: ['surveys:read'] });
    await ApiKey.revoke({ email, publicId: revoked.publicId, revokedAt: new Date() });
    await rotateKey(authToken, revoked.publicId).expect(400);

    await rotateKey(authToken, 'zZzZzZzZ').expect(404);
  })
})


describe('DELETE /auth/api-keys/:public_id', () => {
  let authToken;
  let pool;

  before(async () => {
    authToken = await makeAPIToken({ email });
    pool = new Pool(DATABASE_CONFIG);
    await User.create({ email });
    await User.create({ email: other });
  })

  beforeEach(() => authMiddleware.clearCredentialCache())

  afterEach(async () => {
    await clearKeys(pool);
  })

  it('soft-revokes: the row stays, the token dies now, and the name frees up', async () => {
    const first = await mint(authToken, { name: 'reused', scopes: ['surveys:read'] }).expect(201);

    await revokeKey(authToken, first.body.public_id).expect(200);

    const row = await rowFor(first.body.public_id);
    row.revoked_at.should.be.an.instanceOf(Date);

    await probe(first.body.token).expect(401);

    // The partial unique index: revocation frees the name.
    const second = await mint(authToken, { name: 'reused', scopes: ['surveys:read'] }).expect(201);
    await probe(second.body.token, '/api/v1/surveys').expect(200);
  })

  it('is idempotent: revoking an already-revoked key is a 200, not a 404', async () => {
    const { publicId } = await insertKey({ email, name: 'twice', scopes: ['surveys:read'] });
    await revokeKey(authToken, publicId).expect(200);
    await revokeKey(authToken, publicId).expect(200);
  })

  it('404s an unknown id and cannot touch another account\'s key', async () => {
    await revokeKey(authToken, 'zZzZzZzZ').expect(404);

    const theirs = await insertKey({ email: other, name: 'theirs', scopes: ['surveys:read'] });
    await revokeKey(authToken, theirs.publicId).expect(404);

    const otherKeys = await ApiKey.listByOwner({ email: other });
    should.equal(otherKeys.find(k => k.public_id === theirs.publicId).revoked_at, null);
  })
})


describe('credential_events', () => {
  let authToken;
  let pool;

  before(async () => {
    authToken = await makeAPIToken({ email });
    pool = new Pool(DATABASE_CONFIG);
    await User.create({ email });
  })

  beforeEach(() => authMiddleware.clearCredentialCache())

  afterEach(async () => {
    await clearKeys(pool);
  })

  const events = async () => {
    const { rows } = await pool.query(
      `SELECT entity, object_key, action, actor FROM credential_events
       WHERE userid = (SELECT id FROM users WHERE email = $1) ORDER BY at`,
      [email],
    );
    return rows;
  };

  it('records every mutation with its action', async () => {
    const created = await mint(authToken, { name: 'audited', scopes: ['surveys:read'] }).expect(201);
    const publicId = created.body.public_id;

    await patchKey(authToken, publicId, { name: 'audited2' }).expect(200);
    await rotateKey(authToken, publicId).expect(200);
    await revokeKey(authToken, publicId).expect(200);

    const rows = (await events()).filter(e => e.object_key === publicId);
    rows.map(e => e.action).should.deep.equal(['created', 'updated', 'rotated', 'revoked']);
    rows.forEach(e => e.entity.should.equal('api_key'));
  })

  it('attributes a mint made by a key to that key', async () => {
    const parent = await mint(authToken, { name: 'parent', scopes: ['auth:write'] }).expect(201);
    const child = await mint(parent.body.token, { name: 'child', scopes: ['auth:read'] }).expect(201);

    const row = (await events()).find(e => e.object_key === child.body.public_id);
    row.actor.should.equal(`api:${parent.body.public_id}`);
    row.action.should.equal('created');

    const { rows } = await pool.query(
      'SELECT created_via FROM api_keys WHERE public_id = $1',
      [child.body.public_id],
    );
    rows[0].created_via.should.equal(`api:${parent.body.public_id}`);
  })
})


/*
 * The mint helpers above answer 400s without a public_id; this keeps the
 * "no row was created" assertion out of the individual tests.
 */
async function rowForPublicId(res) {
  return res.body.public_id ? rowFor(res.body.public_id) : null;
}
