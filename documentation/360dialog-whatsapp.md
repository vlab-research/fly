# WhatsApp through 360dialog

A WhatsApp number can be connected through 360dialog instead of Meta's Cloud
API. As with Turn (`documentation/turn-whatsapp.md`), a 360dialog number is an
ordinary WhatsApp account to everything past the two edges: platform
`whatsapp`, conversation identity `(whatsapp, account_id, user_id)`. Only hermes
(inbound), message-worker (outbound) and dashboard-server (health, templates,
connecting a number: `documentation/360dialog-dashboard.md`) know the
provider. Inbound events leave hermes in WhatsApp's own (Cloud API) shape and
send failures leave message-worker as Meta error codes, the interim shared error
language (`planning/provider-scaling.md`).

Design and open assumptions: `planning/360dialog-integration.md`. Moving a live
number between providers: "Moving a live number to another provider" below.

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
    HTTP status: 5xx retried in the worker, other 4xx not; except 401 and 403
    (a bad key, a blocked number), which are `AccountError`s (below);
  - 429 is always retried, waiting at least `Retry-After`, and is reported as
    130429 once the retry budget is spent. This rule is shared with Turn.
- 403 `{"code":"insufficient_balance"}` (the customer's prepaid balance is
  empty) is not a participant failure: the conversation goes to **ERROR**, which
  dean retries, and message-worker logs it at error level. Every send on that
  number fails until the account owner tops up. In message-worker this is an
  `AccountError`, the provider-neutral kind. So is any 401 or 403 without a
  Meta code (a revoked key): ERROR, dean retries, logged at error level.
  Account-level alerting beyond that (locked numbers, one alert per number
  instead of a retry per participant) is VIR-133.
- A 2xx answer that carries an error with no code is a plain error (ERROR,
  dean retries), as for every provider.
- There is no client-side pacing: 360dialog allows 80 msg/s per number, the
  same as the Cloud API, and a 429 is retried on the worker's jittered backoff
  ladder, as for Turn.
- Media goes by `link` (`MEDIA_PROVIDERS` `360dialog.modes = ["link"]`): no
  handle lookup, and dashboard-server keeps no handles for 360dialog numbers.
  Whether 360dialog accepts ids from its own `/media` upload is unprobed; the
  upload spec exists, so adding `"handle"` to its modes turns both sides on
  (`documentation/media.md` §6).
- The WhatsApp send echo is emitted exactly as for the Cloud API.

```
replybot ─▶ commands ─▶ message-worker ── credentials.details.provider = "360dialog"
                              │
                              └─POST {D360_BASE_URL}/messages, D360-API-KEY ─▶ 360dialog ─▶ WhatsApp ─▶ participant
```

360dialog is one entry of message-worker's provider table (`waProviders`,
`message-worker/README.md` "WhatsApp providers"); the send and the error
mapping are shared with Meta and Turn. Configuration lives in
`devops/values/{staging,production}.yaml` under `message-worker`. Neither value does anything until an account carries
`provider = "360dialog"`.

## Connecting a number (webhook)

The dashboard's "WhatsApp through 360dialog" form writes the `credentials` row
and sets the webhook with the right token (`documentation/360dialog-dashboard.md`).
Nothing changes in hermes. It is the only path that checks the key against
`/health_status` and sets the webhook, so it is the way to connect a number, to
rotate its key (regenerating the key in 360dialog deletes the webhook; submit
the new key) and to retry after its webhook call failed (`502`).

`devops/associate-whatsapp-number.sh --provider 360dialog` only writes the row.
It exists for what the form refuses, a provider move (below): after it, the
owner submits the same key in the form, which then finds a 360dialog row of
theirs, updates it and sets the webhook.

Webhook URLs use hermes' partner-webhook host, `fly-providers.vlab.digital`
(staging `staging.fly-providers.vlab.digital`), which routes only `/turn` and
`/360dialog`, so those routes can later move to their own hermes release without
re-pointing any number.

