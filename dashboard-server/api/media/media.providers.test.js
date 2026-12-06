'use strict';

/*
 * Per-provider media: the shared provider spelling, MEDIA_PROVIDERS, which
 * accounts keep handles, and how planReconcile treats providers. Pure.
 */

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');

const { accountProvider, isKnownProvider } = require('../../utils/providers');
const { parseMediaProviders, classifyAccount, DEFAULT_MEDIA_PROVIDERS } = require('./media.providers');
const { planReconcile, handleTtlFor, DEFAULT_RECONCILE_POLICY } = require('./media.core');

const DAY = 24 * 3600 * 1000;

describe('provider spelling (testdata/provider/provider-spellings.json)', () => {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../../../testdata/provider/provider-spellings.json'), 'utf8'),
  );

  it('reads every case the way message-worker does', () => {
    for (const c of fixture.cases) {
      const details = c.raw === null ? {} : { provider: c.raw };
      const provider = accountProvider(details);
      if (c.error) {
        expect(isKnownProvider(provider), JSON.stringify(c.raw)).to.equal(false);
      } else {
        expect(provider, JSON.stringify(c.raw)).to.equal(c.want);
        expect(isKnownProvider(provider)).to.equal(true);
      }
    }
  });

  it('knows exactly the fixture\'s providers', () => {
    fixture.known.forEach(p => expect(isKnownProvider(p)).to.equal(true));
    expect(Object.keys(DEFAULT_MEDIA_PROVIDERS).sort()).to.deep.equal(fixture.known.slice().sort());
  });
});

describe('parseMediaProviders', () => {
  it('unset or empty gives the defaults', () => {
    for (const raw of [undefined, null, '', '  ']) {
      const p = parseMediaProviders(raw);
      expect(p.meta).to.deep.equal({ modes: ['handle', 'link'], handleTtlMs: undefined });
      expect(p.turn).to.deep.equal({ modes: ['handle'], handleTtlMs: 30 * DAY });
      expect(p['360dialog']).to.deep.equal({ modes: ['link'], handleTtlMs: 30 * DAY });
    }
  });

  it('parses the value devops/values ships', () => {
    const raw = fs.readFileSync(path.join(__dirname, '../../../devops/values/production.yaml'), 'utf8')
      .match(/^mediaProviders: &mediaproviders '(.*)'$/m)[1];
    expect(parseMediaProviders(raw)).to.deep.equal(parseMediaProviders(''));
  });

  it('keeps the default for a provider the JSON leaves out', () => {
    const p = parseMediaProviders('{"turn":{"modes":["handle","link"],"handle_ttl":"720h"}}');
    expect(p.turn).to.deep.equal({ modes: ['handle', 'link'], handleTtlMs: 30 * DAY });
    expect(p.meta.modes).to.deep.equal(['handle', 'link']);
  });

  it('reads handle_ttl "none" as never expiring, and an absent one as the default', () => {
    expect(parseMediaProviders('{"turn":{"modes":["handle"],"handle_ttl":"none"}}').turn.handleTtlMs).to.equal(null);
    expect(parseMediaProviders('{"meta":{"modes":["link"]}}').meta.handleTtlMs).to.equal(undefined);
  });

  [
    ['not JSON', '{', /not valid JSON/],
    ['an array', '[]', /JSON object/],
    ['an unknown provider', '{"d360":{"modes":["link"]}}', /unknown provider "d360"/],
    ['an unknown key', '{"turn":{"modes":["handle"],"ttl":"1d"}}', /unknown key "ttl"/],
    ['empty modes', '{"turn":{"modes":[]}}', /at least one/],
    ['no modes', '{"turn":{"handle_ttl":"1d"}}', /at least one/],
    ['an unknown mode', '{"turn":{"modes":["id"]}}', /unknown mode "id"/],
    ['a ttl without a unit', '{"turn":{"modes":["handle"],"handle_ttl":"30"}}', /handle_ttl/],
    ['a numeric ttl', '{"turn":{"modes":["handle"],"handle_ttl":30}}', /handle_ttl/],
    ['a zero ttl', '{"turn":{"modes":["handle"],"handle_ttl":"0d"}}', /handle_ttl/],
  ].forEach(([name, raw, error]) => {
    it(`refuses ${name}`, () => {
      expect(() => parseMediaProviders(raw)).to.throw(error);
    });
  });
});

