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
participant ─▶ WhatsApp ─▶ Turn ──POST /turn/{account_id}──▶ hermes
                                   X-Turn-Hook-Signature        │ verify, rewrite to Cloud items,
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
| `key` / `details.id` | `account_id`: an opaque, globally unique id we choose (the number's Meta `phone_number_id` when the owner can read it from Business Manager). It is also the path segment of the webhook URL. |

Changing `account_id` later starts new conversations for everyone, because
`states` is keyed on `(userid, pageid)`.

## Inbound (hermes)

- `POST /turn/{account_id}`, no GET handshake.
- The secret for each account comes from `TURN_WEBHOOK_SECRETS`, a JSON map
  `{account_id: hmac_secret}` held in the `hermes-turn` k8s secret
  (`hermes/.env-turn-example`). Malformed JSON stops hermes from starting.
- Responses: unknown account → 404, bad or missing signature → 401, a
  subscription other than `whatsapp` → 200 and dropped, body not JSON → 400.
  Turn stops retrying on any 4xx.
- Turn sends the on-premise WhatsApp shape (top-level `messages[]`/`statuses[]`,
  no `entry/changes`, no `phone_number_id`). hermes produces, per item, exactly
  what `/whatsapp` produces for the same Cloud item. A status whose recipient is
  only at `message.recipient_id` has it copied to `recipient_id`.
- Turn drops webhook events after about six minutes of failed delivery; a hermes
  outage longer than that loses participant messages.

## Outbound (message-worker)

- `POST {TURN_BASE_URL}/v1/messages`, `Authorization: Bearer <token>`. The body is
  the Cloud API body without `messaging_product`.
- Turn's error bodies (`errors[]`) and Graph bodies (`error{}`) are mapped to the
  Meta error code, so retries and BLOCKED handling match the Cloud API path.
- 429 is always retried, waiting at least `Retry-After`. A 429 still failing after
  the retry budget is reported as 130429, which dean's blocked sweep retries.
  The rule is shared with 360dialog (`documentation/360dialog-whatsapp.md`).
- Each Turn number is paced to `TURN_RATE_PER_MINUTE` sends per replica (default
  60, Turn's default limit). A paced send holds a worker from the shared pool.
- Media goes by link. Turn media upload is not implemented, and dashboard-server's
  media fan-out and hourly reconciler treat a Turn account like any WhatsApp
  account: they post the file to Graph `/{account_id}/media` with the Turn token,
  which fails, so no handle is written and the worker sends the asset's public
  URL. Each upload and each reconciler run logs one failure per asset for each
  Turn account (`documentation/media.md`).
- Media by id is refused on Turn accounts with `ErrTurnMediaHandle` (plain error,
  conversation → ERROR). It fires only when a **Meta** handle exists under the
  same `account_id`, e.g. a number that was on the Cloud API before it moved to
  Turn. Whether Turn accepts `link` on plain media messages is unconfirmed on a
  live number.
- The WhatsApp send echo is emitted exactly as for the Cloud API.

## Not covered

Message templates, the WhatsApp health read and number registration are not
available for a Turn number, and dashboard-server says so instead of calling
Graph with the Turn token: template CRUD answers `400`, health returns the
number with `error` "Turn has no health API", and `register_whatsapp_number`
answers `409` (`documentation/360dialog-dashboard.md`). Embedded Signup and
media pre-upload still talk to Meta's Graph API and do not work for a Turn
number. The agreed media design for providers is
`planning/provider-media.md` (not built).

## Connecting a Turn number

1. In Turn, for the number: create an API token; make sure no journeys or
   automations are active (they would answer participants too).
2. Choose `account_id`; insert the `credentials` row above for the researcher.
3. Add `{"<account_id>": "<hmac_secret>"}` to `hermes/.env-turn-<env>`, apply with
   `devops/secrets.sh <ns> hermes-turn hermes/.env-turn-<env>`, then
   `kubectl rollout restart deployment/gbv-hermes -n <ns>`.
4. In Turn, point the webhook at `https://<hermes host>/turn/<account_id>` with
   that secret, subscription `whatsapp`.
5. Ask Turn to raise the number's API limit, then raise `TURN_RATE_PER_MINUTE`
   in `devops/values/<env>.yaml` to match.

## Tests

`facebot` mocks Turn's `/v1/messages` and `/v1/media`; the testcontainers suite
has a `Turn WhatsApp provider` block covering referral start, a full survey,
signature rejection, failed statuses, 429 retry and isolation from Meta numbers.
See `documentation/testing.md`.
