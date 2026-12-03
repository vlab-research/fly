'use strict';

const chai = require('chai');
chai.should();
const { makeNumberHealth, makeRegisterNumber, makeConnectD360 } = require('./whatsapp.service');

describe('whatsapp.service: numbers on providers', () => {
  const ROWS = [
    { entity: 'whatsapp_business', key: 'm1', details: { access_token: 'METATOKEN' } },
    { entity: 'whatsapp_business', key: 'd1', details: { provider: '360dialog', access_token: 'D360KEY' } },
    { entity: 'whatsapp_business', key: 't1', details: { provider: 'turn', access_token: 'TURNTOKEN' } },
  ];

  function makeHealth() {
    const calls = { graph: [], d360: [] };
    const numberHealth = makeNumberHealth({
      listAccounts: async () => ROWS,
      healthClient: async (id, token) => { calls.graph.push([id, token]); return { quality_rating: 'GREEN' }; },
      d360Client: {
        healthStatus: async (key, fields) => { calls.d360.push([key, fields]); return { quality_rating: 'YELLOW' }; },
      },
    });
    return { numberHealth, calls };
  }

  it('reads Meta numbers from Graph, 360dialog numbers from /health_status, and Turn from nowhere', async () => {
    const { numberHealth, calls } = makeHealth();
    const { numbers } = await numberHealth({ email: 'me@x.org' });

    calls.graph.should.deep.equal([['m1', 'METATOKEN']]);
    calls.d360.should.have.lengthOf(1);
    calls.d360[0][0].should.equal('D360KEY');
    calls.d360[0][1].should.not.include('throughput');
    numbers.map(n => [n.provider, n.quality_rating]).should.deep.equal([
      ['meta', 'GREEN'], ['360dialog', 'YELLOW'], ['turn', null],
    ]);
    numbers[1].unreported_fields.should.deep.equal(['throughput']);
    numbers[2].error.message.should.include('Turn');
  });

  it('returns no provider key anywhere', async () => {
    const text = JSON.stringify(await makeHealth().numberHealth({ email: 'me@x.org' }));
    ['METATOKEN', 'D360KEY', 'TURNTOKEN'].forEach(word => text.should.not.include(word));
  });

  ['d1', 't1'].forEach(id => {
    it(`refuses to register ${id} without calling Meta or creating a PIN`, async () => {
      const calls = [];
      const touch = name => async () => { calls.push(name); return {}; };
      const registerNumber = makeRegisterNumber({
        listAccounts: async () => ROWS,
        healthClient: touch('health'),
        registerClient: touch('register'),
        pinStore: { get: touch('pin.get'), createIfAbsent: touch('pin.create') },
        randomInt: () => 1,
      });
      const result = await registerNumber({ email: 'me@x.org', phoneNumberId: id });

      result.ok.should.equal(false);
      result.unsupported.should.equal(true);
      result.error.should.include(id);
      calls.should.deep.equal([]);
    });
  });
});

