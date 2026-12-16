const crypto = require('crypto');
const express = require('express');
const jsonwebtoken = require('jsonwebtoken');
const request = require('supertest');
const chai = require('chai');
chai.should();

const { Pool } = require('pg');
const { SERVER_JWT: serverConfig, DATABASE_CONFIG } = require('../config');
const { User, ApiKey } = require('../queries');
const { API_KEY_TTL_MS, EMAIL_UNVERIFIED } = require('../api/auth/auth.core');
const { makeAPIToken, generateApiKey } = require('../utils').AuthUtil;
const auth = require('./auth');

const email = 'verified-email-test@vlab.com';
const issuer = 'https://tenant.test/';
const audience = 'test-client-id';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const clientConfig = { secret: publicKey, audience, issuer, algorithms: ['RS256'] };

// An Auth0-style ID token: RS256, the SPA's client id as audience.
const idToken = (claims, key = privateKey) => jsonwebtoken.sign(
  { email, ...claims },
  key,
  { algorithm: 'RS256', audience, issuer, expiresIn: 600 },
);

const app = express()
  .use(auth.makeAuth({ clientConfig, serverConfig }))
  .get('/probe', (req, res) => res.status(200).json({ email: req.user.email || null }))
  .use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err.name === 'UnauthorizedError') return res.status(401).json({ error: { message: 'Invalid Token.' } });
    return res.status(500).end();
  });

const probe = token => request(app)
  .get('/probe')
  .set('Authorization', `Bearer ${token}`);

describe('auth middleware: dashboard tokens need a verified email', () => {
  it('lets a token with email_verified true through, as that user', async () => {
    const res = await probe(idToken({ email_verified: true })).expect(200);
    res.body.email.should.equal(email);
  });

  it('refuses email_verified false with 403 and a machine-readable code', async () => {
    const res = await probe(idToken({ email_verified: false })).expect(403);
    res.body.error.code.should.equal(EMAIL_UNVERIFIED);
    res.body.error.message.should.match(/verify your email/i);
  });

  it('refuses a token with no email_verified claim', async () => {
    const res = await probe(idToken({})).expect(403);
    res.body.error.code.should.equal(EMAIL_UNVERIFIED);
  });

  it('refuses a string "true"', async () => {
    await probe(idToken({ email_verified: 'true' })).expect(403);
  });

  it('still answers a token signed by another key with 401', async () => {
    const { privateKey: otherKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    await probe(idToken({ email_verified: true }, otherKey)).expect(401);
  });

  it('leaves internal service JWTs alone', async () => {
    await probe(await makeAPIToken({})).expect(200);
    await probe(await makeAPIToken({ iat: Math.floor(Date.now() / 1000) })).expect(200);
  });

  describe('fly_ API keys', () => {
    const pool = new Pool(DATABASE_CONFIG);

    before(async () => {
      await User.create({ email });
    });

    after(async () => {
      await pool.query(
        'DELETE FROM api_keys WHERE userid IN (SELECT id FROM users WHERE email = $1)',
        [email],
      );
      await pool.end();
    });

    beforeEach(() => auth.clearCredentialCache());

    it('leaves a live key alone', async () => {
      const { publicId, token, secretHash } = generateApiKey();
      await ApiKey.create({
        email,
        publicId,
        secretHash,
        name: `verified-email-${publicId}`,
        scopes: ['*'],
        expiresAt: new Date(Date.now() + API_KEY_TTL_MS),
        createdVia: 'dashboard',
      });
      const res = await probe(token).expect(200);
      res.body.email.should.equal(email);
    });
  });
});
