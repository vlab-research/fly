'use strict';

/*
 * Upload requests per (platform, provider), and uploadToPlatform over a fake
 * fetch: no network.
 */

const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();

const { uploadRequest, uploadError, sanitize, UPLOAD_SPECS } = require('./media.upload-specs');

const BASES = { facebook: 'https://graph.test/v20.0', turn: 'https://turn.test', d360: 'https://d360.test' };
const DAY = 24 * 3600 * 1000;

describe('uploadRequest', () => {
  const req = (platform, provider) =>
    uploadRequest({ platform, provider, accountId: '123', token: 'sec ret', baseUrls: BASES });

  it('puts the Meta token in the query, the partners\' in a header', () => {
    expect(req('messenger', 'meta')).to.include({ url: 'https://graph.test/v20.0/me/message_attachments?access_token=sec%20ret' });
    expect(req('messenger', 'meta').headers).to.deep.equal({});
    expect(req('whatsapp', 'meta').url).to.equal('https://graph.test/v20.0/123/media?access_token=sec%20ret');
    expect(req('whatsapp', 'turn')).to.deep.include({ url: 'https://turn.test/v1/media', headers: { Authorization: 'Bearer sec ret' } });
    expect(req('whatsapp', '360dialog')).to.deep.include({ url: 'https://d360.test/media', headers: { 'D360-API-KEY': 'sec ret' } });
  });

  it('has no request for a pair with no spec or no base URL', () => {
    expect(req('messenger', 'turn')).to.equal(null);
    expect(req('instagram', 'meta')).to.equal(null);
    expect(uploadRequest({ platform: 'whatsapp', provider: 'turn', accountId: '1', token: 't', baseUrls: {} })).to.equal(null);
  });

  it('reads each provider\'s media id', () => {
    expect(UPLOAD_SPECS['messenger/meta'].mediaId({ attachment_id: 'a' })).to.equal('a');
    expect(UPLOAD_SPECS['whatsapp/meta'].mediaId({ id: 'w' })).to.equal('w');
    expect(UPLOAD_SPECS['whatsapp/turn'].mediaId({ media: [{ id: 't' }] })).to.equal('t');
    expect(UPLOAD_SPECS['whatsapp/turn'].mediaId({ id: 't2' })).to.equal('t2');
    expect(UPLOAD_SPECS['whatsapp/turn'].mediaId({})).to.equal(undefined);
    expect(UPLOAD_SPECS['whatsapp/360dialog'].mediaId({ id: 'd' })).to.equal('d');
  });
});

describe('uploadError and sanitize', () => {
  it('reads Graph and on-premise error shapes', () => {
    expect(uploadError({ error: { message: 'bad' } })).to.equal('bad');
    expect(uploadError({ errors: [{ title: 'T', details: 'D' }] })).to.equal('D');
    expect(uploadError({ errors: [{ title: 'T' }] })).to.equal('T');
    expect(uploadError(null)).to.equal('empty response');
    expect(uploadError({ id: '1' })).to.equal(null);
  });

  it('removes the token wherever it appears', () => {
    expect(sanitize('GET ?access_token=abc&x=1')).to.equal('GET ?access_token=REDACTED&x=1');
    expect(sanitize('key k-123 refused', 'k-123')).to.equal('key REDACTED refused');
  });
});

describe('uploadToPlatform', () => {
  function load(responseBody, { throws } = {}) {
    const calls = [];
    const fetch = async (url, opts) => {
      calls.push({ url, opts });
      if (throws) throw throws;
      return { json: async () => responseBody };
    };
    const config = { FACEBOOK: { url: 'https://graph.test' }, TURN: { url: 'https://turn.test' }, D360: { url: 'https://d360.test' } };
    const { uploadToPlatform } = proxyquire('./media.platform-upload', { 'node-fetch': fetch, '../../config': config });
    return { uploadToPlatform, calls };
  }

  const file = { buffer: Buffer.from('png'), filename: 'a.png', contentType: 'image/png', mediaType: 'image' };
  const NOW = new Date(Date.UTC(2026, 0, 1));
  const base = { platform: 'whatsapp_business', accountId: 'n1', token: 'k', file, now: NOW };

  it('uploads to Turn with a bearer key and records the provider and expiry', async () => {
    const { uploadToPlatform, calls } = load({ media: [{ id: 'turn-1' }] });
    const out = await uploadToPlatform(Object.assign({ provider: 'turn', ttlMs: 30 * DAY }, base));
    expect(out).to.deep.equal({
      ok: true,
      platform: 'whatsapp',
      provider: 'turn',
      platformMediaId: 'turn-1',
      uploadedAt: NOW,
      expiresAt: new Date(NOW.getTime() + 30 * DAY),
    });
    expect(calls[0].url).to.equal('https://turn.test/v1/media');
    expect(calls[0].opts.headers.Authorization).to.equal('Bearer k');
    expect(calls[0].opts.headers['content-type']).to.match(/^multipart\/form-data/);
  });

  it('writes no expiry for a handle that never expires', async () => {
    const { uploadToPlatform } = load({ id: 'd-1' });
    const out = await uploadToPlatform(Object.assign({ provider: '360dialog', ttlMs: null }, base));
    expect(out).to.include({ ok: true, provider: '360dialog', platformMediaId: 'd-1', expiresAt: null });
  });

  it('refuses an unknown lifetime, a pair with no spec and a missing key, without calling out', async () => {
    const { uploadToPlatform, calls } = load({ id: 'x' });
    expect((await uploadToPlatform(Object.assign({ provider: 'turn', ttlMs: undefined }, base))).error).to.match(/no handle TTL/);
    expect((await uploadToPlatform(Object.assign({}, base, { platform: 'facebook_page', provider: 'turn', ttlMs: DAY }))).error)
      .to.match(/no upload endpoint for messenger\/turn/);
    expect((await uploadToPlatform(Object.assign({}, base, { provider: 'meta', ttlMs: DAY, token: '' }))).error).to.match(/no token/);
    expect(calls).to.have.length(0);
  });

  it('reports a provider error without the key', async () => {
    const { uploadToPlatform } = load({ errors: [{ title: 'Unauthorized', details: 'key k-secret rejected' }] });
    const out = await uploadToPlatform(Object.assign({}, base, { provider: 'turn', ttlMs: DAY, token: 'k-secret' }));
    expect(out).to.deep.equal({ ok: false, error: 'key REDACTED rejected' });
  });

  it('reports a response with no media id', async () => {
    const { uploadToPlatform } = load({ media: [] });
    const out = await uploadToPlatform(Object.assign({ provider: 'turn', ttlMs: DAY }, base));
    expect(out.ok).to.equal(false);
    expect(out.error).to.match(/no media id/);
  });
});
