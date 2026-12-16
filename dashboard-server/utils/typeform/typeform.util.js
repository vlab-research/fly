'use strict';
const request = require('request');
const r2 = require('r2');

const {
  TYPEFORM: { typeformUrl, clientId, secret, redirectUri },
} = require('../../config');

/*
 * A 401 or 403 from Typeform means the stored token is expired, revoked, or
 * lacks a scope, and the only fix is the researcher reconnecting Typeform. It
 * is marked `expected` so callers may show the message as it is: it carries no
 * internals, only Typeform's own reply.
 */
function typeformAuthError(status, body) {
  const why = status === 403
    ? 'does not have permission for this. Tokens connected before Fly could create forms can only read them'
    : 'is expired or revoked';
  const err = new Error(
    `Typeform refused the connected account's token (HTTP ${status}): it ${why}. ` +
      'Reconnect Typeform on the Access page of the Fly dashboard, then retry. ' +
      `Typeform said: ${body}`,
  );
  err.status = status;
  err.typeformAuth = true;
  err.expected = true;
  return err;
}

const isAuthStatus = status => status === 401 || status === 403;

async function throwIfAuthRefused(res) {
  if (isAuthStatus(res.status)) throw typeformAuthError(res.status, await res.text());
}

function postToken(form) {
  // r2 still missing formData api :(
  return new Promise((resolve, reject) => {
    const options = {
      url: `${typeformUrl}/oauth/token`,
      form: { ...form, client_id: clientId, client_secret: secret },
    };
    request.post(options, (err, _, body) => {
      if (err) return reject(err);
      try {
        return resolve(JSON.parse(body));
      } catch (e) {
        return reject(new Error(`Typeform token endpoint returned non-JSON: ${body}`));
      }
    });
  });
}

const TypeformToken = code =>
  postToken({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });

const TypeformRefresh = refreshToken =>
  postToken({ grant_type: 'refresh_token', refresh_token: refreshToken });

async function TypeformFormList(token) {
  const PAGE_SIZE = 200;
  const headers = { Authorization: `Bearer ${token}` };
  const res = await r2(`${typeformUrl}/forms?page_size=${PAGE_SIZE}`, {
    headers,
  }).response;
  await throwIfAuthRefused(res);
  if (!res.ok) {
    const s = await res.text();
    throw new Error(s);
  }
  return res.json();
}

// Returns the body for any other status: registerSurveyVersion reads a 404
// body as "no such form" and says so.
async function TypeformForm(token, formId) {
  const headers = { Authorization: `Bearer ${token}` };
  const res = await r2(`${typeformUrl}/forms/${formId}`, { headers }).response;
  await throwIfAuthRefused(res);
  return res.text();
}

async function TypeformMessages(token, formId) {
  const headers = { Authorization: `Bearer ${token}` };
  const res = await r2(`${typeformUrl}/forms/${formId}/messages`, { headers })
    .response;
  await throwIfAuthRefused(res);
  return res.text();
}

const makeKey = email => `${email}:typeform`;

module.exports = {
  TypeformToken,
  TypeformRefresh,
  TypeformFormList,
  TypeformForm,
  TypeformMessages,
  typeformAuthError,
  isAuthStatus,
  makeKey,
};
