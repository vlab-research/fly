'use strict';

/*
 * Pre-upload of asset bytes to a messaging account, producing a HANDLE
 * (planning/media-abstraction.md §2, planning/provider-media.md).
 *
 * One code path for every (platform, provider) pair: the endpoint, auth, form
 * and response field come from media.upload-specs.js. The mechanism —
 * node-fetch with a multipart FormData body, POSTed before any send — is the
 * one that has run in production for Meta since media.facebook.js.
 *
 * EVERY HANDLE WITH A FINITE LIFE GETS AN expires_at. A missing expiry on a
 * handle that does die is a silent failure: the reconciler never refreshes it,
 * and on a provider that also sends by link every send falls back to URL with
 * nothing erroring. So the caller must say the lifetime (`ttlMs`, from
 * media.core handleTtlFor), and an unknown one is refused.
 *
 * IO BOUNDARY. Everything above this line in the call stack is pure.
 */

const FormData = require('form-data');
const fetch = require('node-fetch');

const config = require('../../config');
const { canonicalPlatform } = require('./media.core');
const { uploadRequest, uploadError, sanitize } = require('./media.upload-specs');

const BASE_URLS = {
  facebook: config.FACEBOOK.url,
  turn: config.TURN.url,
  d360: config.D360.url,
};

/**
 * Uploads bytes to one messaging account and returns the handle facts.
 *
 * Resolves rather than throws on a provider-level error: fan-out is
 * best-effort, and a failure for one account is a logged miss, never an
 * exception that could take the upload response with it. `now` is a parameter
 * so expiry is testable without a clock.
 *
 * @param {Object} args
 * @param {string} args.platform - 'messenger'|'whatsapp' (or a credentials.entity spelling)
 * @param {string} args.provider - 'meta'|'turn'|'360dialog'
 * @param {string} args.accountId - credentials.key
 * @param {string} args.token - the account's access token or API key
 * @param {{buffer: Buffer, filename: string, contentType: string, mediaType: string}} args.file
 * @param {number|null} args.ttlMs - handle lifetime; null never expires
 * @param {Date} [args.now]
 * @param {Object} [args.baseUrls] - overrides the configured { facebook, turn, d360 }
 * @returns {Promise<{ok:true, platform, provider, platformMediaId, uploadedAt, expiresAt}|{ok:false, error}>}
 */
async function uploadToPlatform({ platform, provider, accountId, token, file, ttlMs, now, baseUrls }) {
  const canonical = canonicalPlatform(platform);
  if (!token) return { ok: false, error: `no token for account ${accountId}` };
  if (ttlMs === undefined) {
    return { ok: false, error: `no handle TTL known for ${canonical}/${provider}` };
  }
  const request = uploadRequest({
    platform: canonical,
    provider,
    accountId,
    token,
    baseUrls: baseUrls || BASE_URLS,
  });
  if (!request) return { ok: false, error: `no upload endpoint for ${canonical}/${provider}` };

  const form = new FormData();
  request.spec.form(form, file);

  let body;
  try {
    // node-fetch rather than r2: r2's makeBody() mangles FormData streams, it
    // only supports Buffer/string bodies.
    const res = await fetch(request.url, {
      method: 'POST',
      body: form,
      headers: { ...form.getHeaders(), ...request.headers },
    });
    body = await res.json();
  } catch (err) {
    return { ok: false, error: sanitize(err.message, token) };
  }

  const error = uploadError(body);
  if (error) return { ok: false, error: sanitize(error, token) };

  const platformMediaId = request.spec.mediaId(body);
  if (!platformMediaId) {
    return { ok: false, error: `no media id in the upload response from ${canonical}/${provider}` };
  }

  const uploadedAt = now instanceof Date ? now : new Date();
  return {
    ok: true,
    platform: canonical,
    provider,
    platformMediaId: String(platformMediaId),
    uploadedAt,
    expiresAt: ttlMs === null ? null : new Date(uploadedAt.getTime() + ttlMs),
  };
}

module.exports = { uploadToPlatform };
