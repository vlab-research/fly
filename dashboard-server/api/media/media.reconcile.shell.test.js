'use strict';

/*
 * The reconciler shell over in-memory fakes: which accounts it uploads to,
 * the per-account breaker, one-account runs, and the credentials hook.
 * The database-backed version is media.reconcile.integration.test.js.
 */

const { expect } = require('chai');

const { reconcile, prioritiseActions, takeBudget, settingsFrom, DEFAULT_LIMITS } = require('./media.reconcile');
const { parseMediaProviders } = require('./media.providers');
const { makeAccountSync, SCRIPT } = require('./media.account-sync');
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
  function fakeSpawn() {
    const calls = [];
    const spawn = (cmd, args) => {
      calls.push(args);
      return { on: () => {} };
    };
    return { spawn, calls };
  }

  it('starts a one-account reconcile for a messaging account', () => {
    const { spawn, calls } = fakeSpawn();
    const sync = makeAccountSync({ spawn, enabled: true, log: quiet });
    expect(sync({ entity: 'whatsapp_business', key: '123' })).to.equal(true);
    expect(sync({ entity: 'facebook_page', key: '9' })).to.equal(true);
    expect(calls).to.deep.equal([[SCRIPT, '--account', '123'], [SCRIPT, '--account', '9']]);
  });

  it('does nothing for other credentials, a missing key, or when disabled', () => {
    const { spawn, calls } = fakeSpawn();
    expect(makeAccountSync({ spawn, enabled: true, log: quiet })({ entity: 'typeform_token', key: 'x' })).to.equal(false);
    expect(makeAccountSync({ spawn, enabled: true, log: quiet })({ entity: 'facebook_page' })).to.equal(false);
    expect(makeAccountSync({ spawn, enabled: false, log: quiet })({ entity: 'facebook_page', key: '1' })).to.equal(false);
    expect(calls).to.have.length(0);
  });

  it('survives a spawn that throws', () => {
    const spawn = () => { throw new Error('EAGAIN'); };
    expect(makeAccountSync({ spawn, enabled: true, log: quiet })({ entity: 'facebook_page', key: '1' })).to.equal(false);
  });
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
