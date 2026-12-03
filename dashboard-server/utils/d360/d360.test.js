'use strict';

const http = require('http');
const crypto = require('crypto');
const chai = require('chai');
chai.should();

const {
  normaliseResponse, parseIdentity, buildWebhookConfig, buildAccountDetails,
} = require('./d360.core');
const { webhookToken } = require('../provider-webhook');
const { makeD360Client } = require('./d360.util');
const { accountProvider, accountKey } = require('../providers');

describe('providers.core', () => {
  it('reads an absent or empty provider as Meta and keeps any other value', () => {
    accountProvider(undefined).should.equal('meta');
    accountProvider({}).should.equal('meta');
    accountProvider({ provider: '' }).should.equal('meta');
    accountProvider({ provider: '360dialog' }).should.equal('360dialog');
    accountProvider({ provider: 'acme' }).should.equal('acme');
  });

  it('reads the key from access_token, else token, as message-worker does', () => {
    accountKey({ access_token: 'A', token: 'B' }).should.equal('A');
    accountKey({ token: 'B' }).should.equal('B');
    (accountKey({}) === null).should.equal(true);
  });
});

describe('d360.core', () => {
  describe('normaliseResponse', () => {
    it('passes a Graph error and a success body through', () => {
      const graph = { error: { code: 131047, message: 're-engagement' } };
      normaliseResponse(400, graph).should.equal(graph);
      normaliseResponse(200, { id: 'x' }).should.deep.equal({ id: 'x' });
    });

    it('turns 360dialog\'s string error into Graph\'s shape, coded by HTTP status or its own code', () => {
      normaliseResponse(401, { error: 'Invalid api key' })
        .should.deep.equal({ error: { code: 401, message: 'Invalid api key' } });
      normaliseResponse(403, { code: 'insufficient_balance', error: 'no balance' })
        .should.deep.equal({ error: { code: 'insufficient_balance', message: 'no balance' } });
    });

    it('turns a failure with no body into an error carrying the status', () => {
      normaliseResponse(404, null).error.code.should.equal(404);
    });
  });

  describe('parseIdentity', () => {
    it('reads the phone number id of a Cloud API number', () => {
      parseIdentity({ id: 123, platform_type: 'CLOUD_API', display_phone_number: '+1', verified_name: 'L' })
        .should.deep.equal({ ok: true, phoneNumberId: '123', displayPhoneNumber: '+1', verifiedName: 'L' });
    });

    it('refuses other platforms, a missing id and a rejected key', () => {
      parseIdentity({ id: '1', platform_type: 'ON_PREMISE' }).status.should.equal(400);
      parseIdentity({ platform_type: 'CLOUD_API' }).status.should.equal(502);
      const rejected = parseIdentity({ error: { code: 401, message: 'Invalid api key' } });
      rejected.status.should.equal(400);
      rejected.error.should.include('Invalid api key');
      parseIdentity({ error: { code: 500, message: 'down' } }).status.should.equal(502);
    });
  });

  it('derives the webhook token as hex HMAC-SHA256 of the account id', () => {
    const expected = crypto.createHmac('sha256', 'k').update('123').digest('hex');
    webhookToken('k', '123').should.equal(expected);
    // Shared with hermes' signature.rs TOKEN_VECTOR: hermes checks the token
    // dashboard-server sets, so both must derive the same bytes.
    webhookToken('test-key', '108760574464144')
      .should.equal('f3f1eb5b5d0d564d8ce5c332ac23398d03121dd33c155750e77f586a18746b74');
    buildWebhookConfig({ baseUrl: 'https://h.example//', tokenKey: 'k', accountId: '123' }).should.deep.equal({
      url: 'https://h.example/360dialog/123',
      headers: { 'X-Vlab-Webhook-Token': expected },
    });
  });

  it('builds account details with provider 360dialog and the key as access_token', () => {
    buildAccountDetails('KEY', { phoneNumberId: '1', displayPhoneNumber: null, verifiedName: 'L' }).should.deep.equal({
      provider: '360dialog', access_token: 'KEY', id: '1', display_phone_number: null, verified_name: 'L',
    });
  });
});

describe('d360.util: makeD360Client against a local server', () => {
  let server;
  let baseUrl;
  const seen = [];
  let answer = { status: 200, body: '{}' };

  before(done => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, key: req.headers['d360-api-key'], auth: req.headers.authorization, body });
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(answer.body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}/d360/`;
      done();
    });
  });

  after(done => server.close(done));
  beforeEach(() => { seen.length = 0; answer = { status: 200, body: '{}' }; });

  it('sends the key in D360-API-KEY, never in the URL or as Bearer', async () => {
    const client = makeD360Client({ baseUrl });
    await client.healthStatus('SECRETKEY', ['id', 'platform_type']);
    seen[0].method.should.equal('GET');
    seen[0].url.should.equal('/d360/health_status?fields=id%2Cplatform_type');
    seen[0].key.should.equal('SECRETKEY');
    (seen[0].auth === undefined).should.equal(true);
    seen[0].url.should.not.include('SECRETKEY');
  });

  it('posts the webhook config and template payloads as JSON', async () => {
    const client = makeD360Client({ baseUrl });
    await client.setWebhook('K', { url: 'https://h/360dialog/1', headers: { a: 'b' } });
    await client.createTemplate('K', { name: 'n' });
    seen.map(s => [s.method, s.url]).should.deep.equal([
      ['POST', '/d360/v1/configs/webhook'], ['POST', '/d360/message_templates'],
    ]);
    JSON.parse(seen[0].body).url.should.equal('https://h/360dialog/1');
  });

  it('gets and deletes a template by id, deleting with its name', async () => {
    const client = makeD360Client({ baseUrl });
    await client.getTemplate('K', 'h 1');
    await client.deleteTemplate('K', 'h1', 'my_tpl');
    seen.map(s => [s.method, s.url]).should.deep.equal([
      ['GET', '/d360/message_templates/h%201'], ['DELETE', '/d360/message_templates?hsm_id=h1&name=my_tpl'],
    ]);
  });

  it('normalises a string error and a non-JSON failure', async () => {
    const client = makeD360Client({ baseUrl });
    answer = { status: 401, body: '{"error":"Invalid api key"}' };
    (await client.healthStatus('K', ['id'])).should.deep.equal({ error: { code: 401, message: 'Invalid api key' } });
    answer = { status: 502, body: '<html>bad gateway</html>' };
    (await client.healthStatus('K', ['id'])).error.code.should.equal(502);
  });
});
