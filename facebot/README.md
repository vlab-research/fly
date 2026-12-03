# Facebot

Fake facebook chatbot used for testing purposes.

## Mock Endpoints (`receiver/index.js`)

### Message Send (Polling)

- `POST /me/messages` — Messenger message send, queues for polling
- `POST /:phoneNumberId/messages` — WhatsApp message send, queues for polling
- `POST /v1/messages` — Turn.io WhatsApp send; queues for polling (see "Turn.io" below)
- `GET /sent/:id` — Poll and retrieve the next queued message for a user, any account
- `GET /sent/:accountId/:userId` — Poll the next queued message for a user on one account
- `POST /respond/:token` — Callback response to a polled message

### Message Handoff

- `POST /me/pass_thread_control` — Handoff/thread control response (handover protocol)

### Media Upload (Pre-upload Fan-out)

- `POST /me/message_attachments` — Messenger attachment upload; returns `{attachment_id: "<id>"}`
- `POST /:phoneNumberId/media` — WhatsApp media upload; returns `{id: "<id>"}`
- `POST /v1/media` — Turn.io media upload; returns `{media: [{id: "<id>"}]}`. It parses the request with `express.json()`, so a multipart or raw-bytes upload is recorded with an empty `body`: the record shows that a call was made, by which token, but nothing about the uploaded file

### Inspection Routes

- `GET /uploads` — Returns array of all recorded uploads
- `POST /uploads/reset` — Clears recorded uploads and returns `{reset: true}`

**Upload Record Shape**: Each upload in `/uploads` contains `endpoint`, `timestamp`, `id`, `body`, and `phoneNumberId` (Meta WhatsApp) or `provider: 'turn'` + `accountId` (Turn).

### Account registration

- `POST /accounts` — `{token, accountId, platform}` or an array of them. Maps a Bearer token to its account, for routes where the account is not in the URL (`/me/messages`, `/v1/messages`).
- `POST /accounts/reset` — clears the registry.

### Polled entry shape

`GET /sent/...` returns `{data, token, accountId, platform, provider, authToken}`. `data` is the full POST body, `token` is the callback token for `POST /respond/:token`, `provider` is `meta` (Graph routes) or `turn` (`/v1/messages`), and `authToken` is the Bearer token the sender presented (`null` on `/:phoneNumberId/messages`).

### Turn.io

A Turn-connected number is still platform `whatsapp`; message-worker sends to `POST {TURN_BASE_URL}/v1/messages` with the number's own Bearer token (`planning/turn-integration.md` §2.3). The mock:

- resolves the account from the token via `/accounts`, and queues the send on the same per-user FIFO as Meta sends, tagged `provider: 'turn'`;
- answers an ack of `{res: 'success'}` with Turn's `{messages: [{id}]}`, and any other ack body with HTTP 400 and that body, because Turn reports errors with a 4xx where Graph uses a 200.

Fault injection, for retry and error tests. A faulted send is answered at once and never queued:

- `POST /turn/faults` — `{token, to?, count?, kind: 'rate_limit', retryAfter?}` makes the next `count` (default 1) Turn sends for `token` (and, if given, to recipient `to`) return 429 with `Retry-After` (default 1) and an `errors[]` body. `{token, to?, count?, kind: 'errors', status?, errors: [...]}` returns that `errors[]` body with `status` (default 400). Narrow by `to` whenever tests run concurrently, so one test cannot consume another's fault.
- `GET /turn/faults` — `{pending, served}`; `served` records each fault answered (`token`, `to`, `kind`, `status`, `timestamp`).
- `POST /turn/faults/reset` — clears both.

Route order matters: `/v1/messages` and `/v1/media` are registered before `/:phoneNumberId/messages` and `/:phoneNumberId/media`, which would otherwise match them with `phoneNumberId = "v1"`.