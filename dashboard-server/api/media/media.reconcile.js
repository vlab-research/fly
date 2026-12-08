'use strict';

/*
 * The media handle reconciler (planning/media-abstraction.md §2, §7, §11.3).
 *
 * A RECONCILER, NOT A REFRESHER.
 *
 *   Desired state: one fresh handle per (asset × each of its owner's messaging
 *                  accounts).
 *   Actual state:  the rows in media_handle.
 *
 * This closes the gap, and ONE MECHANISM COVERS THREE CASES: a handle nearing
 * the end of its life, an account connected after the asset was uploaded, and
 * the partial fan-out failures that upload time is allowed to leave behind
 * precisely because this exists. That is what lets fan-out be a best-effort
 * warm-the-cache step rather than something that has to be reliable while a
 * researcher waits.
 *
 * THE DECISION LAYER IS NOT HERE. `planReconcile` in media.core.js is pure and
 * clock-injected and already tested; this file is the imperative shell around
 * it — read state, ask the core what to do, do it, report. The one piece of
 * logic that lives here is `prioritiseActions`, and it is pure for the same
 * reason: which work gets deferred under a cap is a decision, and a decision
 * you cannot test without a clock and a Meta account is a decision nobody
 * checks.
 *
 * AGE IS THE MECHANISM; ERRORS ARE NOT. There is deliberately no error-driven
 * invalidation (§8.4, settled by §11.2). Meta documents no error code for an
 * expired or nonexistent media id, and the nearest one is an explicit catch-all
 * merging permanent and transient causes. Classifying against a guessed taxonomy
 * bulk-invalidates good handles and triggers a re-upload storm. A platform
 * upload that fails here is logged and dropped; the next tick retries it.
 *
 * FAILURE IS NOT FATAL. A handle is always an optimisation, never a requirement
 * — every asset has a public URL we control, so every failure in this file
 * degrades to a URL send rather than a failed message (§13). One dead token,
 * one unreadable object, one owner whose credentials are broken: logged,
 * counted, and the run continues.
 */

const { planReconcile, DEFAULT_RECONCILE_POLICY, parseDuration } = require('./media.core');
const { classifyAccount } = require('./media.providers');
const { uploadHandle } = require('./media.handles');
const { log } = require('../../lib/log');

// --------------------------------------------------------------------------
// Bounds
// --------------------------------------------------------------------------
//
// WHY THERE IS A BOUND AT ALL. Desired state is assets × accounts, which grows
// multiplicatively, and one production user has 29 messaging accounts (§11.1b).
// Every action is a file upload to Meta of up to 100 MB, so "reconcile
// everything" is not a run, it is an incident: connecting one account for that
// user turns every asset they own into an upload, all in one tick.
//
// TWO BOUNDS, because count alone is the wrong unit. 200 actions is a few
// seconds of small images or 20 GB of documents, and only one of those is
// survivable. The byte budget is what actually bounds the cost, and the count
// bound is what bounds the number of round trips to Meta.
const DEFAULT_LIMITS = {
  // Actions (platform uploads) per run. Steady state is far below this: with
  // 90/30-day TTLs and an hourly tick, refreshes arrive a handful at a time.
  // The cap only bites on a burst — a newly connected account backfilling an
  // existing library — and a burst is exactly what should be spread over ticks
  // rather than fired at Meta at once.
  maxActions: 200,
  // Bytes re-uploaded per run. 512 MB is roughly the 29-account user's 16 MB
  // video fanned out once, so even the worst documented case makes progress in
  // one tick instead of deadlocking.
  maxBytes: 512 * 1024 * 1024,
  // How many deferred actions to name in the summary before summarising the
  // rest. Naming SOME is the point (§10): a silent cap reads as "covered
  // everything" when it did not.
  logDeferred: 20,
  // Consecutive upload failures after which one account gets no more uploads
  // this run. A revoked key or a provider that refuses uploads would otherwise
  // spend the whole action budget on one account; its unused share goes to the
  // accounts after it.
  accountFailures: 3,
};

// Urgency classes, most urgent first. This ordering is the whole anti-
// starvation design, so it is worth being explicit about why it is this way:
//
//   'provider_changed' — the account moved provider (say Meta to Turn) and its
//                handles belong to the old one. On a handle-only provider every
//                send of this asset is failing NOW, so this goes first.
//   'expiring' — a handle that WORKS TODAY and stops working soon. Refreshing
//                it PREVENTS a degradation.
//   'dead'     — platform_media_id IS NULL. Already degrading.
//   'missing'  — no handle at all. Already degrading, and has been since upload.
//
// On a provider that also sends by link, both degraded classes are already
// sending by URL, which is correct and invisible to the respondent, so they
// wait behind the one that is not yet degraded. Refreshes cannot starve creates
// over time because a refreshed handle is not due again for a full TTL.
const REASON_RANK = { provider_changed: 0, expiring: 1, dead: 2, missing: 3 };

