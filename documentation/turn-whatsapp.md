# WhatsApp through Turn.io

A WhatsApp number can be connected through Turn.io instead of Meta's Cloud API.
To everything past the two edges, a Turn number is an ordinary WhatsApp account:
platform `whatsapp`, conversation identity `(whatsapp, account_id, user_id)`,
the same replybot, scribble, dean and formcentral behaviour. Only hermes
(inbound) and message-worker (outbound) know which provider an account uses.

Built from Turn's documentation; the open assumptions and why we did this are in
`planning/turn-integration.md` and `planning/whatsapp-resilience/`.

## Data flow

```
participant ─▶ WhatsApp ─▶ Turn ──POST /turn/{account_id}/{token}──▶ hermes
                                                                │ check token, rewrite to Cloud items,
                                                                │ stamp phone_number_id = account_id
                                                                ▼
                          same Kafka events as POST /whatsapp ─▶ replybot ─▶ … ─▶ message-worker
                                                                                     │ credentials.details.provider = "turn"
participant ◀─ WhatsApp ◀─ Turn ◀──POST {TURN_BASE_URL}/v1/messages, Bearer <token>──┘
```

## The account

One `credentials` row, `entity = 'whatsapp_business'`, `key = <account_id>`:

| field | meaning |
|---|---|
| `details.provider` | `"turn"`. Absent or `"meta"` means the Cloud API. Any other value makes sends fail (conversation goes to ERROR). |
| `details.access_token` | The Turn API token for this number (Turn: Settings → API & Webhooks). Turn tokens expire; rotate before the date Turn shows. |
| `key` / `details.id` | `account_id`: the number's Meta `phone_number_id` (digits, read from the provider's number settings or Meta's WhatsApp Manager), as for every WhatsApp provider. `devops/associate-whatsapp-number.sh` refuses anything else. It is also the path segment of the webhook URL. |

`account_id` identifies the number, not the provider relationship: `states` is
keyed on `(userid, pageid)`, so keeping the `phone_number_id` is what lets the
number move to Meta or 360dialog later without restarting every conversation.

## Inbound (hermes)

- `POST /turn/{account_id}/{token}` (recommended) or `POST /turn/{account_id}`
  with the token in an `X-Vlab-Webhook-Token` header. No GET handshake.
- The token is `hex(HMAC-SHA256(PROVIDER_WEBHOOK_TOKEN_KEY, account_id))`. hermes
  computes it in-process from the path's `account_id` and one Virtual Lab key,
  so it needs no database, no lookup and no per-number secret: only that key
  (the `provider-webhook` k8s secret shared with dashboard-server,
  `dashboard-server/.env-provider-webhook-example`) and Kafka.
  The same key and rule serve 360dialog (`documentation/360dialog-whatsapp.md`).
  The research group never sees the key; it is ours.
- Turn's own `X-Turn-Hook-Signature` is not checked: it is keyed with a secret
  Turn generates per webhook, which hermes would have to store per number.
- **Path, not header, is the recommended Turn setup**, because whether Turn's
  webhook settings accept a custom header is unconfirmed. Both work without a code
  change; switch to the header if Turn supports it, since a path token also lands
  in proxy access logs.
- Responses: no token → 401, wrong token (or one for another account) → 403,
  key unset in hermes → 503, a subscription other than `whatsapp` → 200 and
  dropped, body not JSON → 400. Turn stops retrying on any 4xx; there is no 404,
  because an unknown account cannot be told apart from a forged call.
- Turn sends the on-premise WhatsApp shape (top-level `messages[]`/`statuses[]`,
  no `entry/changes`, no `phone_number_id`). hermes produces, per item, exactly
  what `/whatsapp` produces for the same Cloud item. A status whose recipient is
  only at `message.recipient_id` has it copied to `recipient_id`.
- Turn drops webhook events after about six minutes of failed delivery; a hermes
  outage longer than that loses participant messages.

## Outbound (message-worker)

- `POST {TURN_BASE_URL}/v1/messages`, `Authorization: Bearer <token>`. The body is
  the Cloud API body without `messaging_product`.
- Turn is one entry of message-worker's provider table (`waProviders`,
  `message-worker/README.md` "WhatsApp providers"); the send and the error
  mapping are shared with Meta and 360dialog.
