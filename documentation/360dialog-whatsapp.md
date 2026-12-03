# WhatsApp through 360dialog

A WhatsApp number can be connected through 360dialog instead of Meta's Cloud
API. As with Turn (`documentation/turn-whatsapp.md`), a 360dialog number is an
ordinary WhatsApp account to everything past the two edges: platform
`whatsapp`, conversation identity `(whatsapp, account_id, user_id)`. Only hermes
(inbound), message-worker (outbound) and, later, dashboard-server know the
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

## Not covered yet

Message templates, the WhatsApp health tool, number registration and media
pre-upload still talk to Meta's Graph API (phases 5 to 7 of the plan). Media
fan-out and the reconciler try Graph with the 360dialog key and log a failure
per asset, as for Turn (`documentation/media.md`).

## Tests

- Unit: `message-worker/d360_test.go` (`go test -race ./...`).
- e2e: `describe('360dialog WhatsApp provider: outbound')` in
  `facebot/testrunner/test.tc.ts`, against facebot's `/d360/messages` mock and
  its fault injection (`facebot/README.md`).

## Needs a live number

From the plan's UNVERIFIED list, the ones that decide outbound behaviour:

1. Whether Meta-side rejections (131047, 131026) arrive Graph-shaped or
   flattened to `{"error":"<string>"}`. If flattened, they surface as a bare 400
   and are BLOCKED with code 400, which dean's blocked sweep does not retry.
2. Whether a 429 carries `Retry-After`.
3. That media by `link` is accepted on plain media messages.
4. Whether a Scale-tier number's key `address` (base URL) differs from
   `D360_BASE_URL`.