`PROVIDER_WEBHOOK_TOKEN_KEY` is set up once per environment in the
`provider-webhook` secret, which dashboard-server (sets tokens) and hermes
(checks them) both read: generate it into
`dashboard-server/.env-provider-webhook-<env>`
(`dashboard-server/.env-provider-webhook-example`), apply with
`bash devops/secrets.sh <ns> provider-webhook dashboard-server/.env-provider-webhook-<env>`,
then restart both `deployment/gbv-hermes` and `deployment/gbv-dashboard`.

## Moving a live number to another provider

One procedure for every move: Turn or direct Cloud API to 360dialog, and any
later move between providers. Rare, done by Virtual Lab by hand. The order
matters, because Meta switches routing in one step.

1. **New provider on the number.** The customer adds the new provider to the
   number (Embedded Signup, existing number). The old provider is not removed.
2. **Check the `phone_number_id` is unchanged.** It must equal our
   `credentials.key` (for 360dialog, the dashboard form shows the key's
   `phone_number_id`; 360dialog's Hub shows it too). If it differs, stop: the move would start new
   conversations for every participant, because `states` is keyed on
   `(userid, pageid)`.
3. **Templates.** They do not carry over to the new Messaging account. Until
   they are duplicated there (360dialog support does this on request) and
   APPROVED, template sends fail with **132001**, although our
   `message_templates` rows still say APPROVED.
4. **Credentials row and webhook.** Rewrite the existing row; a second row is
   refused by `unique_messaging_account`:
   ```bash
   WHATSAPP_ACCESS_TOKEN=<new provider's token or key> bash devops/associate-whatsapp-number.sh \
     --update --provider <turn|360dialog|meta> <namespace> <owner email> <phone_number_id> [waba_id]
   ```
   It replaces `provider`, `access_token` and `waba_id` (the old provider's
   Messaging account id; required again only for `meta`) and keeps the rest.
   For 360dialog the owner then submits the same key in the dashboard form,
   which sets the webhook; for Turn the script prints the URL to paste into
   Turn. Then wait `TOKEN_CACHE_TTL` (300 s by default) so every
   message-worker replica sends through the new provider.
5. **Media.** Cached `media_handle` ids belong to the old provider, and
   message-worker only uses ids the number's current provider issued
   (`documentation/media.md` §6). A number moved to 360dialog sends media by
   link and needs nothing. A number moved to Turn sends media only by a Turn
   id: until the reconciler has re-uploaded the owner's library through Turn,
   media sends go to ERROR (and are retried by dean once it has). The script
   writes the row directly, so it does not start the dashboard's
   reconcile-on-connect; before step 6, run the one-account pass from a
   dashboard pod and check its `run complete` line shows no failures:
   ```bash
   kubectl exec -n <namespace> deploy/gbv-dashboard -- \
     node scripts/media-reconcile.js --account <phone_number_id>
   ```
   (or wait for the hourly CronJob, `17 * * * *`).
6. **Conversation routing.** Only now does the customer switch Conversation
   routing to the new provider in Business Suite.

   Between steps 4 and 6, free-form sends fail with **131070** ("another app
   is controlling this thread"), which is not in `DEAN_FB_CODES`, so those
   participants stay BLOCKED. Either do 4 to 6 within minutes of each other at
   a quiet hour and re-drive the BLOCKED ones by hand, or add 131070 to
   `DEAN_FB_CODES` (`devops/values/<env>.yaml`) for the move.
7. **Old provider.** Keep its flows off (Turn). Remove it only after a day of
   clean traffic.

## Media

360dialog numbers send media by link and get no cached handles; nothing sends
the 360dialog key to Graph. Switching 360dialog to handles is a
`MEDIA_PROVIDERS` change (`documentation/media.md` §6).

## Tests

- Unit: `message-worker/provider_test.go` (`go test -race ./...`);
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