- Turn's error bodies (`errors[]`) and Graph bodies (`error{}`) are mapped to the
  Meta error code, so retries and BLOCKED handling match the Cloud API path. An
  error with no code, including one in a 2xx body, is a plain error: the
  conversation goes to ERROR, which dean retries, not BLOCKED.
- A 401 or 403 with no Meta code (an expired or revoked token) is an
  `AccountError`: the conversation goes to ERROR, dean retries it, and
  message-worker logs it at error level. Every send on the number fails until
  the token is rotated (`associate-whatsapp-number.sh --update`).
- 429 is always retried, waiting at least `Retry-After`. A 429 still failing after
  the retry budget is reported as 130429, which dean's blocked sweep retries.
  The rule is shared with 360dialog (`documentation/360dialog-whatsapp.md`).
- There is no client-side pacing. Turn's per-number limit (default 60 calls a
  minute) is enforced by Turn's 429, retried on the worker's jittered backoff
  ladder like any retriable error (`message-worker/README.md`, "Provider rate
  limits").
- Media goes by handle only (`MEDIA_PROVIDERS` `turn.modes = ["handle"]`).
  dashboard-server uploads each asset through Turn's `POST /v1/media` (fan-out
  on upload, the hourly reconciler, and a one-account reconcile as soon as the
  number's credentials are written) and records the id with provider `turn`.
  The worker looks up only that id; with none (not uploaded yet, or only a Meta
  id from before the number moved) the send is a plain error, the conversation
  goes to ERROR, and dean retries it once the reconciler has uploaded. Whether
  Turn accepts `link` on plain media is unconfirmed on a live number; if it
  does, adding `"link"` to its modes removes that wait. `documentation/media.md`.
- The WhatsApp send echo is emitted exactly as for the Cloud API.

## Not covered

Message templates, the WhatsApp health read and number registration are not
available for a Turn number, and dashboard-server says so instead of calling
Graph with the Turn token: template CRUD answers `400`, health returns the
number with `error` "Turn has no health API", and `register_whatsapp_number`
answers `409` (`documentation/360dialog-dashboard.md`). Embedded Signup
still talks to Meta's Graph API and does not work for a Turn number. Media
pre-upload goes through Turn's `/v1/media` (`documentation/media.md`).

## Connecting a Turn number

1. In Turn, for the number: create an API token; make sure no journeys or
   automations are active (they would answer participants too).
2. Find the number's `phone_number_id` (its `account_id`), then write the
   `credentials` row and get the webhook URL:
   ```bash
   WHATSAPP_ACCESS_TOKEN=<turn token> bash devops/associate-whatsapp-number.sh \
     --provider turn <namespace> <researcher email> <account_id>
   ```
   It checks the researcher exists and the id is free, writes the row above,
   and prints `https://<providers host>/turn/<account_id>/<token>`, the token
   computed by `devops/provider-webhook-token.sh` from
   `dashboard-server/.env-provider-webhook-<env>`.
3. Nothing changes in hermes. (Once per environment only: generate
   `PROVIDER_WEBHOOK_TOKEN_KEY` into `dashboard-server/.env-provider-webhook-<env>`,
   apply with `devops/secrets.sh <ns> provider-webhook dashboard-server/.env-provider-webhook-<env>`,
   then restart `deployment/gbv-hermes` and `deployment/gbv-dashboard`. The
   same secret serves 360dialog.)
4. In Turn, point the webhook at the printed URL, subscription `whatsapp`.
   The host is `PROVIDER_WEBHOOK_BASE_URL` in `devops/values/<env>.yaml`
   (`fly-providers.vlab.digital`, staging `staging.fly-providers.vlab.digital`),
   hermes' host for partner webhooks, which serves only `/turn` and
   `/360dialog`. Turn's own HMAC secret for the webhook can be left as Turn
   generates it; hermes does not use it.
5. Ask Turn to raise the number's API limit before a busy study: at the default
   60/min, bursts above it are absorbed by 429 retries, and a send still refused
   after the retry budget is BLOCKED (130429) until dean's sweep retries it.

Rotating the Turn token: rerun step 2 with `--update` and the new token. Moving
a live number to or from Turn: `documentation/360dialog-whatsapp.md`, "Moving a
live number to another provider".

## Tests

`facebot` mocks Turn's `/v1/messages` and `/v1/media`; the testcontainers suite
has a `Turn WhatsApp provider` block covering referral start, a full survey,
token rejection, failed statuses, 429 retry and isolation from Meta numbers.
See `documentation/testing.md`.
