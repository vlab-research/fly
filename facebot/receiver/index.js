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

// --- Turn.io (planning/turn-integration.md §2.4) ---------------------------
//
// Turn's send API is POST /v1/messages with no number in the path: the account
// is identified only by its Bearer token, resolved through tokenRegistry like
// /me/messages. Turn sends join the same per-user FIFO as Meta sends, tagged
// provider:'turn', so a test can tell which API a send went through.
//
// Faults are queued per token, optionally narrowed to one recipient so tests
// running at the same time cannot consume each other's faults. A faulted send
// is answered immediately and never reaches the polling queue.
const turnFaults = []
const turnFaultsServed = []

const bearerToken = (req) => {
  const match = (req.get('Authorization') || '').match(/^Bearer\s+(.+)$/)
  return match ? match[1] : null
}

const takeTurnFault = (token, to) => {
  const idx = turnFaults.findIndex(f => f.token === token && (!f.to || f.to === to))
  if (idx === -1) return null
  const fault = turnFaults[idx]
  fault.remaining -= 1
  if (fault.remaining === 0) turnFaults.splice(idx, 1)
  return fault
}

// Body: {token, to?, count?, kind: 'rate_limit', retryAfter?}
//    or {token, to?, count?, kind: 'errors', status?, errors: [{code, title, details}]}
app.post('/turn/faults', express.json(), async (req, res) => {
  const body = req.body || {}
  const count = body.count === undefined ? 1 : Number(body.count)
  if (!body.token || !['rate_limit', 'errors'].includes(body.kind) || !(count > 0)) {
    return res.status(400).json({ error: 'Need token, kind in {rate_limit, errors}, and count > 0' })
  }
  if (body.kind === 'errors' && !Array.isArray(body.errors)) {
    return res.status(400).json({ error: 'kind=errors needs an errors[] array' })
  }
  turnFaults.push({
    token: body.token,
    to: body.to || null,
    kind: body.kind,
    remaining: count,
    retryAfter: body.retryAfter === undefined ? 1 : body.retryAfter,
    status: body.status || (body.kind === 'rate_limit' ? 429 : 400),
    errors: body.errors,
  })
  res.json({ queued: count })
});

app.get('/turn/faults', express.json(), async (req, res) => {
  res.json({ pending: turnFaults, served: turnFaultsServed })
});

app.post('/turn/faults/reset', express.json(), async (req, res) => {
  turnFaults.length = 0
  turnFaultsServed.length = 0
  res.json({ reset: true })
});

// --- Media upload faults ----------------------------------------------------
//
// Consumed by the Turn and 360dialog upload mocks. Queued per provider and
// optionally narrowed to one account's token so parallel tests do not take
// each other's faults.
//
const mediaFaults = []
const mediaFaultsServed = []

const takeMediaFault = (provider, token) => {
  const idx = mediaFaults.findIndex(f => f.provider === provider && (!f.token || f.token === token))
  if (idx === -1) return null
  const fault = mediaFaults[idx]
  fault.remaining -= 1
  if (fault.remaining === 0) mediaFaults.splice(idx, 1)
  return fault
}

// Body: {provider: 'turn'|'360dialog', token?, count?, status?, body?}
app.post('/media/faults', express.json(), async (req, res) => {
  const body = req.body || {}
  const count = body.count === undefined ? 1 : Number(body.count)
  const provider = body.provider
  if (!['turn', '360dialog'].includes(provider) || !(count > 0)) {
    return res.status(400).json({ error: 'Need provider in {turn, 360dialog} and count > 0' })
  }
  mediaFaults.push({
    provider,
    token: body.token || null,
    remaining: count,
    status: body.status || 400,
    body: body.body || { error: 'Upload failed in test' }
  })
  res.json({ queued: count })
});

app.get('/media/faults', express.json(), async (req, res) => {
  res.json({ pending: mediaFaults, served: mediaFaultsServed })
});

app.post('/media/faults/reset', express.json(), async (req, res) => {
  mediaFaults.length = 0
  mediaFaultsServed.length = 0
  res.json({ reset: true })
});

