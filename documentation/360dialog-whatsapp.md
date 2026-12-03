# WhatsApp through 360dialog

A WhatsApp number can be connected through 360dialog instead of Meta's Cloud
API. As with Turn (`documentation/turn-whatsapp.md`), a 360dialog number is an
ordinary WhatsApp account to everything past the two edges: platform
`whatsapp`, conversation identity `(whatsapp, account_id, user_id)`. Only hermes
(inbound), message-worker (outbound) and dashboard-server (health, templates,
connecting a number: `documentation/360dialog-dashboard.md`) know the
provider. Everything that leaves them is Meta-shaped, error codes included.

Design, open assumptions and the provider-move runbook:
`planning/360dialog-integration.md`.

## The account

One `credentials` row, `entity = 'whatsapp_business'`, `key = <phone_number_id>`:

| field | meaning |
|---|---|
| `details.provider` | `"360dialog"` |
| `details.access_token` | The number's 360dialog API key (`D360-API-KEY`). Keys are per number; generating a new one revokes the old one and removes the number's webhook URL. |
| `key` / `details.id` | Meta's real `phone_number_id`, not an opaque id: it is what keeps conversation state continuous when a number moves between providers. |

## Inbound (hermes)

```
participant ─▶ WhatsApp ─▶ 360dialog ──POST /360dialog/{account_id}──▶ hermes
                                       X-Vlab-Webhook-Token: <token>     │ check token,
                                       body: Meta's Cloud API webhook    │ drop changes for other numbers,
                                                                         ▼ walk entries as /whatsapp
                                              same Kafka events as POST /whatsapp ─▶ replybot ─▶ …
```

