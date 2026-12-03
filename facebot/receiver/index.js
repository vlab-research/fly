const express = require('express')
const multer = require('multer')
const crypto = require('crypto')
const {getUser} = require('./users')
const util = require('util')
const shortid = require('shortid');

const app = express()
const upload = multer({ storage: multer.memoryStorage() })

const err = {error: {message: 'Facebot has no answer to give.', code: 99999 }}

const messages = {}
const callbacks = {}
const uploads = []

// Account registration: maps Authorization bearer token to {accountId, platform}.
// Allows the Messenger handler to resolve the account from the token header,
// since /me/messages carries no page id on the wire (only the token identifies it).
const tokenRegistry = {}

// numeric-looking fake id, since real Meta attachment/media ids are numeric
const numericId = () => String(Math.floor(Math.random() * 9e15) + 1e15)

// Registered ahead of the catch-all GET /:id below: Express matches routes
// in registration order, not by specificity, so GET /uploads would otherwise
// be swallowed by /:id (matching id="uploads") and never reach this handler.
app.get('/uploads', express.json(), async (req, res) => {
  res.json(uploads)
});

app.post('/uploads/reset', express.json(), async (req, res) => {
  uploads.length = 0
  res.json({ reset: true })
});

// Account registration endpoint. Accepts {token, accountId, platform} or an array of them.
// Stores the mapping so Messenger sends (which lack the account on the wire) can be
// resolved via their Authorization: Bearer <token> header.
app.post('/accounts', express.json(), async (req, res) => {
  const accounts = Array.isArray(req.body) ? req.body : [req.body];
  for (const acc of accounts) {
    if (!acc.token || !acc.accountId || !acc.platform) {
      return res.status(400).json({ error: 'Missing token, accountId, or platform' });
    }
    tokenRegistry[acc.token] = { accountId: acc.accountId, platform: acc.platform };
  }
  res.json({ registered: accounts.length });
});

// Clear the account registration map for test isolation.
app.post('/accounts/reset', express.json(), async (req, res) => {
  for (const key in tokenRegistry) {
    delete tokenRegistry[key];
  }
  res.json({ reset: true });
});

// --- Sends -----------------------------------------------------------------
//
// Every send mock queues its send on the recipient's FIFO, where a test pops
// it with GET /sent and answers it with POST /respond. `answer` turns the
// test's response into the HTTP reply; a send nobody answers within 10s gets
// `timeout`.
const queueSend = (res, rec, data, entry, { label, answer, timeout }) => {
  let sent = false
  const reply = ({ status, body }) => {
    if (sent) return
    sent = true
    res.status(status).json(body)
  }

  setTimeout(() => {
    if (sent) return
    console.error(`Timed out (${label}) in response to: `, util.inspect(data, null, 6))
    reply(timeout)
  }, 10000)

  if (!messages[rec]) messages[rec] = []
  messages[rec].push({ ...entry, data, cb: (response) => reply(answer(response)) })
}

const bearerToken = (req) => {
  const match = (req.get('Authorization') || '').match(/^Bearer\s+(.+)$/)
  return match ? match[1] : null
}

// --- Partner-provider faults ------------------------------------------------
//
// One store for every partner-provider mock, sends and media uploads alike.
// A fault is {provider, kind, credential?, to?, count?, ...kind parameters}.
// It is served by the next `count` (default 1) requests to a mock of that
// provider which knows `kind`, narrowed to one credential and, for sends, one
// recipient, so tests running at the same time cannot consume each other's
// faults. A faulted request is answered at once and never queued.
const faultKinds = {}
const faults = []
const faultsServed = []

// Body: {provider, kind, credential?, to?, count?, ...}; kinds per provider
// are the `faultKinds` each mock below declares.
app.post('/faults', express.json(), async (req, res) => {
  const { provider, kind, credential, to, count = 1, ...params } = req.body || {}
  const kinds = faultKinds[provider] || {}
  if (!kinds[kind] || !(Number(count) > 0)) {
    const known = Object.entries(faultKinds).map(([p, k]) => `${p}: ${Object.keys(k).join(', ')}`).join('; ')
    return res.status(400).json({ error: `Need a known provider and kind (${known}) and count > 0` })
  }
  faults.push({ provider, kind, credential: credential || null, to: to || null, remaining: Number(count), ...params })
  res.json({ queued: Number(count) })
});

