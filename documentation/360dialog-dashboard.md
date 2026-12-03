# WhatsApp providers in the dashboard: 360dialog and Turn

dashboard-server is one of the three components that know which provider a
WhatsApp number is reached through (`planning/provider-scaling.md`, "Where
providers live"). This page covers what it does per provider: health,
registration, message templates, and connecting a 360dialog number from its API
key. Sending and receiving are message-worker's and hermes' (see
`documentation/360dialog-whatsapp.md` and `documentation/turn-whatsapp.md`;
design in `planning/360dialog-integration.md`).

## The account and its provider

A number is one `credentials` row, `entity = 'whatsapp_business'`,
`key = <phone_number_id>`. `details.provider` selects the API:

| `details.provider` | API | key read from |
|---|---|---|
| absent, `""` or `"meta"` | Meta Graph (Cloud API) | `details.access_token` |
| `"360dialog"` | 360dialog Messaging API (`D360_BASE_URL`) | `details.access_token`, else `details.token` |
| `"turn"` | none in the dashboard | — |
| anything else | none; refused as an unknown provider | — |

`utils/providers` reads the field the same way message-worker's
`ParseProvider` does: an unknown value is never treated as Meta. Each research
group's own Fly user owns its rows (decision 8 in
`planning/provider-docs-pass.md`); there is no platform-wide 360dialog account.

## What each surface does

| surface | Meta | 360dialog | Turn / unknown |
|---|---|---|---|
| health (`GET /whatsapp/health`, `get_whatsapp_health`) | `GET {graph}/{id}?fields=…` | `GET {D360}/health_status?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier,name_status,status`, `D360-API-KEY` header; `throughput` listed in `unreported_fields` | no call; the number comes back with `error` saying why |
| register (`POST /whatsapp/register`, `register_whatsapp_number`) | as before | `409`, nothing called: 360dialog registers numbers during onboarding | `409`, nothing called |
| template create | `POST {graph}/{waba_id}/message_templates` | `POST {D360}/message_templates`, same payload, no `waba_id` | `400`, nothing called |
| template status refresh (PENDING rows) | `GET …/message_templates?name=` | `GET {D360}/message_templates/{fb_template_id}` per row, since no `name` filter is documented | skipped |
| template delete | `DELETE …?hsm_id=&name=`; code 100 = already gone | `DELETE {D360}/message_templates?hsm_id=&name=`; code 100 or HTTP 404 = already gone | `400` |
| connect | Embedded Signup | `POST /whatsapp/360dialog/connect` (below) | `devops/associate-whatsapp-number.sh --provider turn` (`turn-whatsapp.md`) |

Every 360dialog answer is normalised to Graph's shape
(`utils/d360/d360.core.js#normaliseResponse`): a Graph `{"error":{…}}` passes
through, 360dialog's own `{"error":"<string>"}` becomes
`{"error":{"code":<HTTP status or its "code">,"message":…}}`. This is the same
"bare HTTP status as the code" rule message-worker uses.

## Connecting a 360dialog number (route A)

The research group opens its own 360dialog account, runs Embedded Signup there,
generates an API key for the number and pastes it into the dashboard's
"WhatsApp through 360dialog" form (`/connect/whatsapp-360dialog`).

```
browser ──POST /whatsapp/360dialog/connect {api_key}──▶ dashboard-server
   1. GET {D360}/health_status?fields=id,platform_type,display_phone_number,verified_name
      (refuse unless platform_type = CLOUD_API; id is the phone_number_id)
   2. credentials row for the caller: create, or update their existing 360dialog row
   3. POST {D360}/v1/configs/webhook
        {"url": "{PROVIDER_WEBHOOK_BASE_URL}/360dialog/{phone_number_id}",
         "headers": {"X-Vlab-Webhook-Token": hex(HMAC-SHA256(PROVIDER_WEBHOOK_TOKEN_KEY, phone_number_id))}}
```

- Submitting again is safe. It is how a key is rotated: regenerating a key in
  360dialog revokes the old one and deletes the webhook, so the form must be
  run again after every regeneration. It is also the retry after a `502`
  (row written, webhook refused).
- A number already connected through Meta or Turn is refused (`409`). Moving a
  live number between providers is the provider-move runbook in
  `documentation/360dialog-whatsapp.md`, done by Virtual Lab with
  `devops/associate-whatsapp-number.sh --update`, because its steps
  (templates, media, Meta's conversation routing) have an order.
- A number owned by another Fly user is refused (`409`), by
  `unique_messaging_account` (migration 20).
- The key is never returned to the browser or logged: not by this call, and
  not by `GET /credentials`, which leaves out the token or key of every
  messaging account (Meta tokens included).

## Configuration

| env | default | meaning |
|---|---|---|
| `D360_BASE_URL` | `https://waba-v2.360dialog.io` | 360dialog Messaging API; tests point it at a local server |
| `PROVIDER_WEBHOOK_BASE_URL` | unset | hermes' host for partner webhooks (`https://fly-providers.vlab.digital` in production, `https://staging.fly-providers.vlab.digital` in staging; that ingress host serves only `/turn` and `/360dialog`) |
| `PROVIDER_WEBHOOK_TOKEN_KEY` | unset | the Virtual Lab webhook token key, from the optional `provider-webhook` secret. **Must be the same value hermes derives the token from**, or every 360dialog webhook gets 403 |

With the last two unset, the connect endpoint answers `503` and calls nothing;
every other path is unchanged. Template and health calls for 360dialog numbers
need only `D360_BASE_URL`.

## Not verified against a live number

From `planning/360dialog-integration.md` § UNVERIFIED, each isolated in one
pure function in `utils/d360/d360.core.js` or the client:

- that `/health_status` answers with the Graph fields at the top level, and
  that its `id` is the Meta `phone_number_id` (`parseIdentity`);
- that the template create payload matches Graph's field for field, and that
  `GET /message_templates/{id}` returns one template object with `name`,
  `language`, `status`;
- 360dialog's error bodies (`normaliseResponse`).

The token itself is not in doubt: `X-Vlab-Webhook-Token`, lowercase hex of
HMAC-SHA256 with the key's bytes as key and the `phone_number_id` as message, is
what hermes checks (`hermes/README.md`), and `d360.test.js` and hermes'
`signature.rs` assert the same test vector.

## Tests

`dashboard-server`: `utils/d360/d360.test.js` (core, and the client against a
local HTTP server), `api/whatsapp/whatsapp.providers.test.js`,
`api/whatsapp/whatsapp.controller.providers.test.js`,
`api/message-templates/message-templates.providers.test.js`.
`dashboard-client`: `containers/WhatsApp360dialog/d360Connect.test.js`.