describe('whatsapp.service: makeConnectD360', () => {
  const IDENTITY = { id: '1555000', platform_type: 'CLOUD_API', display_phone_number: '+1 555', verified_name: 'Lab' };
  const WEBHOOK = { baseUrl: 'https://hermes.example/', tokenKey: 'vlab-key' };

  function make({ identity = IDENTITY, existing = null, webhookAnswer = { success: true }, createError = null,
    webhook = WEBHOOK } = {}) {
    const calls = { health: [], create: [], update: [], webhook: [] };
    const connect = makeConnectD360({
      d360Client: {
        healthStatus: async (key, fields) => { calls.health.push([key, fields]); return identity; },
        setWebhook: async (key, config) => { calls.webhook.push([key, config]); return webhookAnswer; },
      },
      accounts: {
        getOwn: async () => existing,
        create: async args => { if (createError) throw createError; calls.create.push(args); },
        update: async args => { calls.update.push(args); },
      },
      webhook,
      isUniqueViolation: e => e.code === '23505',
    });
    return { connect, calls };
  }

  it('stores the key on a new row and sets the webhook with the derived token', async () => {
    const { connect, calls } = make();
    const result = await connect({ email: 'me@x.org', apiKey: '  KEY1  ' });

    result.should.deep.equal({
      ok: true,
      status: 201,
      account: {
        phone_number_id: '1555000',
        display_phone_number: '+1 555',
        verified_name: 'Lab',
        provider: '360dialog',
        webhook_url: 'https://hermes.example/360dialog/1555000',
      },
    });
    calls.health[0][0].should.equal('KEY1');
    calls.create.should.deep.equal([{
      email: 'me@x.org',
      phoneNumberId: '1555000',
      details: {
        provider: '360dialog', access_token: 'KEY1', id: '1555000', display_phone_number: '+1 555', verified_name: 'Lab',
      },
    }]);
    calls.webhook[0][0].should.equal('KEY1');
    calls.webhook[0][1].url.should.equal('https://hermes.example/360dialog/1555000');
    calls.webhook[0][1].headers['X-Vlab-Webhook-Token'].should.match(/^[0-9a-f]{64}$/);
    JSON.stringify(result).should.not.include('KEY1');
  });

  it('rotates the key on the caller\'s existing 360dialog row, keeping its other details', async () => {
    const existing = { details: { provider: '360dialog', access_token: 'OLD', waba_id: 'W' } };
    const { connect, calls } = make({ existing });
    const result = await connect({ email: 'me@x.org', apiKey: 'NEW' });

    result.status.should.equal(200);
    calls.create.should.have.lengthOf(0);
    calls.update[0].details.access_token.should.equal('NEW');
    calls.update[0].details.waba_id.should.equal('W');
  });

  ['meta', 'turn'].forEach(provider => {
    it(`refuses to move a ${provider} number and writes nothing`, async () => {
      const existing = { details: provider === 'meta' ? { access_token: 'M' } : { provider, access_token: 'T' } };
      const { connect, calls } = make({ existing });
      const result = await connect({ email: 'me@x.org', apiKey: 'KEY' });

      result.ok.should.equal(false);
      result.status.should.equal(409);
      result.error.should.include('provider-move');
      calls.update.should.have.lengthOf(0);
      calls.webhook.should.have.lengthOf(0);
    });
  });

  it('answers 409 when another Fly account owns the number', async () => {
    const { connect, calls } = make({ createError: Object.assign(new Error('dup'), { code: '23505' }) });
    const result = await connect({ email: 'me@x.org', apiKey: 'KEY' });
    result.status.should.equal(409);
    result.error.should.include('another Fly account');
    calls.webhook.should.have.lengthOf(0);
  });

  it('refuses an on-premise number and a key 360dialog rejects, writing nothing', async () => {
    const onPrem = make({ identity: { ...IDENTITY, platform_type: 'ON_PREMISE' } });
    (await onPrem.connect({ email: 'me@x.org', apiKey: 'KEY' })).status.should.equal(400);
    onPrem.calls.create.should.have.lengthOf(0);

    const rejected = make({ identity: { error: { code: 401, message: 'Invalid api key' } } });
    const result = await rejected.connect({ email: 'me@x.org', apiKey: 'KEY' });
    result.status.should.equal(400);
    result.error.should.include('Invalid api key');
    rejected.calls.create.should.have.lengthOf(0);
  });

  it('reports a refused webhook as 502 after the row is written, so a retry can fix it', async () => {
    const { connect, calls } = make({ webhookAnswer: { error: { code: 400, message: 'bad url' } } });
    const result = await connect({ email: 'me@x.org', apiKey: 'KEY' });
    result.status.should.equal(502);
    result.error.should.include('bad url').and.include('again');
    result.account.phone_number_id.should.equal('1555000');
    calls.create.should.have.lengthOf(1);
  });

  it('calls nothing without a key or without webhook configuration', async () => {
    const blank = make();
    (await blank.connect({ email: 'me@x.org', apiKey: ' ' })).status.should.equal(400);
    blank.calls.health.should.have.lengthOf(0);

    const unconfigured = make({ webhook: { baseUrl: '', tokenKey: '' } });
    (await unconfigured.connect({ email: 'me@x.org', apiKey: 'KEY' })).status.should.equal(503);
    unconfigured.calls.health.should.have.lengthOf(0);
  });
});
