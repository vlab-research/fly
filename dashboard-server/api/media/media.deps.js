'use strict';

/*
 * The real dependencies of the media service, built once and shared by the
 * REST routes and the MCP layer, so the two cannot be wired to different
 * storage.
 */

const { Credential, Media } = require('../../queries');
const { STORAGE, MEDIA_PROVIDERS, MEDIA_RECONCILE, MEDIA_ACCOUNT_SYNC } = require('../../config');
const { makeStorage } = require('./storage');
const { uploadToPlatform } = require('./media.platform-upload');
const { reconcile, settingsFrom } = require('./media.reconcile');
const { makeAccountSync } = require('./media.account-sync');

const storage = makeStorage(STORAGE);
const { policy, limits } = settingsFrom(MEDIA_RECONCILE);

const accountSync = makeAccountSync({
  run: accountId => reconcile({
    mediaQuery: Media,
    credentialQuery: Credential,
    storage,
    platformUpload: uploadToPlatform,
    mediaProviders: MEDIA_PROVIDERS,
    only: { accountId },
    policy,
    limits,
  }),
  mediaProviders: MEDIA_PROVIDERS,
  // The reconciler reads bytes back from object storage.
  enabled: MEDIA_ACCOUNT_SYNC && storage.backend === 's3',
});

module.exports = {
  credentialQuery: Credential,
  mediaQuery: Media,
  storage,
  platformUpload: uploadToPlatform,
  mediaProviders: MEDIA_PROVIDERS,
  syncAccountMedia: accountSync.sync,
};
