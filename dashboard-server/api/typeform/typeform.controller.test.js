'use strict';

const proxyquire = require('proxyquire');
const chai = require('chai');
const should = chai.should(); // eslint-disable-line no-unused-vars
const { expect } = chai;

const email = 'typeform-test@vlab.com';

describe('typeform authorize', () => {
  let mode;
  const calls = { create: [], update: [] };

  const Credential = {
    create: async (data) => {
      calls.create.push(data);
      if (mode === 'duplicate') { const e = new Error('dup'); e.code = '23505'; throw e; }
      if (mode === 'fail') { const e = new Error('driver detail'); e.code = 'XX000'; throw e; }
      return data;
    },
    update: async (data) => {
      calls.update.push(data);
      return data;
    },
  };

  const TypeformUtil = {
    TypeformToken: async code => (code === 'good' ? { access_token: 'tf-tok', refresh_token: 'tf-refresh' } : {}),
    makeKey: e => `${e}:typeform`,
  };

  const { authorize } = proxyquire('./typeform.controller', {
    '../../utils': { TypeformUtil },
    '../../queries': { Credential },
  });

  const call = async body => {
    const res = { statusCode: 0, body: null };
    res.status = (s) => { res.statusCode = s; return res; };
    res.json = (b) => { res.body = b; return res; };
    await authorize({ body, user: { email } }, res);
    return res;
  };

  beforeEach(() => {
    mode = 'ok';
    calls.create.length = 0;
    calls.update.length = 0;
  });

  it('400s when no code is sent', async () => {
    const res = await call({});
    res.statusCode.should.equal(400);
    res.body.error.code.should.equal('invalid_request');
  });

  it('502s when Typeform refuses the code, without echoing anything', async () => {
    const res = await call({ code: 'bad' });
    res.statusCode.should.equal(502);
    res.body.error.code.should.equal('typeform_refused');
  });

  /*
   * THE C2 PIN for this route: the OAuth response is stored, but only
   * { ok: true } goes back — the token crosses the API exactly once, on the
   * write that stores it.
   */
  it('stores the token and returns nothing but ok', async () => {
    const res = await call({ code: 'good' });
    res.statusCode.should.equal(201);
    res.body.should.deep.equal({ ok: true });

    calls.create.should.have.lengthOf(1);
    calls.create[0].details.access_token.should.equal('tf-tok');
    expect(new Date(calls.create[0].details.obtained_at).getTime()).to.be.closeTo(Date.now(), 5000);
    expect(JSON.stringify(res.body)).to.not.contain('tf-tok');
  });

  it('replaces the stored token when re-authorizing hits a duplicate row', async () => {
    mode = 'duplicate';
    const res = await call({ code: 'good' });
    res.statusCode.should.equal(200);
    res.body.should.deep.equal({ ok: true });

    calls.update.should.have.lengthOf(1);
    calls.update[0].details.access_token.should.equal('tf-tok');
  });

  it('answers an unexpected failure with a generic internal error', async () => {
    mode = 'fail';
    const res = await call({ code: 'good' });
    res.statusCode.should.equal(500);
    res.body.error.code.should.equal('internal');
    expect(JSON.stringify(res.body)).to.not.contain('driver detail');
  });
});

describe('typeform getForm', () => {
  let outcome;

  const { getForm } = proxyquire('./typeform.controller', {
    './typeform.service': { listForms: async () => outcome() },
  });

  const call = async () => {
    const res = { statusCode: 0, body: null };
    res.status = (s) => { res.statusCode = s; return res; };
    res.json = (b) => { res.body = b; return res; };
    await getForm({ user: { email } }, res);
    return res;
  };

  it('401s when Typeform refuses the stored token, so the dashboard re-authorizes', async () => {
    outcome = async () => {
      const err = new Error('Typeform refused the connected account token');
      err.typeformAuth = true;
      throw err;
    };
    const res = await call();
    res.statusCode.should.equal(401);
    res.body.error.code.should.equal('typeform_reauthorize');
  });

  it('keeps a generic 500 for anything else', async () => {
    outcome = async () => { throw new Error('driver detail'); };
    const res = await call();
    res.statusCode.should.equal(500);
    expect(JSON.stringify(res.body)).to.not.contain('driver detail');
  });
});
