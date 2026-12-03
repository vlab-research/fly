'use strict';

/*
 * The reconciler shell over in-memory fakes: which accounts it uploads to,
 * the per-account breaker, one-account runs, and the credentials hook.
 * The database-backed version is media.reconcile.integration.test.js.
 */

const { expect } = require('chai');

const { reconcile, prioritiseActions, takeBudget, settingsFrom, DEFAULT_LIMITS } = require('./media.reconcile');
const { parseMediaProviders } = require('./media.providers');
const { makeAccountSync } = require('./media.account-sync');
const { makeService } = require('./media.service');

const NOW = new Date(Date.UTC(2026, 5, 1));
const DAY = 24 * 3600 * 1000;
const providers = parseMediaProviders('');

function uuid(n) {
  return `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
}

function world({ accounts, assets, handles = [] }) {
  const written = [];
  const pruned = [];
  const mediaQuery = {
    listAssetOwners: async () => [{ userid: 'u1', email: 'a@x' }],
    listAssetsForOwner: async () => assets,
    listHandlesForOwner: async () => handles,
    upsertHandle: async h => { written.push(h); return h; },
    deleteHandleIfUnchanged: async h => { pruned.push(h); return true; },
  };
  const credentialQuery = { getMessagingAccounts: async () => accounts };
  const storage = { get: async () => ({ buffer: Buffer.alloc(10) }) };
  return { mediaQuery, credentialQuery, storage, written, pruned };
}

const asset = n => ({
  id: uuid(n), userid: 'u1', byte_size: 10, created: new Date(NOW.getTime() - n * DAY),
  filename: `${n}.png`, mime_type: 'image/png', media_type: 'image',
});
const row = (key, entity, details) => ({ key, entity, details });

function uploader(failFor = []) {
  const calls = [];
  const platformUpload = async args => {
    calls.push(args);
    const now = args.now || NOW;
    if (failFor.includes(args.accountId)) return { ok: false, error: 'refused' };
    return {
      ok: true, platform: args.platform, provider: args.provider, platformMediaId: `${args.accountId}-id`,
      uploadedAt: now, expiresAt: args.ttlMs === null ? null : new Date(now.getTime() + args.ttlMs),
    };
  };
  return { platformUpload, calls };
}

const quiet = () => {};

describe('reconcile across providers', () => {
  it('uploads to Meta and Turn accounts and skips link-only, unknown and keyless ones', async () => {
    const w = world({
      assets: [asset(1)],
      accounts: [
        row('page', 'facebook_page', { access_token: 'p' }),
        row('turn', 'whatsapp_business', { provider: 'turn', token: 't' }),
        row('d360', 'whatsapp_business', { provider: '360dialog', token: 'd' }),
        row('odd', 'whatsapp_business', { provider: 'Turn', token: 'x' }),
        row('nokey', 'whatsapp_business', { provider: 'turn' }),
      ],
      handles: [{ asset_id: uuid(1), account_id: 'd360', provider: 'meta', platform_media_id: 'old', uploaded_at: NOW, expires_at: null }],
    });
    const up = uploader();
    const summary = await reconcile(Object.assign({}, w, { platformUpload: up.platformUpload, mediaProviders: providers, now: NOW, log: quiet }));

    expect(up.calls.map(c => [c.accountId, c.provider, c.token]).sort()).to.deep.equal([['page', 'meta', 'p'], ['turn', 'turn', 't']]);
    expect(up.calls.find(c => c.provider === 'turn').ttlMs).to.equal(30 * DAY);
    expect(w.written.map(h => [h.accountId, h.provider]).sort()).to.deep.equal([['page', 'meta'], ['turn', 'turn']]);
    expect(w.pruned, 'a frozen account keeps its handles').to.deep.equal([]);
    expect(summary).to.include({ accountsSkipped: 3, created: 2, failed: 0 });
  });

  it('replaces the Meta handles of a number that moved to Turn first', async () => {
    const w = world({
      assets: [asset(1), asset(2)],
      accounts: [row('n1', 'whatsapp_business', { provider: 'turn', token: 't' })],
      handles: [{ asset_id: uuid(2), account_id: 'n1', provider: 'meta', platform_media_id: 'meta-id', uploaded_at: NOW, expires_at: new Date(NOW.getTime() + 20 * DAY) }],
    });
    const up = uploader();
    const summary = await reconcile(Object.assign({}, w, {
      platformUpload: up.platformUpload, mediaProviders: providers, now: NOW, log: quiet, limits: { maxActions: 1 },
    }));
    expect(up.calls.map(c => c.accountId + '/' + c.provider)).to.deep.equal(['n1/turn']);
    expect(w.written[0]).to.include({ assetId: uuid(2), provider: 'turn', platformMediaId: 'n1-id' });
    expect(summary).to.include({ refreshed: 1, deferred: 1 });
  });

  it('stops uploading to an account that keeps failing and gives its share to the next', async () => {
    const assets = [1, 2, 3, 4, 5, 6].map(asset);
    const w = world({
      assets,
      accounts: [
        row('bad', 'whatsapp_business', { provider: 'turn', token: 't' }),
        row('good', 'facebook_page', { access_token: 'p' }),
      ],
    });
    const up = uploader(['bad']);
    const summary = await reconcile(Object.assign({}, w, {
      platformUpload: up.platformUpload, mediaProviders: providers, now: NOW, log: quiet,
      limits: { maxActions: 8, accountFailures: 3 },
    }));
    expect(up.calls.filter(c => c.accountId === 'bad')).to.have.length(3);
    expect(up.calls.filter(c => c.accountId === 'good')).to.have.length(5);
    expect(summary).to.include({ accountsBroken: 1, failed: 3, created: 5 });
    // 12 planned: 3 failed, 5 created, 3 of bad's dropped, 1 of good's deferred.
    expect(summary.deferred).to.equal(1);
  });

  it('reconciles one account only when asked', async () => {
    const w = world({
      assets: [asset(1)],
      accounts: [row('page', 'facebook_page', { access_token: 'p' }), row('turn', 'whatsapp_business', { provider: 'turn', token: 't' })],
    });
    const up = uploader();
    const summary = await reconcile(Object.assign({}, w, {
      platformUpload: up.platformUpload, mediaProviders: providers, now: NOW, log: quiet, only: { accountId: 'turn' },
    }));
    expect(up.calls.map(c => c.accountId)).to.deep.equal(['turn']);
    expect(summary).to.include({ only: 'turn', planned: 1 });

    const none = await reconcile(Object.assign({}, w, {
      platformUpload: up.platformUpload, mediaProviders: providers, now: NOW, log: quiet, only: { accountId: 'elsewhere' },
    }));
    expect(none).to.include({ owners: 0, planned: 0 });
  });
});

describe('prioritiseActions and takeBudget', () => {
  const assets = new Map([[uuid(1), { byteSize: 10, created: NOW }], [uuid(2), { byteSize: 10, created: NOW }]]);
  const act = (assetId, reason) => ({ type: 'refresh', assetId, accountId: 'a', reason });

  it('ranks provider_changed before expiring', () => {
    const { todo } = prioritiseActions([act(uuid(1), 'expiring'), act(uuid(2), 'provider_changed')], assets, new Map(), DEFAULT_LIMITS);
    expect(todo.map(a => a.reason)).to.deep.equal(['provider_changed', 'expiring']);
  });

  it('charges what earlier rounds used', () => {
    const ordered = [act(uuid(1), 'missing'), act(uuid(2), 'missing')];
    expect(takeBudget(ordered, assets, { maxActions: 2, maxBytes: 100 }, { actions: 1, bytes: 0 }).todo).to.have.length(1);
    expect(takeBudget(ordered, assets, { maxActions: 9, maxBytes: 15 }, { actions: 1, bytes: 10 }).todo).to.have.length(0);
  });
});

describe('settingsFrom', () => {
  it('reads MEDIA_RECONCILE and refuses a margin with no unit', () => {
    const { policy, limits } = settingsFrom({ refreshMargin: '48h', maxActions: '5', prune: false });
    expect(policy).to.include({ refreshMarginMs: 48 * 3600 * 1000, prune: false });
    expect(limits).to.include({ maxActions: 5, accountFailures: DEFAULT_LIMITS.accountFailures });
    expect(() => settingsFrom({ refreshMargin: '72' })).to.throw(/not a duration/);
  });
});

describe('makeAccountSync', () => {
  const page = key => ({ entity: 'facebook_page', key, details: { access_token: 't' } });

  function runner() {
    const runs = [];
    let active = 0;
    let maxActive = 0;
    const run = async key => {
      runs.push(key);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setImmediate(resolve));
      active -= 1;
    };
    return { run, runs, max: () => maxActive };
  }

  it('runs one account at a time and coalesces a key written while queued', async () => {
    const r = runner();
    const { sync, idle } = makeAccountSync({ run: r.run, mediaProviders: providers, enabled: true, log: quiet });
    ['1', '2', '3', '2', '3'].forEach(k => expect(sync(page(k))).to.equal(true));
    await idle();
    expect(r.runs).to.deep.equal(['1', '2', '3']);
    expect(r.max()).to.equal(1);
  });

  it('runs a key again when it is written after its run started', async () => {
    const r = runner();
    const { sync, idle } = makeAccountSync({ run: r.run, mediaProviders: providers, enabled: true, log: quiet });
    sync(page('1'));
    await Promise.resolve();
    sync(page('1'));
    await idle();
    expect(r.runs).to.deep.equal(['1', '1']);
  });

  it('skips other credentials, accounts that keep no handles, and everything when disabled', async () => {
    const r = runner();
    const on = makeAccountSync({ run: r.run, mediaProviders: providers, enabled: true, log: quiet });
    expect(on.sync({ entity: 'typeform_token', key: 'x', details: { access_token: 't' } })).to.equal(false);
    expect(on.sync({ entity: 'facebook_page', details: { access_token: 't' } })).to.equal(false);
    expect(on.sync({ entity: 'whatsapp_business', key: 'd', details: { provider: '360dialog', token: 'k' } })).to.equal(false);
    expect(on.sync({ entity: 'whatsapp_business', key: 'n', details: { provider: 'turn' } })).to.equal(false);
    const off = makeAccountSync({ run: r.run, mediaProviders: providers, enabled: false, log: quiet });
    expect(off.sync(page('1'))).to.equal(false);
    await on.idle();
    expect(r.runs).to.deep.equal([]);
  });

  it('keeps draining after a run fails', async () => {
    const runs = [];
    const run = async key => { runs.push(key); if (key === '1') throw new Error('db down'); };
    const { sync, idle } = makeAccountSync({ run, mediaProviders: providers, enabled: true, log: quiet });
    sync(page('1'));
    sync(page('2'));
    await idle();
    expect(runs).to.deep.equal(['1', '2']);
  });
});

describe('partner keys never reach Graph', () => {
  // Every path that uploads goes through classifyAccount and uploadToPlatform;
  // this drives both fan-out and the reconciler with real upload code over a
  // fake fetch and checks where each key went.
  const proxyquire = require('proxyquire').noCallThru();
  const GRAPH = 'https://graph.test';

  function realUpload() {
    const calls = [];
    const fetch = async (url, opts) => {
      calls.push({ url, headers: opts.headers });
      return { json: async () => ({ id: 'x', attachment_id: 'x', media: [{ id: 'x' }] }) };
    };
    const config = { FACEBOOK: { url: GRAPH }, TURN: { url: 'https://turn.test' }, D360: { url: 'https://d360.test' } };
    const { uploadToPlatform } = proxyquire('./media.platform-upload', { 'node-fetch': fetch, '../../config': config });
    return { uploadToPlatform, calls };
  }

  const accounts = [
    row('page', 'facebook_page', { access_token: 'meta-page-key' }),
    row('wa', 'whatsapp_business', { access_token: 'meta-wa-key' }),
    row('turn', 'whatsapp_business', { provider: 'turn', token: 'turn-key' }),
    row('d360', 'whatsapp_business', { provider: '360dialog', access_token: 'd360-key' }),
    row('odd', 'whatsapp_business', { provider: 'cloud', access_token: 'odd-key' }),
  ];
  const handlesOn = parseMediaProviders('{"360dialog":{"modes":["handle","link"]}}');

  function assertKeysStayHome(calls) {
    for (const c of calls) {
      const flat = c.url + JSON.stringify(c.headers);
      if (c.url.startsWith(GRAPH)) {
        expect(flat).to.not.match(/turn-key|d360-key|odd-key/);
      } else {
        expect(flat).to.not.match(/meta-page-key|meta-wa-key/);
      }
    }
    expect(calls.some(c => c.url.startsWith(GRAPH) && /odd-key/.test(c.url))).to.equal(false);
  }

  for (const [name, mediaProviders] of [['default modes', providers], ['360dialog with handles', handlesOn]]) {
    it(`in fan-out and the reconciler (${name})`, async () => {
      const up = realUpload();
      const w = world({ assets: [asset(1)], accounts });
      const service = makeService({
        credentialQuery: w.credentialQuery, mediaQuery: w.mediaQuery, storage: {}, platformUpload: up.uploadToPlatform, mediaProviders,
      });
      await service.fanOutHandles({ email: 'a@x', assetId: uuid(1), file: { buffer: Buffer.from('x'), filename: 'x.png', contentType: 'image/png', mediaType: 'image' } });
      await reconcile(Object.assign({}, world({ assets: [asset(2)], accounts }), {
        platformUpload: up.uploadToPlatform, mediaProviders, now: NOW, log: quiet,
      }));
      expect(up.calls.filter(c => c.url.startsWith(GRAPH))).to.have.length(4);
      assertKeysStayHome(up.calls);
    });
  }
});

describe('fanOutHandles across providers', () => {
  it('uploads only to accounts that keep handles', async () => {
    const w = world({
      assets: [],
      accounts: [
        row('page', 'facebook_page', { access_token: 'p' }),
        row('turn', 'whatsapp_business', { provider: 'turn', token: 't' }),
        row('d360', 'whatsapp_business', { provider: '360dialog', token: 'd' }),
      ],
    });
    const up = uploader();
    const service = makeService({
      credentialQuery: w.credentialQuery, mediaQuery: w.mediaQuery, storage: {}, platformUpload: up.platformUpload, mediaProviders: providers,
    });
    const out = await service.fanOutHandles({ email: 'a@x', assetId: uuid(1), file: {} });
    expect(out).to.deep.equal({ attempted: 2, succeeded: 2, failed: 0 });
    expect(w.written.map(h => h.provider).sort()).to.deep.equal(['meta', 'turn']);
  });
});
