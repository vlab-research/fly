'use strict';
const { Credential } = require('../../queries');
const { TypeformUtil } = require('../../utils');
const { isUniqueViolation } = require('../../utils/db');
const { listForms } = require('./typeform.service');
const { withObtainedAt } = require('./typeform.core');
const { log } = require('../../lib/log');

// The authorization code arrives in the POST body, never the URL: morgan logs
// URLs, and the code is a single-use bearer for the token exchange.
exports.authorize = async (req, res) => {
  const code = req.body && req.body.code;
  if (!code) {
    return res.status(400).json({
      error: { message: 'A Typeform authorization code is required.', code: 'invalid_request' },
    });
  }

  try {
    const r = await TypeformUtil.TypeformToken(code);
    if (!r || !r.access_token) {
      // A refused exchange carries no token, only Typeform's reason; the token
      // fields are dropped anyway in case a partial response ever has one.
      const { refresh_token: _r, access_token: _a, ...reason } = r || {};
      log.error({ typeform_response: reason }, 'typeform authorize: token exchange returned no access_token');
      return res.status(502).json({
        error: { message: 'Typeform did not accept the authorization code.', code: 'typeform_refused' },
      });
    }

    const { email } = req.user;
    const data = { entity: 'typeform_token', key: TypeformUtil.makeKey(email), details: withObtainedAt(r, new Date()), email };

    // Re-authorizing replaces the stored token rather than failing on the
    // duplicate row: the old token is exactly what is being refreshed. The
    // token itself stays server-side — only { ok: true } goes back.
    let replaced = false;
    try {
      await Credential.create(data);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      await Credential.update(data);
      replaced = true;
    }

    return res.status(replaced ? 200 : 201).json({ ok: true });
  } catch (err) {
    log.error({ err: err }, 'typeform request failed');
    return res.status(500).json({
      error: { message: 'Could not complete Typeform authorization.', code: 'internal' },
    });
  }
};

exports.getForm = async (req, res) => {
  try {
    const { email } = req.user;
    const result = await listForms({ email });

    if (!result.ok) {
      return res.status(401).json({
        error: { message: 'No Typeform token for this account.', code: 'missing_typeform_token' },
      });
    }

    return res.status(200).json(result.forms);
  } catch (err) {
    // A 401 is what sends the dashboard back through Typeform's consent screen.
    if (err && err.typeformAuth) {
      return res.status(401).json({
        error: { message: err.message, code: 'typeform_reauthorize' },
      });
    }
    log.error({ err: err }, 'typeform request failed');
    return res.status(500).json({
      error: { message: 'Could not list Typeform forms.', code: 'internal' },
    });
  }
};
