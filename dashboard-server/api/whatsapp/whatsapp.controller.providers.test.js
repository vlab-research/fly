'use strict';

const chai = require('chai');
chai.should();

const { makeHandlers } = require('./whatsapp.controller');

function mockRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) { res.statusCode = code; return res; },
    json(data) { res.body = data; return res; },
  };
  return res;
}

describe('whatsapp.controller: provider numbers', () => {
  const user = { email: 'me@x.org' };

  it('answers 409 when a provider registers the number, not Fly', async () => {
    const handlers = makeHandlers({
      registerNumber: async () => ({ ok: false, unsupported: true, error: 'connected through 360dialog' }),
    });
    const res = mockRes();
    await handlers.postRegisterNumber({ user, body: { phone_number_id: 'd1' } }, res);
    res.statusCode.should.equal(409);
    res.body.should.deep.equal({ error: 'connected through 360dialog' });
  });

  it('passes the api_key to connect and answers with the account', async () => {
    const seen = [];
    const account = { phone_number_id: '1', provider: '360dialog' };
    const handlers = makeHandlers({
      connectD360: async args => { seen.push(args); return { ok: true, status: 201, account }; },
    });
    const res = mockRes();
    await handlers.postConnectD360({ user, body: { api_key: 'KEY' } }, res);
    seen.should.deep.equal([{ email: 'me@x.org', apiKey: 'KEY' }]);
    res.statusCode.should.equal(201);
    res.body.should.deep.equal(account);
  });

  it('answers a refusal with its status and message', async () => {
    const handlers = makeHandlers({
      connectD360: async () => ({ ok: false, status: 409, error: 'already connected' }),
    });
    const res = mockRes();
    await handlers.postConnectD360({ user, body: {} }, res);
    res.statusCode.should.equal(409);
    res.body.error.should.equal('already connected');
  });

  it('answers 500 without echoing an unexpected error', async () => {
    const original = console.error;
    console.error = () => {};
    try {
      const handlers = makeHandlers({ connectD360: async () => { throw new Error('KEY leaked in message'); } });
      const res = mockRes();
      await handlers.postConnectD360({ user, body: { api_key: 'KEY' } }, res);
      res.statusCode.should.equal(500);
      JSON.stringify(res.body).should.not.include('KEY');
    } finally {
      console.error = original;
    }
  });
});