app.get('/faults', express.json(), async (req, res) => {
  res.json({ pending: faults, served: faultsServed })
});

// Body: {provider?}; without one, every provider's faults are cleared.
app.post('/faults/reset', express.json(), async (req, res) => {
  const provider = req.body && req.body.provider
  const keep = (f) => provider && f.provider !== provider
  faults.splice(0, faults.length, ...faults.filter(keep))
  faultsServed.splice(0, faultsServed.length, ...faultsServed.filter(keep))
  res.json({ reset: true })
});

const registerFaultKinds = (provider, kinds) => {
  faultKinds[provider] = { ...faultKinds[provider], ...kinds }
}

// Answers the request with the first matching fault, if any; true when it did.
const serveFault = (res, provider, kinds, credential, to) => {
  const idx = faults.findIndex(f => f.provider === provider && kinds[f.kind]
    && (!f.credential || f.credential === credential) && (!f.to || f.to === to))
  if (idx === -1) return false
  const fault = faults[idx]
  fault.remaining -= 1
  if (fault.remaining === 0) faults.splice(idx, 1)

  const out = kinds[fault.kind](fault)
  faultsServed.push({
    provider, credential, to, kind: fault.kind, status: out.status, timestamp: new Date().toISOString(),
  })
  if (out.headers) res.set(out.headers)
  res.status(out.status).json(out.body)
  return true
}

// A partner provider's send API. The account is identified only by the
// credential (`credentialOf`), resolved through tokenRegistry like
// /me/messages. Sends join the same per-user FIFO as Meta sends, tagged with
// the provider, so a test can tell which API a send went through. A test's
// {res: 'success'} becomes the provider's success body; anything else is
// returned as an error with a 400, as partner APIs answer errors with a 4xx
// (Graph answers them with a 200).
const providerSendMock = ({ provider, route, credentialOf, refuse, success, timeout, kinds }) => {
  registerFaultKinds(provider, kinds)
  app.post(route, express.json(), async (req, res) => {
    const data = req.body
    const credential = credentialOf(req)
    const rec = data && data.to

    const refusal = refuse(credential, data)
    if (refusal) {
      console.error(`BAD ${provider} SEND: `, data)
      return res.status(refusal.status).json(refusal.body)
    }
    if (serveFault(res, provider, kinds, credential, rec)) return

    const account = tokenRegistry[credential]
    queueSend(res, rec, data, {
      accountId: account ? account.accountId : null,
      platform: 'whatsapp',
      provider,
      token: credential,
    }, {
      label: provider,
      answer: (response) => (response && response.res === 'success'
        ? { status: 200, body: success(rec) }
        : { status: 400, body: response }),
      timeout: { status: 400, body: timeout },
    })
  })
}

const retryAfter = (f) => ({ 'Retry-After': String(f.retryAfter === undefined ? 1 : f.retryAfter) })

// Turn: POST /v1/messages, Bearer token. Registered ahead of
// /:phoneNumberId/messages, which would otherwise match it with
// phoneNumberId="v1". See documentation/turn-whatsapp.md.
providerSendMock({
  provider: 'turn',
  route: '/v1/messages',
  credentialOf: bearerToken,
  refuse: (token, data) => {
    if (!token) return { status: 401, body: { errors: [{ code: 401, title: 'Missing bearer token' }] } }
    if (!data || !data.to) return { status: 400, body: { errors: [{ code: 400, title: 'Missing to' }] } }
    return null
  },
  success: () => ({ messages: [{ id: shortid.generate() }] }),
  timeout: { errors: [{ code: 99999, title: 'Facebot has no answer to give.' }] },
  kinds: {
    // {retryAfter?}: 429 with Retry-After (default 1).
    rate_limit: (f) => ({
      status: 429, headers: retryAfter(f), body: { errors: [{ code: 429, title: 'Too Many Requests' }] },
    }),
    // {errors: [{code, title, details}], status?}: that body, status default 400.
    errors: (f) => ({ status: f.status || 400, body: { errors: f.errors } }),
  },
})