// A NUL separator, not a space or a dash: account ids are page ids and phone
// number ids, and while none of them contains a NUL, guessing that none of
// them contains a printable separator is how two distinct handles quietly
// collapse into one map entry.
const KEY_SEP = '\u0000';

function handleKey(assetId, accountId) {
  return `${assetId}${KEY_SEP}${accountId}`;
}

function toMs(value) {
  if (value === null || value === undefined) return null;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

/**
 * Orders the planned actions by urgency and splits them against the per-run
 * bounds. PURE.
 *
 * PRUNES ARE NEVER DEFERRED. A prune is a single DELETE — no bytes fetched, no
 * upload, no Meta round trip — so charging it against a budget that exists to
 * limit uploads would defer cheap correctness behind expensive work.
 *
 * THE BUDGET CUT IS A TAIL, NOT A FILTER. When the next action does not fit the
 * byte budget we stop, rather than skipping it to squeeze in smaller ones
 * behind it. Skipping would reorder by size and starve large assets forever;
 * stopping means the next tick starts at the same place, finds the head already
 * done, and advances. The very first action is always allowed through even if
 * it alone exceeds the budget, so a single oversized asset cannot deadlock the
 * queue.
 *
 * @param {Array} actions - from planReconcile
 * @param {Map<string,{byteSize:number, created:*}>} assets - by asset id
 * @param {Map<string,{uploadedAt:*, expiresAt:*}>} handles - by handleKey()
 * @param {{maxActions:number, maxBytes:number}} limits
 * @returns {{prunes:Array, todo:Array, deferred:Array}}
 */
function prioritiseActions(actions, assets, handles, limits) {
  const max = Object.assign({}, DEFAULT_LIMITS, limits || {});

  const prunes = [];
  const uploads = [];
  for (const a of actions || []) {
    if (a.type === 'prune') prunes.push(a);
    else uploads.push(a);
  }

  const sortKey = a => {
    const rank = REASON_RANK[a.reason] !== undefined ? REASON_RANK[a.reason] : 9;
    const expiring = a.reason === 'expiring';
    // Within 'expiring', soonest death first — and it must be expires_at, not
    // uploaded_at: a WhatsApp handle (30 days) uploaded 28 days ago is more
    // urgent than a Messenger one (90 days) uploaded 60 days ago, and ordering
    // on upload time gets that backwards.
    const handle = handles.get(handleKey(a.assetId, a.accountId));
    const asset = assets.get(a.assetId);
    const when = expiring
      ? (handle && (toMs(handle.expiresAt) !== null ? toMs(handle.expiresAt) : toMs(handle.uploadedAt)))
      // Longest-waiting asset first, so an asset that has never had a handle
      // does not sit behind newer uploads on every tick.
      : (asset && toMs(asset.created));
    return [rank, when === null || when === undefined ? 0 : when, a.assetId, a.accountId];
  };

  const keyed = uploads.map(a => ({ a, k: sortKey(a) }));
  keyed.sort((x, y) => {
    for (let i = 0; i < 4; i++) {
      if (x.k[i] < y.k[i]) return -1;
      if (x.k[i] > y.k[i]) return 1;
    }
    return 0;
  });

  const { todo, deferred } = takeBudget(keyed.map(k => k.a), assets, max, { actions: 0, bytes: 0 });
  return { prunes, todo, deferred };
}

/**
 * Splits ordered upload actions into what fits the remaining budget and the
 * tail that does not. PURE. `used` is what earlier rounds of this run spent;
 * the first action of a run always fits (see prioritiseActions).
 *
 * @param {Array} ordered - upload actions, most urgent first
 * @param {Map<string,{byteSize:number}>} assets - by asset id
 * @param {{maxActions:number, maxBytes:number}} limits
 * @param {{actions:number, bytes:number}} used
 * @returns {{todo:Array, deferred:Array}}
 */
function takeBudget(ordered, assets, limits, used) {
  const todo = [];
  const deferred = [];
  let count = used.actions;
  let bytes = used.bytes;
  let full = false;
  for (const a of ordered) {
    const asset = assets.get(a.assetId);
    const size = asset && Number(asset.byteSize) ? Number(asset.byteSize) : 0;
    const overCount = count >= limits.maxActions;
    const overBytes = count > 0 && bytes + size > limits.maxBytes;
    if (full || overCount || overBytes) {
      full = true;
      deferred.push(a);
      continue;
    }
    count += 1;
    bytes += size;
    todo.push(a);
  }
  return { todo, deferred };
}

// --------------------------------------------------------------------------
// The shell
// --------------------------------------------------------------------------

function defaultLog(level, message, fields) {
  log[level](fields || {}, message);
}

/**
 * Reads one owner's desired and actual state.
 *
 * Returns null when the owner cannot be read at all — a broken credentials row
 * or a query failure for one researcher must not take the whole run down, and
 * the next tick retries them.
 */
async function readOwner({ owner, mediaQuery, credentialQuery, log }) {
  try {
    const [accounts, assets, handles] = await Promise.all([
      credentialQuery.getMessagingAccounts({ email: owner.email }),
      mediaQuery.listAssetsForOwner({ userid: owner.userid }),
      mediaQuery.listHandlesForOwner({ userid: owner.userid }),
    ]);
    return { accounts: accounts || [], assets: assets || [], handles: handles || [] };
  } catch (e) {
    log('error', 'could not read state for owner', { userid: owner.userid, err: e });
    return null;
  }
}

/**
 * Runs one reconciliation pass.
 *
 * IDEMPOTENT. Apply what this returns, run it again against the same state with
 * the same clock, and it does nothing: `planReconcile` produces no actions for a
 * handle that is fresh, and every write is an upsert on the primary key
 * (asset_id, account_id), so even a duplicated action converges rather than
 * accumulating.
 *
 * SAFE TO RUN ALONGSIDE AN UPLOAD FANNING OUT, OR ANOTHER PASS. The one
 * read-then-write window that matters is the prune, and it is closed by
 * matching on the `uploaded_at` the snapshot read (see deleteHandleIfUnchanged).
 * A refresh racing another writer writes the same shape of row twice and the
 * later write wins, so the only cost of losing that race is a wasted upload.
 *
 * @param {Object} deps
 * @param {Object} deps.mediaQuery       - listAssetOwners, listAssetsForOwner, listHandlesForOwner, upsertHandle, deleteHandleIfUnchanged
 * @param {Object} deps.credentialQuery  - getMessagingAccounts
 * @param {Object} deps.storage          - { get } — the bytes are re-uploaded, so they must be read back
 * @param {Function} deps.platformUpload - uploadToPlatform from ./media.platform-upload
 * @param {Object} deps.mediaProviders   - parsed MEDIA_PROVIDERS (config)
 * @param {Object} [deps.only]           - { accountId, email? }: reconcile this one account
 * @param {Date} [deps.now]              - injected clock
 * @param {Object} [deps.policy]         - defaults to DEFAULT_RECONCILE_POLICY
 * @param {Object} [deps.limits]         - defaults to DEFAULT_LIMITS
 * @param {Function} [deps.log]          - (level, message, fields)
 * @returns {Promise<Object>} the summary that gets logged
 */
async function reconcile({
  mediaQuery,
  credentialQuery,
  storage,
  platformUpload,
  mediaProviders,
  only,
  now,
  policy,
  limits,
  log,
}) {
  const clock = now instanceof Date ? now : new Date();
  const pol = Object.assign({}, policy || DEFAULT_RECONCILE_POLICY, { mediaProviders });
  const max = Object.assign({}, DEFAULT_LIMITS, limits || {});
  const say = log || defaultLog;
  const onlyAccount = only && only.accountId ? String(only.accountId) : null;

  const summary = {
    owners: 0,
    ownersFailed: 0,
    assets: 0,
    accounts: 0,
    accountsSkipped: 0,
    accountsBroken: 0,
    handles: 0,
    planned: 0,
    created: 0,
    refreshed: 0,
    pruned: 0,
    failed: 0,
    deferred: 0,
    deferredBytes: 0,
    bytesUploaded: 0,
  };
  if (onlyAccount) summary.only = onlyAccount;

  // ---- 1. Read the world -------------------------------------------------
  //
  // Rows, not bytes: three indexed queries per owner returning small rows. The
  // expensive thing is the uploads, and those are what the bounds limit. If the
  // asset count ever grows past what one pass can hold in memory, the shape to
  // reach for is paging this loop by owner — the plan and the bounds below
  // already work per-owner.
  const allOwners = (await mediaQuery.listAssetOwners()) || [];
  const owners = only && only.email ? allOwners.filter(o => o.email === only.email) : allOwners;
  const assetIndex = new Map();   // assetId -> {byteSize, created, filename, mimeType, mediaType}
  const handleIndex = new Map();  // handleKey -> {uploadedAt, expiresAt}
  const accountIndex = new Map(); // accountId -> classifyAccount result
  const skippedLogged = new Set();
  let actions = [];

  for (const owner of owners) {
    const state = await readOwner({ owner, mediaQuery, credentialQuery, log: say });
    if (!state) {
      summary.ownersFailed += 1;
      continue;
    }
    if (onlyAccount && !state.accounts.some(a => String(a.key) === onlyAccount)) continue;

    summary.owners += 1;
    summary.assets += state.assets.length;
    summary.accounts += state.accounts.length;
    summary.handles += state.handles.length;

    for (const asset of state.assets) {
      assetIndex.set(String(asset.id).toLowerCase(), {
        byteSize: Number(asset.byte_size),
        created: asset.created,
        filename: asset.filename,
        mimeType: asset.mime_type,
        mediaType: asset.media_type,
      });
    }
    for (const h of state.handles) {
      handleIndex.set(handleKey(String(h.asset_id).toLowerCase(), String(h.account_id)), {
        uploadedAt: h.uploaded_at,
        expiresAt: h.expires_at,
      });
    }

    const classified = state.accounts.map(account => classifyAccount(account, mediaProviders));
    for (const c of classified) {
      accountIndex.set(c.accountId, c);
      if (!c.ok && !skippedLogged.has(c.accountId)) {
        skippedLogged.add(c.accountId);
        summary.accountsSkipped += 1;
        say('info', 'no handles kept for account', {
          account_id: c.accountId,
          reason: c.reason,
          platform: c.platform,
          provider: c.provider,
        });
      }
    }

    // ---- 2. Decide (pure) ----
    const accountsForPlan = classified.map(c => ({
      userid: owner.userid,
      accountId: c.accountId,
      platform: c.platform,
      provider: c.provider,
      frozen: !c.ok,
    }));
    const planned = planReconcile(clock, state.assets, accountsForPlan, state.handles, pol);
    actions = actions.concat(onlyAccount ? planned.filter(a => a.accountId === onlyAccount) : planned);
  }

  summary.planned = actions.length;

  // ---- 3. Prioritise (pure) ----------------------------------------------
  const { prunes, todo: firstRound, deferred: firstDeferred } = prioritiseActions(
    actions,
    assetIndex,
    handleIndex,
    max,
  );

  // ---- 4. Prune (cheap, never deferred) ----------------------------------
  for (const action of prunes) {
    const existing = handleIndex.get(handleKey(action.assetId, action.accountId));
    try {
      const gone = await mediaQuery.deleteHandleIfUnchanged({
        assetId: action.assetId,
        accountId: action.accountId,
        uploadedAt: existing && existing.uploadedAt,
      });
      if (gone) summary.pruned += 1;
      // No `else`, deliberately: a miss means the row changed under us — the
      // credential came back and fan-out rewrote the handle — and leaving that
      // fresh handle alone is the correct outcome, not a failure.
    } catch (e) {
      summary.failed += 1;
      say('warn', 'prune failed', { asset_id: action.assetId, account_id: action.accountId, err: e });
    }
  }

  // ---- 5. Upload, in rounds ------------------------------------------------
  //
  // Each round runs what fits the budget. An account that fails
  // `accountFailures` times in a row is broken for the rest of the run; its
  // remaining actions are dropped without being charged, and the next round
  // spends what they would have cost on the deferred tail. Rounds end when a
  // round breaks no new account, so this is at most one round per account.
  const broken = new Set();
  const streak = new Map();
  const used = { actions: 0, bytes: 0 };
  let round = firstRound;
  let deferred = firstDeferred;

  while (round.length) {
    const brokenBefore = broken.size;
    await runRound(round);
    if (broken.size === brokenBefore) break;
    ({ todo: round, deferred } = takeBudget(
      deferred.filter(a => !broken.has(a.accountId)),
      assetIndex,
      max,
      used,
    ));
  }
  deferred = deferred.filter(a => !broken.has(a.accountId));
  summary.accountsBroken = broken.size;

  // Grouped by asset so the bytes are fetched ONCE and re-used across that
  // asset's accounts. For the 29-account user that is 1 storage read instead of
  // 29, and it is why the byte budget is charged per upload (the cost to the
  // provider) rather than per fetch.
  async function runRound(batch) {
    const byAsset = new Map();
    for (const action of batch) {
      if (!byAsset.has(action.assetId)) byAsset.set(action.assetId, []);
      byAsset.get(action.assetId).push(action);
    }

    for (const [assetId, group] of byAsset) {
      const live = group.filter(a => !broken.has(a.accountId));
      if (!live.length) continue;
      const asset = assetIndex.get(assetId);

      let buffer;
      try {
        ({ buffer } = await storage.get({ assetId }));
      } catch (e) {
        // Not fatal to the run (§13). The object may be genuinely missing, or
        // MinIO may be briefly unavailable; the next tick retries.
        summary.failed += live.length;
        used.actions += live.length;
        say('warn', 'could not fetch bytes for asset', { asset_id: assetId, err: e });
        continue;
      }

      const file = {
        buffer,
        filename: asset.filename,
        contentType: asset.mimeType,
        mediaType: asset.mediaType,
      };

      for (const action of group) {
        if (broken.has(action.accountId)) continue;
        used.actions += 1;
        used.bytes += buffer.length;
        try {
          await uploadHandle({
            account: accountIndex.get(action.accountId),
            assetId,
            file,
            platformUpload,
            mediaQuery,
            mediaProviders,
            platformTtls: pol.ttlMs,
            now: clock,
          });
          streak.delete(action.accountId);
          if (action.type === 'create') summary.created += 1;
          else summary.refreshed += 1;
          summary.bytesUploaded += buffer.length;
        } catch (e) {
          summary.failed += 1;
          const failures = (streak.get(action.accountId) || 0) + 1;
          streak.set(action.accountId, failures);
          say('warn', 'action failed', {
            action: action.type,
            reason: action.reason,
            asset_id: assetId,
            account_id: action.accountId,
            platform: action.platform,
            provider: action.provider,
            err: e,
          });
          if (failures >= max.accountFailures) {
            broken.add(action.accountId);
            say('warn', 'account failed uploads in a row; skipping it for this run', { account_id: action.accountId, failures });
          }
        }
      }
    }
  }

  summary.deferred = deferred.length;
  summary.deferredBytes = deferred.reduce((n, a) => {
    const asset = assetIndex.get(a.assetId);
    return n + (asset && Number(asset.byteSize) ? Number(asset.byteSize) : 0);
  }, 0);

  // ---- 6. Report -----------------------------------------------------------
  //
  // The deferral list is named, not just counted. A silent cap reads as
  // "covered everything" when it did not (§10) — the whole point of a bound is
  // that an operator can see the backlog it created and decide whether the
  // schedule or the cap needs to change.
  if (deferred.length) {
    const shown = deferred.slice(0, max.logDeferred);
    say('warn', 'deferred actions to the next tick: the per-run bound was reached', {
      deferred: deferred.length,
      maxActions: max.maxActions,
      maxBytes: max.maxBytes,
      deferredBytes: summary.deferredBytes,
      examples: shown.map(a => `${a.type}:${a.reason} ${a.assetId}/${a.accountId}`),
      andMore: Math.max(0, deferred.length - shown.length),
    });
  }
  say('info', 'run complete', summary);

  return summary;
}

/**
 * The policy and bounds from MEDIA_RECONCILE config, refusing anything
 * malformed. PURE.
 *
 * Fails loudly rather than falling back to a default. A refreshMargin that does
 * not parse is not a typo you want silently replaced by 72h: the operator wrote
 * it to change something, and quietly ignoring them is how a value in a file
 * stops describing the cluster.
 */
function settingsFrom(cfg) {
  const c = cfg || {};
  const policy = Object.assign({}, DEFAULT_RECONCILE_POLICY, c.prune === undefined ? {} : { prune: c.prune });

  if (c.refreshMargin) {
    const ms = parseDuration(c.refreshMargin);
    if (ms === null) {
      throw new Error(
        `MEDIA_RECONCILE_REFRESH_MARGIN="${c.refreshMargin}" is not a duration ` +
          '(expected something like "72h", "30m" or "7d")',
      );
    }
    policy.refreshMarginMs = ms;
  }

  const limits = Object.assign({}, DEFAULT_LIMITS);
  if (c.maxActions) limits.maxActions = Number(c.maxActions);
  if (c.maxBytes) limits.maxBytes = Number(c.maxBytes);

  return { policy, limits };
}

module.exports = {
  reconcile,
  prioritiseActions,
  takeBudget,
  settingsFrom,
  parseDuration,
  DEFAULT_LIMITS,
  handleKey,
};
