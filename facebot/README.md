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

`GET /sent/...` returns `{data, token, accountId, platform, provider, authToken}`. `data` is the full POST body, `token` is the callback token for `POST /respond/:token`, `provider` is `meta` (Graph routes), `turn` (`/v1/messages`) or `360dialog` (`/d360/messages`), and `authToken` is the Bearer token (or, on `/d360/messages`, the `D360-API-KEY`) the sender presented (`null` on `/:phoneNumberId/messages`).

### Turn.io

A Turn-connected number is still platform `whatsapp`; message-worker sends to `POST {TURN_BASE_URL}/v1/messages` with the number's own Bearer token (`documentation/turn-whatsapp.md`). The mock:

- resolves the account from the token via `/accounts`, and queues the send on the same per-user FIFO as Meta sends, tagged `provider: 'turn'`;
- answers an ack of `{res: 'success'}` with Turn's `{messages: [{id}]}`, and any other ack body with HTTP 400 and that body, because Turn reports errors with a 4xx where Graph uses a 200.

Fault kinds (see "Partner-provider faults" below): `rate_limit` (`{retryAfter?}`: 429 with `Retry-After`, default 1, and an `errors[]` body) and `errors` (`{errors: [...], status?}`: that `errors[]` body, status default 400).

Route order matters: `/v1/messages` and `/v1/media` are registered before `/:phoneNumberId/messages` and `/:phoneNumberId/media`, which would otherwise match them with `phoneNumberId = "v1"`.

### 360dialog

A 360dialog-connected number is platform `whatsapp`; message-worker sends to `POST {D360_BASE_URL}/messages` with the number's key in `D360-API-KEY`. The testrunner sets `D360_BASE_URL=http://facebot:3000/d360`. The mock:

- resolves the account from the key via `/accounts`, and queues the send on the shared per-user FIFO tagged `provider: '360dialog'`;
- answers 400 when `messaging_product`, `recipient_type`, `type` or `to` is missing, as 360dialog's schema requires them, and 401 without a key;
- answers an ack of `{res: 'success'}` with 360dialog's success body (`messaging_product`, `contacts`, `messages: [{id, message_status: 'accepted'}]`), and any other ack body with HTTP 400.

Fault kinds: `rate_limit` (`{retryAfter?}`: 429, `Retry-After` default 1), `graph_error` (`{code, message?, status?}`: a Graph body, status default 400), `string_error` (`{message?, status?}`: `{"error": message}`, status default 400) and `insufficient_balance` (403, `{"code":"insufficient_balance","error":...}`).

`/d360/messages` is registered before `/:phoneNumberId/messages`, which would otherwise match it with `phoneNumberId = "d360"`.

### Partner-provider faults

One store serves every partner-provider mock, sends and media uploads alike (`receiver/index.js`). Each mock declares its fault kinds; Turn and 360dialog sends are declared with `providerSendMock`, and the uploads with `mediaUpload`, which adds the `upload_error` kind (`{status?, body?}`, default 400 and `{"error": "Upload failed in test"}`).

- `POST /faults` — `{provider, kind, credential?, to?, count?, ...kind parameters}` makes the next `count` (default 1) requests to a mock of `provider` that knows `kind` answer with that fault, narrowed to the `credential` (Bearer token or `D360-API-KEY`) and, for sends, the recipient `to`. Narrow by `to` whenever tests run concurrently, so one test cannot consume another's fault. A faulted request is answered at once and never queued.
- `GET /faults` — `{pending, served}`; `served` records each fault answered (`provider`, `credential`, `to`, `kind`, `status`, `timestamp`).
- `POST /faults/reset` — `{provider?}`; clears that provider's pending and served faults, or every provider's.

Every send route, Meta's included, queues its send through one `queueSend`: the per-user FIFO entry, the reply when the test answers, and the 10-second timeout. A new partner provider is one `providerSendMock` declaration (and a `mediaUpload` line if it takes uploads).