- `POST /360dialog/{account_id}` with the token in `X-Vlab-Webhook-Token`
  (recommended: 360dialog's webhook API accepts custom headers), or
  `POST /360dialog/{account_id}/{token}`. No GET handshake.
- The token is `hex(HMAC-SHA256(PROVIDER_WEBHOOK_TOKEN_KEY, account_id))`, the
  same key and rule as Turn. **hermes stays stateless**: it computes the token
  in-process from the path's `account_id` and compares it in constant time. It
  has no database, no credentials lookup and no per-number secret; it needs only
  `PROVIDER_WEBHOOK_TOKEN_KEY` (the `provider-webhook` k8s secret) and Kafka.
- 360dialog's own `x-360dialog-signature` is not checked: its secret is per
  360dialog client account, so hermes would have to store one per customer.
- The body is Meta's Cloud API webhook unchanged. hermes runs the same entry
  walk as `/whatsapp`, so the Kafka records are byte-identical to a direct
  Cloud API number's.
- Each change must be for the path's account: a change whose
  `metadata.phone_number_id` differs from `{account_id}` (or is absent) is
  dropped with a `[DROP] 360dialog webhook ...` error log. This compares body
  to path; nothing is looked up. The request is still answered 200, because a
  retry cannot fix a misrouted webhook and 360dialog slows numbers whose
  webhook keeps failing.
- Responses: no token → 401, wrong token (or one for another account) → 403,
  key unset in hermes → 503 (so 360dialog keeps retrying while we fix it), body
  not JSON → 400, otherwise 200. `FB_APP_SECRET` does not apply to this route.

## Outbound (message-worker)

- `POST {D360_BASE_URL}/messages` (default `https://waba-v2.360dialog.io`) with
  header `D360-API-KEY: <access_token>` and no `Authorization`. The key selects
  the number; there is no `phone_number_id` in the path.
- The body is the Cloud API body, byte for byte what the Meta path sends,
  including `messaging_product`, `recipient_type` and `type`, which 360dialog
  requires.
- Errors are translated to what the Cloud API would have produced:
  - a Graph body `{"error":{"code":131047,...}}` keeps its Meta code, so BLOCKED,
    `WHATSAPP_RETRY_CODES` and dean's `DEAN_FB_CODES` behave as on the Cloud API;
  - 360dialog's own `{"error":"<string>"}` has no code and is reported as the
    HTTP status: 5xx retried in the worker, other 4xx not (a bad key is 401, a
    blocked number 403, both BLOCKED);
  - 429 is always retried, waiting at least `Retry-After`, and is reported as
    130429 once the retry budget is spent. This rule is shared with Turn.
- 403 `{"code":"insufficient_balance"}` (the customer's prepaid balance is
  empty) is not a participant failure: the conversation goes to **ERROR**, which
  dean retries, and message-worker logs it at error level. Every send on that
  number fails until the account owner tops up. Account-level failures in
  general are VIR-133.
- Pacing is off by default (`D360_RATE_PER_MINUTE=0`): 360dialog allows 80
  msg/s per number, the same as the Cloud API, which is not paced either. A
  positive value paces each number per replica, as `TURN_RATE_PER_MINUTE` does.
- Media goes by `link`. Cached `media_handle` ids are Meta media ids, assumed
  unusable through 360dialog, so the worker skips the handle lookup for a
  360dialog account (an interim rule until `planning/provider-media.md` §9
  phase 4). It never refuses the send as Turn does.
- The WhatsApp send echo is emitted exactly as for the Cloud API.

```
replybot ─▶ commands ─▶ message-worker ── credentials.details.provider = "360dialog"
                              │
                              └─POST {D360_BASE_URL}/messages, D360-API-KEY ─▶ 360dialog ─▶ WhatsApp ─▶ participant
```

Configuration lives in `devops/values/{staging,production}.yaml` under
`message-worker`. Neither value does anything until an account carries
`provider = "360dialog"`.

## Connecting a number (webhook)

The dashboard's "WhatsApp through 360dialog" form writes the `credentials` row
and sets the webhook with the right token (`documentation/360dialog-dashboard.md`).
Nothing changes in hermes. By hand, for example after the form's webhook call
failed:

1. Compute the number's token:
   `bash devops/provider-webhook-token.sh dashboard-server/.env-provider-webhook-<env> <phone_number_id>`.
2. Set the number's webhook with its own key:
   `POST https://waba-v2.360dialog.io/v1/configs/webhook`,
   `{"url": "https://<hermes host>/360dialog/<phone_number_id>", "headers": {"X-Vlab-Webhook-Token": "<token>"}}`.
   Regenerating the API key deletes this webhook; set it again after.

`PROVIDER_WEBHOOK_TOKEN_KEY` is set up once per environment in the
`provider-webhook` secret, which dashboard-server (sets tokens) and hermes
(checks them) both read: generate it into
`dashboard-server/.env-provider-webhook-<env>`
(`dashboard-server/.env-provider-webhook-example`), apply with
`bash devops/secrets.sh <ns> provider-webhook dashboard-server/.env-provider-webhook-<env>`,
then restart both `deployment/gbv-hermes` and `deployment/gbv-dashboard`.

## Not covered yet

Media pre-upload still talks to Meta's Graph API (phase 7 of the plan). Media
fan-out and the reconciler try Graph with the 360dialog key and log a failure
per asset, as for Turn (`documentation/media.md`).

## Tests

- Unit: `message-worker/d360_test.go` (`go test -race ./...`);
  `hermes/tests/handlers.rs` for the token (header, path, missing, wrong, unset
  key), byte-identity with `/whatsapp` and the `phone_number_id` check.
- e2e: `describe('360dialog WhatsApp provider')` in
  `facebot/testrunner/test.tc.ts`: inbound through hermes `/360dialog`, outbound
  against facebot's `/d360/messages` mock and its fault injection
  (`facebot/README.md`).

## Needs a live number

From the plan's UNVERIFIED list, the ones that decide outbound behaviour:

1. Whether Meta-side rejections (131047, 131026) arrive Graph-shaped or
   flattened to `{"error":"<string>"}`. If flattened, they surface as a bare 400
   and are BLOCKED with code 400, which dean's blocked sweep does not retry.
2. Whether a 429 carries `Retry-After`.
3. That media by `link` is accepted on plain media messages.
4. Whether a Scale-tier number's key `address` (base URL) differs from
   `D360_BASE_URL`.
