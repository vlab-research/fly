'use strict';

const request = require('supertest');
const { Pool } = require('pg');
const chai = require('chai');
const should = chai.should(); // eslint-disable-line no-unused-vars
const { expect } = chai;

const { DATABASE_CONFIG } = require('../../config');
const { User, Credential } = require('../../queries');
const { AuthUtil } = require('../../utils');

const app = require('../../server');
const authMiddleware = require('../../middleware/auth');
const { makeAPIToken } = AuthUtil;

// A separate account from auth.test.js, so the two files cannot see each
// other's rows in the one mocha process.
const email = 'credentials-test@vlab.com';

const bearer = token => ({ Authorization: `Bearer ${token}`, Accept: 'application/json' });

describe('generic /credentials writer', () => {
  let unscoped;
  let pool;

  before(async () => {
    unscoped = await makeAPIToken({ email });
    pool = new Pool(DATABASE_CONFIG);
    await User.create({ email });
  });

  beforeEach(() => authMiddleware.clearCredentialCache());

  afterEach(async () => {
    const ids = '(SELECT id FROM users WHERE email = $1)';
    await pool.query(`DELETE FROM credential_events WHERE userid IN ${ids}`, [email]);
    await pool.query(`DELETE FROM api_keys WHERE userid IN ${ids}`, [email]);
    await pool.query(`DELETE FROM credentials WHERE userid IN ${ids}`, [email]);
  });

  /*
   * THE C1 PIN. A key scoped to credentials:write must not be able to grow
   * its own power. The extinct api_token entity is still refused by the
   * generic writer (nothing may ever write one again), and key management —
   * the only writer of api_keys rows — is out of reach entirely without
   * auth:write, which no preset or Custom selection grants. The key's
   * scopes are untouched by every refusal.
   */
  it('keeps a credentials:write key away from key rows, and leaves its scopes alone', async () => {
    const created = await request(app)
      .post('/api/v1/auth/api-keys')
      .set(bearer(unscoped))
      .send({ name: 'self-escalator', scopes: ['credentials:write'] })
      .expect(201);
    const { token } = created.body;

    const res = await request(app)
      .put('/api/v1/credentials')
      .set(bearer(token))
      .send({ entity: 'api_token', key: 'self-escalator', details: { name: 'self-escalator', scopes: ['*'] } })
      .expect(400);
    res.body.error.code.should.equal('forbidden_entity');

    await request(app)
      .post('/api/v1/credentials')
      .set(bearer(token))
      .send({ entity: 'api_token', key: 'brand-new', details: { scopes: ['*'] } })
      .expect(400);

    // Key management needs auth:write, which this key does not hold.
    await request(app).get('/api/v1/auth/api-keys').set(bearer(token)).expect(403);
    await request(app)
      .patch(`/api/v1/auth/api-keys/${created.body.public_id}`)
      .set(bearer(token))
      .send({ scopes: ['*'] })
      .expect(403);

    // Unchanged scopes: still refused everywhere except credentials.
    await request(app).get('/api/v1/surveys').set(bearer(token)).expect(403);
    await request(app).get('/api/v1/credentials').set(bearer(token)).expect(200);
  });

  it('refuses the write-once whatsapp_registration_pin entity on both verbs', async () => {
    for (const method of ['post', 'put']) {
      const res = await request(app)[method]('/api/v1/credentials')
        .set(bearer(unscoped))
        .send({ entity: 'whatsapp_registration_pin', key: '123', details: { pin: '123456' } })
        .expect(400);
      res.body.error.code.should.equal('forbidden_entity');
    }
  });

  it('refuses a write with no entity, key or details', async () => {
    await request(app).post('/api/v1/credentials').set(bearer(unscoped)).send({}).expect(400);
    await request(app).post('/api/v1/credentials').set(bearer(unscoped))
      .send({ entity: 'reloadly', details: {} }).expect(400);
    await request(app).post('/api/v1/credentials').set(bearer(unscoped))
      .send({ entity: 'reloadly', key: 'k' }).expect(400);
  });

  /*
   * THE C2 PIN. Every read is an allowlist: the reloadly secret, the secrets
   * value, the page token and the whole typeform response never leave the
   * server, and an unregistered entity returns no details at all.
   */
  it('redacts every response, including create and update', async () => {
    await Credential.create({ entity: 'facebook_page', key: '9', details: { name: 'P', id: '9', access_token: 'page-tok' }, email });
    await Credential.create({ entity: 'secrets', key: 'V', details: { value: 'the-value' }, email });
    await Credential.create({ entity: 'typeform_token', key: `${email}:typeform`, details: { access_token: 'tf-tok' }, email });
    await Credential.create({ entity: 'a_future_entity', key: 'x', details: { whatever: 'z' }, email });

    const created = await request(app)
      .post('/api/v1/credentials')
      .set(bearer(unscoped))
      .send({ entity: 'reloadly', key: 'r', details: { id: 'i', secret: 'rl-secret' } })
      .expect(201);
    created.body.details.should.deep.equal({ id: 'i' });

    const rows = {};
    (await request(app).get('/api/v1/credentials').set(bearer(unscoped)).expect(200))
      .body.forEach(r => { rows[r.entity] = r; });

    rows.facebook_page.details.should.deep.equal({ name: 'P', id: '9' });
    rows.reloadly.details.should.deep.equal({ id: 'i' });
    rows.typeform_token.details.should.deep.equal({});
    expect(rows.secrets.details).to.equal(undefined);
    expect(rows.a_future_entity.details).to.equal(undefined);
    expect(rows.a_future_entity.key).to.equal('x');
  });

  it('keeps the stored secret when an update leaves it blank', async () => {
    await Credential.create({ entity: 'reloadly', key: 'r', details: { id: 'i', secret: 'stored' }, email });

    const res = await request(app)
      .put('/api/v1/credentials')
      .set(bearer(unscoped))
      .send({ entity: 'reloadly', key: 'r', details: { id: 'i2', secret: '' } })
      .expect(200);
    res.body.details.should.deep.equal({ id: 'i2' });

    const row = await Credential.getOne({ email, entity: 'reloadly', key: 'r' });
    row.details.should.deep.equal({ id: 'i2', secret: 'stored' });
  });

  it('replaces the stored secret when an update provides one', async () => {
    await Credential.create({ entity: 'secrets', key: 'V', details: { value: 'old' }, email });

    await request(app)
      .put('/api/v1/credentials')
      .set(bearer(unscoped))
      .send({ entity: 'secrets', key: 'V', details: { value: 'new' } })
      .expect(200);

    const row = await Credential.getOne({ email, entity: 'secrets', key: 'V' });
    row.details.should.deep.equal({ value: 'new' });
  });

  /*
   * THE M3 PIN. The 404 must not echo the request body (which has just
   * carried a secret), and the duplicate must not leak the driver's detail.
   */
  it('answers a missing credential with 404 and never echoes the body', async () => {
    const res = await request(app)
      .put('/api/v1/credentials')
      .set(bearer(unscoped))
      .send({ entity: 'reloadly', key: 'never-existed', details: { id: 'i', secret: 'sent-secret' } })
      .expect(404);

    res.body.error.code.should.equal('not_found');
    res.text.should.not.contain('sent-secret');
    res.text.should.not.contain('never-existed');
  });

  it('answers a duplicate create with 400 and no driver detail', async () => {
    await Credential.create({ entity: 'reloadly', key: 'r', details: { id: 'i', secret: 's' }, email });

    const res = await request(app)
      .post('/api/v1/credentials')
      .set(bearer(unscoped))
      .send({ entity: 'reloadly', key: 'r', details: { id: 'i', secret: 's2' } })
      .expect(400);

    res.body.error.code.should.equal('duplicate');
    res.text.should.not.contain('SQLSTATE');
    res.text.should.not.contain('Key (');
  });

  describe('DELETE', () => {
    const other = 'credentials-test-other@vlab.com';
    const remove = (body, token = unscoped) => request(app)
      .delete('/api/v1/credentials').set(bearer(token)).send(body);

    before(() => User.create({ email: other }));
    afterEach(() => pool.query(
      'DELETE FROM credentials WHERE userid IN (SELECT id FROM users WHERE email = $1)', [other],
    ));

    it('deletes only the named credential, and records who did', async () => {
      const details = { id: 'i', secret: 's' };
      await Credential.create({ entity: 'reloadly', key: 'default', details, email });
      await Credential.create({ entity: 'reloadly', key: 'extra & more', details, email });
      await Credential.create({ entity: 'secrets', key: 'extra & more', details: { value: 'v' }, email });

      await remove({ entity: 'reloadly', key: 'extra & more' }).expect(204);

      const left = (await Credential.get({ email })).map(c => `${c.entity}:${c.key}`).sort();
      left.should.deep.equal(['reloadly:default', 'secrets:extra & more']);

      const { rows } = await pool.query(
        `SELECT entity, object_key, action, actor FROM credential_events
         WHERE userid = (SELECT id FROM users WHERE email = $1)`, [email],
      );
      rows.should.deep.equal([{
        entity: 'reloadly', object_key: 'extra & more', action: 'deleted', actor: 'dashboard',
      }]);
    });

    it('answers 404 for another account\'s credential, and leaves it alone', async () => {
      await Credential.create({ entity: 'reloadly', key: 'default', details: { id: 'i', secret: 's' }, email: other });

      const res = await remove({ entity: 'reloadly', key: 'default' }).expect(404);
      res.body.error.code.should.equal('not_found');

      expect(await Credential.getOne({ email: other, entity: 'reloadly', key: 'default' })).to.be.an('object');
    });

    it('refuses protected entities and incomplete requests', async () => {
      for (const entity of ['api_token', 'whatsapp_registration_pin']) {
        const res = await remove({ entity, key: 'x' }).expect(400);
        res.body.error.code.should.equal('forbidden_entity');
      }
      await remove({ entity: 'reloadly' }).expect(400);
      await remove({}).expect(400);
    });

    it('answers 409 when an ad campaign still references the credential', async () => {
      await Credential.create({ entity: 'facebook_ad_user', key: 'ads', details: { a: 1 }, email });
      await pool.query(
        `INSERT INTO campaigns (userid, name, credentials_key, credentials_entity)
         VALUES ((SELECT id FROM users WHERE email = $1), 'c', 'ads', 'facebook_ad_user')`, [email],
      );
      try {
        const res = await remove({ entity: 'facebook_ad_user', key: 'ads' }).expect(409);
        res.body.error.code.should.equal('in_use');
        res.text.should.not.contain('campaigns');
      } finally {
        await pool.query('DELETE FROM campaigns WHERE userid = (SELECT id FROM users WHERE email = $1)', [email]);
      }
    });
  });
});