// Registered ahead of /:phoneNumberId/messages, which would otherwise match it
// with phoneNumberId="v1".
app.post('/v1/messages', express.json(), async (req, res) => {
  const data = req.body
  const token = bearerToken(req)
  const rec = data && data.to

  if (!token) {
    return res.status(401).json({ errors: [{ code: 401, title: 'Missing bearer token' }] })
  }
  if (!rec) {
    console.error('NO TURN RECIPIENT: ', data)
    return res.status(400).json({ errors: [{ code: 400, title: 'Missing to' }] })
  }

  const fault = takeTurnFault(token, rec)
  if (fault) {
    turnFaultsServed.push({
      token, to: rec, kind: fault.kind, status: fault.status, timestamp: new Date().toISOString()
    })
    if (fault.kind === 'rate_limit') {
      res.set('Retry-After', String(fault.retryAfter))
      return res.status(fault.status).json({ errors: [{ code: 429, title: 'Too Many Requests' }] })
    }
    return res.status(fault.status).json({ errors: fault.errors })
  }

  let sent

  // Tests ack with flowMaster's {res: 'success'}, which becomes Turn's success
  // body. Anything else is an error body, returned with a 4xx as Turn does
  // (Graph instead answers errors with a 200).
  const cb = (response) => {
    if (sent) return
    sent = true
    if (response && response.res === 'success') {
      return res.json({ messages: [{ id: shortid.generate() }] })
    }
    res.status(400).json(response)
  }

  setTimeout(() => {
    if (sent) return
    console.error('Timed out (turn) in response to: ', util.inspect(data, null, 6))
    sent = true
    res.status(400).json({ errors: [{ code: 99999, title: 'Facebot has no answer to give.' }] })
  }, 10000)

  const account = tokenRegistry[token]
  const entry = {
    data,
    cb,
    accountId: account ? account.accountId : null,
    platform: 'whatsapp',
    provider: 'turn',
    token,
  }

  if (!messages[rec]) {
    messages[rec] = [entry]
  } else {
    messages[rec].push(entry)
  }
});

// Provider media uploads. Both accept multipart (file in `file`, plus
// messaging_product and type fields) and, because Turn's encoding is not yet
// confirmed live, a raw body whose Content-Type is the media type. Every
// upload is recorded with a sha256 of its bytes so tests can check what was
// sent.
const rawMedia = express.raw({ type: (req) => !req.is('multipart/form-data'), limit: '20mb' })

const mediaUpload = (provider, endpoint, tokenOf, answer) => [
  upload.single('file'),
  rawMedia,
  (req, res) => {
    const token = tokenOf(req)
    const fault = takeMediaFault(provider, token)
    if (fault) {
      mediaFaultsServed.push({ provider, token, status: fault.status, timestamp: new Date().toISOString() })
      return res.status(fault.status).json(fault.body)
    }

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
  },
]

// Turn answers in the on-premise shape {media: [{id}]}.
app.post('/v1/media', ...mediaUpload('turn', '/v1/media', bearerToken, (id) => ({ media: [{ id }] })))

// 360dialog, under the same /d360 base as its /d360/messages send mock.
app.post('/d360/media', ...mediaUpload('360dialog', '/d360/media', (req) => req.get('D360-API-KEY'), (id) => ({ id })))

// --- 360dialog (planning/360dialog-integration.md, "e2e tests") ------------
//
// 360dialog's send API is POST {base}/messages with the Cloud API body; the
// account is identified only by its D360-API-KEY header, resolved through
// tokenRegistry. The stack sets D360_BASE_URL=http://facebot:3000/d360. Sends
// join the shared per-user FIFO tagged provider:'360dialog'.
//
// Faults are queued per key, optionally narrowed to one recipient, as for Turn.
// Kinds and the bodies they answer with (360dialog's documented shapes, plus a
// Graph body for a forwarded Meta rejection):
//   rate_limit            429, Retry-After: <retryAfter>, {"error":"Too many requests"}
//   graph_error           <status|400>, {"error":{"code":<code>,"message":...}}
//   string_error          <status|400>, {"error":<message>}
//   insufficient_balance  403, {"code":"insufficient_balance","error":...}
const D360_FAULT_KINDS = ['rate_limit', 'graph_error', 'string_error', 'insufficient_balance']
const d360Faults = []
const d360FaultsServed = []

const takeD360Fault = (key, to) => {
  const idx = d360Faults.findIndex(f => f.key === key && (!f.to || f.to === to))
  if (idx === -1) return null
  const fault = d360Faults[idx]
  fault.remaining -= 1
  if (fault.remaining === 0) d360Faults.splice(idx, 1)
  return fault
}

const d360FaultResponse = (fault) => {
  switch (fault.kind) {
    case 'rate_limit':
      return { status: 429, headers: { 'Retry-After': String(fault.retryAfter) }, body: { error: 'Too many requests' } }
    case 'graph_error':
      return { status: fault.status || 400, body: { error: { code: fault.code, message: fault.message || `(#${fault.code}) graph error`, type: 'OAuthException' } } }
    case 'string_error':
      return { status: fault.status || 400, body: { error: fault.message || 'Bad request' } }
    case 'insufficient_balance':
      return { status: 403, body: { code: 'insufficient_balance', error: 'Insufficient balance' } }
  }
}

// Body: {key, to?, count?, kind, retryAfter?, status?, code?, message?}
app.post('/d360/faults', express.json(), async (req, res) => {
  const body = req.body || {}
  const count = body.count === undefined ? 1 : Number(body.count)
  if (!body.key || !D360_FAULT_KINDS.includes(body.kind) || !(count > 0)) {
    return res.status(400).json({ error: `Need key, kind in {${D360_FAULT_KINDS.join(', ')}}, and count > 0` })
  }
  if (body.kind === 'graph_error' && !body.code) {
    return res.status(400).json({ error: 'kind=graph_error needs a code' })
  }
  d360Faults.push({
    key: body.key,
    to: body.to || null,
    kind: body.kind,
    remaining: count,
    retryAfter: body.retryAfter === undefined ? 1 : body.retryAfter,
    status: body.status,
    code: body.code,
    message: body.message,
  })
  res.json({ queued: count })
});