// 360dialog: POST {base}/messages with the Cloud API body and the
// D360-API-KEY header; the stack sets D360_BASE_URL=http://facebot:3000/d360.
// Registered ahead of /:phoneNumberId/messages, which would otherwise match it
// with phoneNumberId="d360". See documentation/360dialog-whatsapp.md.
providerSendMock({
  provider: '360dialog',
  route: '/d360/messages',
  credentialOf: (req) => req.get('D360-API-KEY') || null,
  refuse: (key, data) => {
    if (!key) return { status: 401, body: { error: 'Missing D360-API-KEY' } }
    if (!data || !data.to || !data.messaging_product || !data.recipient_type || !data.type) {
      return { status: 400, body: { error: 'messaging_product, recipient_type, type and to are required' } }
    }
    return null
  },
  success: (rec) => ({
    messaging_product: 'whatsapp',
    contacts: [{ input: rec, wa_id: rec }],
    messages: [{ id: `wamid.${shortid.generate()}`, message_status: 'accepted' }],
  }),
  timeout: { error: 'Facebot has no answer to give.' },
  // 360dialog's documented error shapes, plus a Graph body for a forwarded
  // Meta rejection.
  kinds: {
    // {retryAfter?}
    rate_limit: (f) => ({ status: 429, headers: retryAfter(f), body: { error: 'Too many requests' } }),
    // {code, message?, status?}
    graph_error: (f) => ({
      status: f.status || 400,
      body: { error: { code: f.code, message: f.message || `(#${f.code}) graph error`, type: 'OAuthException' } },
    }),
    // {message?, status?}
    string_error: (f) => ({ status: f.status || 400, body: { error: f.message || 'Bad request' } }),
    insufficient_balance: () => ({
      status: 403, body: { code: 'insufficient_balance', error: 'Insufficient balance' },
    }),
  },
})

// Provider media uploads. Both accept multipart (file in `file`, plus
// messaging_product and type fields) and, because Turn's encoding is not yet
// confirmed live, a raw body whose Content-Type is the media type. Every
// upload is recorded with a sha256 of its bytes so tests can check what was
// sent.
const rawMedia = express.raw({ type: (req) => !req.is('multipart/form-data'), limit: '20mb' })

// {status?, body?}: that answer, default 400 and {"error": "Upload failed in test"}.
const mediaFaultKinds = {
  upload_error: (f) => ({ status: f.status || 400, body: f.body || { error: 'Upload failed in test' } }),
}

const mediaUpload = (provider, endpoint, tokenOf, answer) => {
  registerFaultKinds(provider, mediaFaultKinds)
  return [upload.single('file'), rawMedia, (req, res) => {
    const token = tokenOf(req)
    if (serveFault(res, provider, mediaFaultKinds, token, null)) return

    const bytes = req.file ? req.file.buffer : (Buffer.isBuffer(req.body) ? req.body : null)
    const fields = req.file ? req.body : {}
    const account = token ? tokenRegistry[token] : null
    const id = numericId()
    uploads.push({
      endpoint,
      provider,
      accountId: account ? account.accountId : null,
      timestamp: new Date().toISOString(),
      id,
      encoding: req.file ? 'multipart' : 'raw',
      messaging_product: fields.messaging_product,
      type: fields.type,
      fileName: req.file ? req.file.originalname : null,
      contentType: req.file ? req.file.mimetype : req.get('Content-Type'),
      size: bytes ? bytes.length : 0,
      sha256: bytes ? crypto.createHash('sha256').update(bytes).digest('hex') : null,
    })
    res.json(answer(id))
  }]
}

// Turn answers in the on-premise shape {media: [{id}]}.
app.post('/v1/media', ...mediaUpload('turn', '/v1/media', bearerToken, (id) => ({ media: [{ id }] })))

// 360dialog, under the same /d360 base as its /d360/messages send mock.
app.post('/d360/media', ...mediaUpload('360dialog', '/d360/media', (req) => req.get('D360-API-KEY'), (id) => ({ id })))

app.get('/:id', (req, res) => res.send(getUser(req.params.id)))

// Graph answers a send with a 200 whatever the outcome, so the test's
// response is passed through as the body.
const graphReply = (label) => ({
  label,
  answer: (response) => ({ status: 200, body: response }),
  timeout: { status: 200, body: err },
})

