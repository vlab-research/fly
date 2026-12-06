const crypto = require('crypto');
const jwtwebtoken = require('jsonwebtoken');
const { SERVER_JWT: serverConfig } = require('../../config');
const {
  PUBLIC_ID_LENGTH,
  SECRET_LENGTH,
  apiKeyToken,
  hashSecret,
} = require('../../api/auth/auth.core');

/*
 * Signs an HS256 JWT with the shared server secret.
 *
 * `opts` is passed through to jsonwebtoken and NOTHING is defaulted into it.
 * In particular there is no default `expiresIn`: this signs the tokens the
 * test suites use as bearer credentials, and the same shared secret signs
 * replybot's and hermes' internal service JWTs, which carry no exp at all.
 * Researcher API keys are not JWTs any more — they are the fly_ tokens
 * generateApiKey mints below.
 */
async function makeAPIToken(payload, opts = {}) {
  const secret = serverConfig.secret
  const options = Object.assign({ algorithm: 'HS256' }, opts)

  return new Promise((resolve, reject) => {
    jwtwebtoken.sign(payload, secret, options, (err, token) => {
      if (err) return reject(err);

      resolve(token)
    })
  })
}

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/*
 * One fresh API key: the public id (the handle the UI shows and the
 * management routes address — not secret), the secret (shown to the caller
 * exactly once, stored only as SHA-256), and the hash the row keeps.
 *
 * crypto.randomInt is uniform over the alphabet, so each of the secret's 43
 * positions carries its full ~5.95 bits — ~256 bits total, the entropy of the
 * 32 random bytes the plan specifies.
 */
function generateApiKey() {
  let publicId = '';
  let secret = '';
  for (let i = 0; i < PUBLIC_ID_LENGTH; i++) publicId += BASE62[crypto.randomInt(BASE62.length)];
  for (let i = 0; i < SECRET_LENGTH; i++) secret += BASE62[crypto.randomInt(BASE62.length)];

  return {
    publicId,
    secret,
    token: apiKeyToken(publicId, secret),
    secretHash: hashSecret(secret),
  };
}

module.exports = { makeAPIToken, generateApiKey }