app.get('/d360/faults', express.json(), async (req, res) => {
  res.json({ pending: d360Faults, served: d360FaultsServed })
});

app.post('/d360/faults/reset', express.json(), async (req, res) => {
  d360Faults.length = 0
  d360FaultsServed.length = 0
  res.json({ reset: true })
});

// Registered ahead of /:phoneNumberId/messages, which would otherwise match it
// with phoneNumberId="d360".
app.post('/d360/messages', express.json(), async (req, res) => {
  const data = req.body
  const key = req.get('D360-API-KEY') || null
  const rec = data && data.to

  if (!key) {
    return res.status(401).json({ error: 'Missing D360-API-KEY' })
  }
  if (!rec || !data.messaging_product || !data.recipient_type || !data.type) {
    console.error('BAD 360DIALOG SEND: ', data)
    return res.status(400).json({ error: 'messaging_product, recipient_type, type and to are required' })
  }

  const fault = takeD360Fault(key, rec)
  if (fault) {
    const out = d360FaultResponse(fault)
    d360FaultsServed.push({ key, to: rec, kind: fault.kind, status: out.status, timestamp: new Date().toISOString() })
    if (out.headers) res.set(out.headers)
    return res.status(out.status).json(out.body)
  }

  let sent

  // Tests ack with flowMaster's {res: 'success'}, which becomes 360dialog's
  // success body. Anything else is a string error body with a 400.
  const cb = (response) => {
    if (sent) return
    sent = true
    if (response && response.res === 'success') {
      return res.json({
        messaging_product: 'whatsapp',
        contacts: [{ input: rec, wa_id: rec }],
        messages: [{ id: `wamid.${shortid.generate()}`, message_status: 'accepted' }],
      })
    }
    res.status(400).json(response)
  }

  setTimeout(() => {
    if (sent) return
    console.error('Timed out (360dialog) in response to: ', util.inspect(data, null, 6))
    sent = true
    res.status(400).json({ error: 'Facebot has no answer to give.' })
  }, 10000)

  const account = tokenRegistry[key]
  const entry = {
    data,
    cb,
    accountId: account ? account.accountId : null,
    platform: 'whatsapp',
    provider: '360dialog',
    token: key,
  }

  if (!messages[rec]) {
    messages[rec] = [entry]
  } else {
    messages[rec].push(entry)
  }
});

app.get('/:id', (req, res) => res.send(getUser(req.params.id)))

app.post('/me/messages', express.json(), async (req, res) => {
  const data = req.body
  let sent;

  const cb = (response) => {
    if (sent) return
    res.json(response)
    sent = true
  }

  setTimeout(() => {
    if (sent) return
    console.error('Timed out in response to: ', util.inspect(data, null, 6))
    res.json(err)
    sent = true
  }, 10000)

  if (!data.recipient) {
    console.error('NO RECIPIENT: ')
    console.error(data)
    res.json(err)
  }

  const rec = data.recipient.id || data.recipient.one_time_notif_token

  // Resolve the account from the Authorization: Bearer <token> header.
  // The token is the ONLY account signal on the Messenger wire (/me/messages
  // carries no page id). If the token is unregistered or absent, record accountId: null
  // so unregistered tests still work (the 40 existing tests never register anything).
  let accountId = null;
  let platform = 'messenger';
  let token = null;
  const authHeader = req.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/);
  if (match) {
    token = match[1];
    const account = tokenRegistry[token];
    if (account) {
      accountId = account.accountId;
      platform = account.platform;
    }
  }

  const entry = { data, cb, accountId, platform, provider: 'meta', token };

  if (!messages[rec]) {
    messages[rec] = [entry]
  } else {
    messages[rec].push(entry)
  }
});

// WhatsApp Cloud API send: POST /{phone_number_id}/messages. Mirrors
// /me/messages but keys the captured payload by `to` (the recipient user id),
// so GET /sent/:userId polls WhatsApp and Messenger sends the same way.
// The phone_number_id is captured as the accountId; it is on the wire in the URL path.
app.post('/:phoneNumberId/messages', express.json(), async (req, res) => {
  const data = req.body
  let sent

  const cb = (response) => {
    if (sent) return
    res.json(response)
    sent = true
  }

  setTimeout(() => {
    if (sent) return
    console.error('Timed out (whatsapp) in response to: ', util.inspect(data, null, 6))
    res.json(err)
    sent = true
  }, 10000)

  const rec = data && data.to
  if (!rec) {
    console.error('NO WHATSAPP RECIPIENT: ', data)
    return res.json(err)
  }

  const accountId = req.params.phoneNumberId;
  const platform = 'whatsapp';

  const entry = { data, cb, accountId, platform, provider: 'meta', token: null };

  if (!messages[rec]) {
    messages[rec] = [entry]
  } else {
    messages[rec].push(entry)
  }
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