app.post('/me/messages', express.json(), async (req, res) => {
  const data = req.body

  if (!data.recipient) {
    console.error('NO RECIPIENT: ')
    console.error(data)
    return res.json(err)
  }

  const rec = data.recipient.id || data.recipient.one_time_notif_token

  // Resolve the account from the Authorization: Bearer <token> header.
  // The token is the ONLY account signal on the Messenger wire (/me/messages
  // carries no page id). If the token is unregistered or absent, record accountId: null
  // so unregistered tests still work (the 40 existing tests never register anything).
  const token = bearerToken(req)
  const account = token ? tokenRegistry[token] : null
  queueSend(res, rec, data, {
    accountId: account ? account.accountId : null,
    platform: account ? account.platform : 'messenger',
    provider: 'meta',
    token,
  }, graphReply('messenger'))
});

// WhatsApp Cloud API send: POST /{phone_number_id}/messages. Mirrors
// /me/messages but keys the captured payload by `to` (the recipient user id),
// so GET /sent/:userId polls WhatsApp and Messenger sends the same way.
// The phone_number_id is captured as the accountId; it is on the wire in the URL path.
app.post('/:phoneNumberId/messages', express.json(), async (req, res) => {
  const data = req.body
  const rec = data && data.to
  if (!rec) {
    console.error('NO WHATSAPP RECIPIENT: ', data)
    return res.json(err)
  }

  queueSend(res, rec, data, {
    accountId: req.params.phoneNumberId,
    platform: 'whatsapp',
    provider: 'meta',
    token: null,
  }, graphReply('whatsapp'))
});

app.post('/me/pass_thread_control', express.json(), async (req, res) => {
  res.json({ success: true })
});

// Media pre-upload endpoints. Both record the id they issued, so a test can
// assert that the id handed back is the one that ended up stored.
//
// NOTE: express.json() only populates req.body for JSON callers. A real
// fan-out posts multipart/form-data (the file bytes), which arrives here with
// an empty body -- the upload is still recorded and still answers with an id,
// so call-count and id assertions work either way. Do not assert on `body`
// unless the caller genuinely sent JSON.
app.post('/me/message_attachments', express.json(), async (req, res) => {
  const attachmentId = numericId()
  uploads.push({
    endpoint: '/me/message_attachments',
    timestamp: new Date().toISOString(),
    id: attachmentId,
    body: req.body
  })
  res.json({ attachment_id: attachmentId })
});

app.post('/:phoneNumberId/media', express.json(), async (req, res) => {
  const mediaId = numericId()
  uploads.push({
    endpoint: '/:phoneNumberId/media',
    phoneNumberId: req.params.phoneNumberId,
    timestamp: new Date().toISOString(),
    id: mediaId,
    body: req.body
  })
  res.json({ id: mediaId })
});

// NEW: Account-scoped GET for two-account tests. Scans the user's FIFO for the
// first entry matching the specified accountId, removes it (preserving order of the rest),
// and returns it. Returns { missing: true } if no match found, matching the legacy miss shape.
app.get('/sent/:accountId/:userId', express.json(), async (req, res) => {
  const userId = req.params.userId;
  const targetAccountId = req.params.accountId;

  const msgs = messages[userId];
  if (!msgs || msgs.length === 0) {
    return res.json({ missing: true });
  }

  // Find the first entry with a matching accountId and remove it (splice).
  let matchIdx = -1;
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].accountId === targetAccountId) {
      matchIdx = i;
      break;
    }
  }

  if (matchIdx === -1) {
    return res.json({ missing: true });
  }

  const entry = msgs.splice(matchIdx, 1)[0];
  const { data, cb, accountId, platform, provider, token: authToken } = entry;

  const token = shortid.generate();
  callbacks[token] = cb;

  const json = { data, token, accountId, platform, provider, authToken };
  res.json(json);
});

// UNCHANGED: Legacy GET /sent/:id pops the head of the user's FIFO regardless of account.
// All 40 existing tests use this and must pass byte-identically. The response now includes
// accountId and platform fields so new tests can assert which account a send went out on
// even when they use the legacy route.
app.get('/sent/:id', express.json(), async (req, res) => {
  const rec = req.params.id

  const msgs = messages[rec]
  if (!msgs || msgs.length == 0) {
    return res.json({ missing: true })
  }

  const entry = msgs.shift();
  const { data, cb, accountId, platform, provider, token: authToken } = entry;

  const token = shortid.generate()
  callbacks[token] = cb

  const json = { data, token, accountId, platform, provider, authToken }
  res.json(json)
});

app.post('/respond/:token', express.json(), async (req, res) => {
  const token = req.params.token
  const cb = callbacks[token]
  cb(req.body)
  res.send('OK')
});

app.listen(3000)

module.exports = app
