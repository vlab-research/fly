'use strict';

/*
 * The real dependencies of the media service, built once and shared by the
 * REST routes and the MCP layer, so the two cannot be wired to different
 * storage.
 */

const { Credential, Media } = require('../../queries');
const { spawn } = require('child_process');
const { ENV, STORAGE, MEDIA_PROVIDERS } = require('../../config');
const { makeStorage } = require('./storage');
const { uploadToPlatform } = require('./media.platform-upload');
const { makeAccountSync } = require('./media.account-sync');

module.exports = {
  credentialQuery: Credential,
  mediaQuery: Media,
  storage: makeStorage(STORAGE),
  platformUpload: uploadToPlatform,
  mediaProviders: MEDIA_PROVIDERS,
  // The reconciler reads bytes back from S3, so with no storage there is
  // nothing to sync; tests never spawn it.
  syncAccountMedia: makeAccountSync({ spawn, enabled: STORAGE.backend === 's3' && ENV !== 'test' }),
};
