const fb = require('../../config').FACEBOOK;
const r2 = require('r2');
const { log, providerErrFields } = require('../../lib/log');


exports.exchangeToken = async (req, res) => {
  const {token} = req.body;

  const url = `${fb.url}/oauth/access_token?grant_type=fb_exchange_token&client_id=${fb.id}&client_secret=${fb.secret}&fb_exchange_token=${token}`

  const r = await r2.get(url).json;

  if (r.error) {
    // TODO: put into general error handling (next)
    log.error(providerErrFields(r.error), 'facebook request failed');
    return res.status(400).json(r.error);
  }

  return res.json({ access_token: r.access_token });
}

exports.addWebhooks = async (req, res) => {
  const {pageid, token} = req.body;

  const json = {
    subscribed_fields: ['messages',
                        'messaging_postbacks',
                        'messaging_optins',
                        'messaging_account_linking',
                        'messaging_referrals',
                        'message_echoes',
                        'messaging_handovers',
                        'messaging_policy_enforcement',
                        'message_template_status_update']
  }

  const url = `${fb.url}/${pageid}/subscribed_apps?access_token=${token}`
  const r = await r2.post(url, { json }).json

  if (r.error) {
    // TODO: put into general error handling (next)
    log.error(providerErrFields(r.error), 'facebook request failed');
    return res.status(400).json(r.error);
  }

  return res.status(201).json(r);
}


exports.addGetStarted = async (req, res) => {
  const {token} = req.body;

  const json = {get_started: {payload: 'get_started'}}
  const url = `${fb.url}/me/messenger_profile?access_token=${token}`
  const r = await r2.post(url, { json }).json

  if (r.error) {
    // TODO: put into general error handling (next)
    log.error(providerErrFields(r.error), 'facebook request failed');
    return res.status(400).json(r.error);
  }

  return res.status(201).json(r);
}
