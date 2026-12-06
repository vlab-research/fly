'use strict';

/*
 * How each (platform, provider) pair takes a media pre-upload. PURE: request
 * descriptions only; media.platform-upload.js sends them.
 *
 *   messenger/meta      POST {graph}/me/message_attachments  ?access_token  -> attachment_id
 *   whatsapp/meta       POST {graph}/{phone_number_id}/media  ?access_token  -> id
 *   whatsapp/turn       POST {turn}/v1/media       Authorization: Bearer     -> media[0].id or id
 *   whatsapp/360dialog  POST {d360}/media          D360-API-KEY              -> id
 *
 * The Turn and 360dialog rows are documented assumptions until a live probe
 * (planning/provider-media.md §8). A pair with no row is never uploaded:
 * falling back to Graph would send a partner's key to Meta.
 */

function graphForm(form, { buffer, filename, contentType }) {
  form.append('messaging_product', 'whatsapp');
  form.append('type', contentType);
  form.append('file', buffer, { filename, contentType });
}

const UPLOAD_SPECS = {
  'messenger/meta': {
    base: 'facebook',
    url: (base) => `${base}/me/message_attachments`,
    auth: token => ({ query: { access_token: token } }),
    form: (form, { buffer, filename, contentType, mediaType }) => {
      form.append(
        'message',
        JSON.stringify({ attachment: { type: mediaType, payload: { is_reusable: true } } }),
      );
      form.append('filedata', buffer, { filename, contentType });
    },
    mediaId: body => body.attachment_id,
  },
  'whatsapp/meta': {
    base: 'facebook',
    // A whatsapp_business credential's key IS the phone number id.
    url: (base, accountId) => `${base}/${encodeURIComponent(accountId)}/media`,
    auth: token => ({ query: { access_token: token } }),
    form: graphForm,
    mediaId: body => body.id,
  },
  'whatsapp/turn': {
    base: 'turn',
    url: (base) => `${base}/v1/media`,
    auth: token => ({ headers: { Authorization: `Bearer ${token}` } }),
    form: graphForm,
    mediaId: body => (Array.isArray(body.media) && body.media[0] && body.media[0].id) || body.id,
  },
  'whatsapp/360dialog': {
    base: 'd360',
    url: (base) => `${base}/media`,
    auth: token => ({ headers: { 'D360-API-KEY': token } }),
    form: graphForm,
    mediaId: body => body.id,
  },
};

function uploadSpecFor(platform, provider) {
  return UPLOAD_SPECS[`${platform}/${provider}`] || null;
}

/**
 * The URL and auth headers for one upload, or null when the pair has no spec
 * or its base URL is not configured.
 *
 * @param {{platform:string, provider:string, accountId:string, token:string, baseUrls:Object}} args
 * @returns {{url:string, headers:Object, spec:Object}|null}
 */
function uploadRequest({ platform, provider, accountId, token, baseUrls }) {
  const spec = uploadSpecFor(platform, provider);
  if (!spec) return null;
  const base = (baseUrls || {})[spec.base];
  if (!base) return null;
  const { query, headers } = spec.auth(token);
  const qs = query
    ? '?' + Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
    : '';
  return { url: `${spec.url(base, accountId)}${qs}`, headers: headers || {}, spec };
}

/**
 * The provider's error message from an upload response body: Graph's
 * {error:{message}} or the on-premise {errors:[{title, details}]}. PURE.
 */
function uploadError(body) {
  if (!body) return 'empty response';
  if (body.error) return body.error.message || JSON.stringify(body.error);
  if (Array.isArray(body.errors) && body.errors.length) {
    const e = body.errors[0] || {};
    return e.details || e.title || e.message || JSON.stringify(e);
  }
  return null;
}

/** Never let a token reach a log line or an error message. */
function sanitize(message, token) {
  let out = String(message || '').replace(/access_token=[^&\s]+/g, 'access_token=REDACTED');
  if (token) out = out.split(String(token)).join('REDACTED');
  return out;
}

module.exports = { UPLOAD_SPECS, uploadSpecFor, uploadRequest, uploadError, sanitize };