describe('classifyAccount', () => {
  const providers = parseMediaProviders('');
  const row = (entity, details) => ({ entity, key: 'acc-1', details });

  it('keeps handles for Meta pages and numbers, with access_token', () => {
    expect(classifyAccount(row('facebook_page', { access_token: 't' }), providers)).to.deep.equal({
      ok: true, accountId: 'acc-1', platform: 'messenger', provider: 'meta', token: 't',
    });
    expect(classifyAccount(row('whatsapp_business', { access_token: 't' }), providers)).to.include({
      ok: true, platform: 'whatsapp', provider: 'meta',
    });
  });

  it('keeps handles for a Turn number, reading the key from token', () => {
    expect(classifyAccount(row('whatsapp_business', { provider: 'turn', token: 'k' }), providers)).to.deep.equal({
      ok: true, accountId: 'acc-1', platform: 'whatsapp', provider: 'turn', token: 'k',
    });
  });

  it('skips a link-only provider, an unknown provider, a missing key and a pair with no upload spec', () => {
    const reason = (r, p = providers) => classifyAccount(r, p).reason;
    expect(reason(row('whatsapp_business', { provider: '360dialog', token: 'k' }))).to.equal('link_only');
    expect(reason(row('whatsapp_business', { provider: 'Turn', token: 'k' }))).to.equal('unknown_provider');
    expect(reason(row('whatsapp_business', { provider: 'turn' }))).to.equal('no_token');
    expect(reason(row('facebook_page', { provider: 'turn', token: 'k' }))).to.equal('no_upload_spec');
    expect(reason(row('facebook_page', { access_token: 't' }), parseMediaProviders('{"meta":{"modes":["link"]}}')))
      .to.equal('link_only');
  });

  it('uploads to 360dialog once its modes include handle', () => {
    const p = parseMediaProviders('{"360dialog":{"modes":["handle","link"]}}');
    expect(classifyAccount(row('whatsapp_business', { provider: '360dialog', token: 'k' }), p)).to.include({
      ok: true, provider: '360dialog',
    });
  });
});

describe('handleTtlFor', () => {
  const providers = parseMediaProviders('{"turn":{"modes":["handle"],"handle_ttl":"none"}}');
  const ttls = DEFAULT_RECONCILE_POLICY.ttlMs;

  it('uses the provider\'s handle_ttl, else the platform\'s', () => {
    expect(handleTtlFor('messenger', 'meta', providers, ttls)).to.equal(90 * DAY);
    expect(handleTtlFor('whatsapp', 'meta', providers, ttls)).to.equal(30 * DAY);
    expect(handleTtlFor('whatsapp', 'turn', providers, ttls)).to.equal(null);
    expect(handleTtlFor('whatsapp', '360dialog', providers, ttls)).to.equal(30 * DAY);
    expect(handleTtlFor('instagram', 'meta', providers, ttls)).to.equal(undefined);
  });
});

describe('planReconcile across providers', () => {
  const NOW = new Date(Date.UTC(2026, 5, 1));
  const nowMs = NOW.getTime();
  const UUID = '11111111-1111-1111-1111-111111111111';
  const ASSET = { id: UUID, userid: 'u1' };
  const policy = mediaProviders => Object.assign({}, DEFAULT_RECONCILE_POLICY, { mediaProviders });
  const number = (provider, over) => Object.assign({ userid: 'u1', accountId: 'n1', platform: 'whatsapp', provider }, over);
  const handle = over => Object.assign({
    assetId: UUID, accountId: 'n1', provider: 'meta', platformMediaId: 'mid', uploadedAt: new Date(nowMs - DAY), expiresAt: null,
  }, over);

  it('replaces a handle another provider issued, ahead of any age check', () => {
    const actions = planReconcile(NOW, [ASSET], [number('turn')], [handle()], policy(parseMediaProviders('')));
    expect(actions).to.deep.equal([
      { type: 'refresh', assetId: UUID, accountId: 'n1', platform: 'whatsapp', provider: 'turn', reason: 'provider_changed' },
    ]);
  });

  it('reads a handle row with no provider as meta, the column default', () => {
    const h = handle();
    delete h.provider;
    expect(planReconcile(NOW, [ASSET], [number('meta')], [h], policy(parseMediaProviders('')))).to.deep.equal([]);
    expect(planReconcile(NOW, [ASSET], [number('turn')], [h], policy(parseMediaProviders('')))[0].reason)
      .to.equal('provider_changed');
  });

  it('leaves a frozen account alone: no upload and no prune', () => {
    const frozen = number('360dialog', { frozen: true });
    expect(planReconcile(NOW, [ASSET], [frozen], [handle()], policy(parseMediaProviders('')))).to.deep.equal([]);
    expect(planReconcile(NOW, [ASSET], [frozen], [], policy(parseMediaProviders('')))).to.deep.equal([]);
  });

  it('ages a handle by its provider\'s handle_ttl', () => {
    const old = handle({ provider: 'turn', uploadedAt: new Date(nowMs - 10 * DAY) });
    const short = parseMediaProviders('{"turn":{"modes":["handle"],"handle_ttl":"12d"}}');
    expect(planReconcile(NOW, [ASSET], [number('turn')], [old], policy(short))[0].reason).to.equal('expiring');
    const never = parseMediaProviders('{"turn":{"modes":["handle"],"handle_ttl":"none"}}');
    const ancient = handle({ provider: 'turn', uploadedAt: new Date(nowMs - 400 * DAY) });
    expect(planReconcile(NOW, [ASSET], [number('turn')], [ancient], policy(never))).to.deep.equal([]);
  });
});
