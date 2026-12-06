'use strict';

/*
 * Upload one asset to one account and record the handle. Shared by upload-time
 * fan-out (media.service.js) and the reconciler (media.reconcile.js), so the
 * lifetime a handle is written with and the lifetime the reconciler plans
 * against come from the same handleTtlFor.
 */

const { DEFAULT_RECONCILE_POLICY, handleTtlFor } = require('./media.core');

/**
 * Throws on any failure; callers decide whether that is a logged miss.
 *
 * @param {Object} args
 * @param {Object} args.account - an ok result of media.providers classifyAccount
 * @param {string} args.assetId
 * @param {Object} args.file - { buffer, filename, contentType, mediaType }
 * @param {Function} args.platformUpload - media.platform-upload uploadToPlatform
 * @param {Object} args.mediaQuery - { upsertHandle }
 * @param {Object} args.mediaProviders - parsed MEDIA_PROVIDERS
 * @param {Object} [args.platformTtls] - defaults to DEFAULT_RECONCILE_POLICY.ttlMs
 * @param {Date} [args.now]
 */
async function uploadHandle({ account, assetId, file, platformUpload, mediaQuery, mediaProviders, platformTtls, now }) {
  const ttlMs = handleTtlFor(
    account.platform,
    account.provider,
    mediaProviders,
    platformTtls || DEFAULT_RECONCILE_POLICY.ttlMs,
  );
  const uploaded = await platformUpload({
    platform: account.platform,
    provider: account.provider,
    accountId: account.accountId,
    token: account.token,
    file,
    ttlMs,
    now,
  });
  if (!uploaded.ok) throw new Error(uploaded.error);

  // INSERT ... ON CONFLICT (asset_id, account_id) DO UPDATE: idempotent, and a
  // race with a concurrent writer costs one wasted upload.
  await mediaQuery.upsertHandle({
    assetId,
    // credentials.key. NOT the entity, NOT details.page_id: the worker reads
    // handles by (asset_id, account_id, provider).
    accountId: account.accountId,
    platform: uploaded.platform,
    provider: uploaded.provider,
    platformMediaId: uploaded.platformMediaId,
    // Restamped, so age-based expiry measures from THIS upload.
    uploadedAt: uploaded.uploadedAt,
    expiresAt: uploaded.expiresAt,
  });
  return uploaded;
}

module.exports = { uploadHandle };
