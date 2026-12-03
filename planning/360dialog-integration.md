# 360dialog as a WhatsApp provider: plan (2026-11-30)

Status: PLAN, partly built. Research done against 360dialog's docs on
2026-11-30. **Phase 2 (worker) and phase 3's outbound half (facebot
`/d360/messages` mock, e2e tests 5 to 10) built 2026-12-03** on
`feature/vir-124-turn-whatsapp`; see "Build notes" under Phases. **Route A (direct client) chosen 2026-12-03**; see "Onboarding other
businesses" and the decisions log. Items still marked **UNVERIFIED** need a
live number or an answer from 360dialog before we rely on them; the full list
is at the end.

Read first: `documentation/turn-whatsapp.md` (the seam this reuses),
`planning/turn-integration.md` (format and decisions this follows),
`planning/provider-scaling.md` (where providers live, credentials, webhook
auth), `planning/provider-media.md` (media for every provider),
`planning/whatsapp-resilience/`.

Branch: build this on its own feature branch and worktree, short-lived and
merged quickly and often. Whoever builds it decides when the Turn branch
(`feature/vir-124-turn-whatsapp`) merges.

## Why

- Direct Cloud API through our own Meta Tech Provider approval is the best
  route, but the approval has stalled.
- Customers other than the World Bank need a way to connect WhatsApp numbers
  owned by their own verified business.
- Turn does not fit them as a default (`planning/whatsapp-resilience/
  research-turn-twilio-telnyx.md`): pricing per monthly active user on a quote,
  60 calls/min per number by default, no quality API, and each customer
  contracts with Turn.
- 360dialog fits better: its Messaging API is the Cloud API passed through, a
  flat fee per number, 80 msg/s by default with a paid upgrade to 1,000/s.
- The Turn work already built the per-account provider seam this needs
  (`credentials.details.provider`).

What it does not buy:

- Protection from bans. Meta enforces on the WABA and the business whichever
  provider sends (`planning/whatsapp-resilience/README.md`).
- **A way around Tech Provider approval at scale.** This corrects the draft. A
  360dialog *partner* can onboard at most 3 numbers before it must itself be a
  Meta Tech Provider, which needs the same Meta App Review that has stalled
  (see "Onboarding" below). The route that avoids Tech Provider status is the
  customer signing up with 360dialog directly and handing us an API key
  (route A), which is the route chosen.

## What we know (verified 2026-11-30)

Each fact links to the 360dialog page it came from. Draft claims that were wrong
are marked **Corrected**.

### Messaging API (outbound)

- Base URL `https://waba-v2.360dialog.io`; send is `POST /messages`; no
  `phone_number_id` in the path, the API key selects the number. Auth header
  `D360-API-KEY: <key>`, not Bearer. Confirmed.
  [Send and receive messages](https://docs.360dialog.com/docs/guides/send-and-receive-messages),
  [Messages API reference](https://docs.360dialog.com/docs/messaging-api/api-reference/messages)
- Body is the Cloud API body. **`messaging_product`, `recipient_type` and `type`
  are required** by the OpenAPI schema (unlike Turn). `to`, or `recipient` for a
  BSUID, names the user. Media objects take `id` or `link`. Same pages.
- Success body is Graph-shaped:
  `{"messaging_product","contacts":[...],"messages":[{"id","message_status"}]}`,
  with `message_status` one of `accepted`, `held_for_quality_assessment`,
  `paused`.
  [Messages API reference](https://docs.360dialog.com/docs/messaging-api/api-reference/messages)
- **Corrected: the error shape is not documented as Graph-shaped.** The OpenAPI
  schema gives 400/401/500 as `{"error": "<string>"}` and 403 as
  `{"code": "insufficient_balance", "error": "<string>"}` (403 also covers
  "sending is blocked for this number"). It lists no 429. Whether Meta's
  `{"error":{"code":131047,...}}` is passed through for Meta-side rejections is
  not stated; 360dialog's doc assistant confirmed the docs are silent.
  **UNVERIFIED.** The error reference lists Meta codes 130429, 131026, 131047,
  131048, 131049, 131057, 132001 and 131064 as ones you may see.
  [Messages API reference](https://docs.360dialog.com/docs/messaging-api/api-reference/messages),
  [Error code reference](https://docs.360dialog.com/docs/support/api-error-message-list)
- 429 comes back once the number's throughput is reached; 360dialog says to
  build a queue that throttles. Separately, retrying without backoff can make
  360dialog rate-limit your whole system on `waba-v2`. **`Retry-After` on a 429
  is UNVERIFIED.** 360dialog's guidance: 4xx are permanent, 5xx are retriable.
  [Sending & receiving](https://docs.360dialog.com/partner/messaging/sending-and-receiving-messages),
  [Resilient sending](https://docs.360dialog.com/partner/onboarding/integration-best-practices/design-a-resilient-message-sending-service)
- Throughput: 80 msg/s per number by default, "under ideal conditions", which
  include the webhook answering in under 200 ms. Confirmed.
  [Sending & receiving](https://docs.360dialog.com/partner/messaging/sending-and-receiving-messages)
- **Corrected: the higher-throughput upgrade is the "Scale" tier, €500 / $600
  per month per number**, up to 1,000 msg/s. Eligibility: Cloud API, quality
  Medium or better, and the *unlimited* messaging tier (50,000 unique users
  initiated in a rolling 7 days, then 24 h, then Meta approval). You ask
  support for it, and the number is "migrated to a higher-throughput network".
  [Higher throughput](https://docs.360dialog.com/partner/messaging/sending-and-receiving-messages/higher-throughput),
  [Scale](https://docs.360dialog.com/docs/get-started/pricing/scale)
- API keys are per number. Generating a new key revokes all earlier ones **and
  removes the number's webhook URL**, which must then be set again.
  [Hub API keys](https://docs.360dialog.com/docs/hub/api-key),
  [Receiving messages](https://docs.360dialog.com/partner/messaging/sending-and-receiving-messages/receiving-messages-via-webhook)
- A partner-generated key comes back as `{id, address, api_key, app_id}`, where
  `address` is "the base URL to call a messaging and others API with this API
  key". Rate limit 1 per 30 s per channel; 409 while the channel is still
  provisioning (honour `Retry-After`).
  [Channel management](https://docs.360dialog.com/partner/partner-api/api-reference/channel-management)

### Inbound webhooks

- Configured per number with the number's key: `POST /v1/configs/webhook`
  `{"url": "...", "headers": {...}}` (custom headers allowed), or in the Hub UI.
  A WABA-level webhook (`POST /waba_webhook`, `override_all`) is a fallback and
  "not recommended". Up to 3 webhooks per number (`/multi_webhook`). The URL
  must be HTTPS, with no underscores and no explicit port.
  [Webhook](https://docs.360dialog.com/docs/messaging/webhook),
  [Webhooks API](https://docs.360dialog.com/docs/messaging-api/api-reference/webhooks),
  [Webhook events & setup](https://docs.360dialog.com/partner/onboarding/webhook-events-and-setup)
- Payload: confirmed to be the raw Meta Cloud envelope. `object:
  "whatsapp_business_account"`, `entry[].changes[].value.{metadata.phone_number_id,
  contacts, messages, statuses, errors}`, `field: "messages"`. This is exactly
  what hermes' `process_whatsapp_entry` reads.
  [Receiving messages](https://docs.360dialog.com/partner/messaging/sending-and-receiving-messages/receiving-messages-via-webhook),
  [Webhook reference](https://docs.360dialog.com/docs/messaging/webhook/webhook-reference)
- CTWA `referral` passes through unchanged on the first message (`source_url,
  source_id, source_type, headline, body, media_type, image_url, video_url,
  thumbnail_url, ctwa_clid`). Confirmed. The example has no `ref`; our
  normalizer already derives `ref` when it is missing
  (`replybot/lib/event-normalizer.js`, `code-provider-seam.md` §1).
  [Webhook reference](https://docs.360dialog.com/docs/messaging/webhook/webhook-reference)
- **Corrected: webhooks are signed.** Header `x-360dialog-signature` is the
  lowercase hex HMAC-SHA256 of the raw body, keyed with the **platform
  secret**. There is one per partner account (Partner Hub → Integration), and a
  direct 360dialog client uses its client account's own secret. The signature
  has no timestamp, so dedupe on message or status id against replay.
  Verifying it is optional; custom headers on the webhook URL are the other
  documented guard. 360dialog suggests 401 for a missing header and 403 for a
  bad one.
  [Signature validation](https://docs.360dialog.com/partner/onboarding/webhook-events-and-setup/signature-validation)
- Delivery: 200 within 5 s, or it counts as failed. Retries back off for "up
  to 7 days" (messaging docs) or "typically 24 hours, though this may vary"
  (partner events page); the docs disagree. Median latency must stay under
  250 ms, and slow webhooks "may lead to your WABA number being disconnected".
  [Webhook](https://docs.360dialog.com/docs/messaging/webhook),
  [Webhook events](https://docs.360dialog.com/partner/onboarding/webhook-events-and-setup/webhook-events-partner-and-messaging-api),
  [Receiving messages](https://docs.360dialog.com/partner/messaging/sending-and-receiving-messages/receiving-messages-via-webhook)

### Media

- Upload is `POST /media` (multipart: `messaging_product=whatsapp`, `file`).
  It returns `{"id": "..."}`, keeps the file 30 days after last use, and allows
  25 uploads/s per number. `GET /{media_id}` returns a `lookaside.fbsbx.com`
  URL; to download it, swap the host for `waba-v2.360dialog.io` and send the
  key (valid 5 min). Inbound media webhooks now carry a direct download URL
  (valid 7 days).
  [Upload, retrieve or delete media](https://docs.360dialog.com/docs/messaging/media/upload-retrieve-or-delete-media)
- The ids are Meta media ids uploaded through 360dialog's Meta app. Whether an
  id our own app uploaded through Graph can be sent through 360dialog (or the
  reverse) is **UNVERIFIED**. Assume it cannot.

### Templates

- The Messaging API mirrors Graph's WABA template edge, with the key implying
  the WABA: `GET/POST/DELETE /message_templates` and `GET/POST
  /message_templates/{template_id}`. Delete takes `name`, `hsm_id` or `hsm_ids`,
  as Graph does. List documents only `fields, limit, after, before`; **a
  `?name=` filter, which our status refresh uses, is not documented**.
  [Templates API](https://docs.360dialog.com/docs/messaging-api/api-reference/templates)
- Template status changes arrive as partner webhooks
  (`waba_template_status_changed`, `..._category_changed`,
  `..._quality_score_changed`). Partner accounts only.
  [Partner webhooks](https://docs.360dialog.com/partner/partner-api/api-reference/webhooks)

### Health

- `GET /health_status?fields=...` returns `health_status` (with
  `can_send_message` per entity) and, on request, the Graph phone-number
  fields: `display_phone_number, verified_name, quality_rating,
  messaging_limit_tier, name_status, status, id, platform_type, ...`. Every
  field our `HEALTH_FIELDS` requests is there **except `throughput`**.
  [Health API](https://docs.360dialog.com/docs/messaging-api/api-reference/health),
  [Health status](https://docs.360dialog.com/docs/messaging/health-status)
- Partner webhooks, partner accounts only: `phone_number_quality_changed`,
  `waba_account_violation`, `waba_account_restriction`, `waba_disabled_update`,
  `template_messaging_disabled`, `channel_running` and others. A violation can be
  WABA-level or phone-number level.
  [Partner webhooks](https://docs.360dialog.com/partner/partner-api/api-reference/webhooks),
  [Policy enforcement](https://docs.360dialog.com/partner/partner-hub/waba-profile-and-compliance/waba-policy-enforcement)
- Enforcement is Meta's, and appeals are the business's own, in Business
  Manager, within 90 days. Confirmed on the same page. The draft's "Meta
  escalations as a paid partner-tier perk" is not in the current docs:
  **UNVERIFIED**.

### Onboarding, partners and Tech Provider

- Three Integrated Onboarding forms run 360dialog's own Embedded Signup: Direct
  Link (`https://app.360dialog.com/onboarding/{partner_id}`), the React Connect
  Button, and Custom IO. A fourth, partner-hosted Embedded Signup, needs Meta
  Tech Provider approval. In every form the client's portfolio admin runs
  Embedded Signup ("third-party providers are not allowed to navigate the
  Embedded Signup on behalf of the business"). The WABA (now the Messaging
  account) is created in the **client's own** portfolio.
  [Integrated Onboarding](https://docs.360dialog.com/partner/onboarding/integrated-onboarding),
  [Direct link](https://docs.360dialog.com/partner/onboarding/integrated-onboarding/using-direct-link),
  [Hub Embedded Signup](https://docs.360dialog.com/docs/hub/embedded-signup)
- After `channel_running` the partner generates the number's key with
  `POST https://hub.360dialog.io/api/v2/partners/{partner_id}/channels/{channel_id}/api_keys`
  (Partner API auth is the `x-api-key` header), then sets the number webhook
  with that key. A Direct-Paid partner needs the client's permission first, and
  the client can revoke it at any time in its Hub.
  [Webhook events & setup](https://docs.360dialog.com/partner/onboarding/webhook-events-and-setup),
  [Partner API overview](https://docs.360dialog.com/partner/partner-api/overview),
  [Partner API keys](https://docs.360dialog.com/partner/partner-hub/api-keys)
- **Corrected, and the key finding:** "360dialog Partners can onboard numbers
  immediately. However, onboarding more than 3 numbers requires registration as
  a Meta Tech Provider." Registration is Meta's flow:
  - a verified business (Partner-led Business Verification is not accepted);
  - a Meta app;
  - a Multi-Partner Solution with 360dialog's app `307713669880953`;
  - **App Review with two screencasts**, for `whatsapp_business_messaging` and
    `whatsapp_business_management`;
  - the app set to Live, and the Solution ID added in the Partner Hub.

  The partner getting-started page also lists Tech Provider registration as a
  prerequisite. 360dialog says it has "a dedicated process to fast-track Tech
  Provider registrations".
  [Tech Provider program](https://docs.360dialog.com/partner/get-started/tech-provider-program),
  [Become a Meta Tech Provider](https://docs.360dialog.com/partner/get-started/tech-provider-program/become-a-meta-tech-provider),
  [Register as Tech Provider](https://docs.360dialog.com/partner/get-started/quickstarts/register-as-a-meta-tech-provider),
  [Get started as a partner](https://docs.360dialog.com/partner/get-started/quickstarts/get-started-as-a-partner)
- Direct clients (a business with its own 360dialog account and no partner)
  run Embedded Signup from the 360dialog Hub. They generate their own key, set
  their own webhook URL and have their own platform secret. Nothing in the docs
  covers a direct client giving its key to a third-party platform, either way
  (360dialog's doc assistant, 2026-11-30). **Closed 2026-12-03:** making API
  calls is what the key is for, so a client handing it to us needs no
  permission from 360dialog.
  [Hub API keys](https://docs.360dialog.com/docs/hub/api-key),
  [Hub webhook URL](https://docs.360dialog.com/docs/hub/webhook-url)

### Number migration (new Meta account model)

- **Corrected: the old migration flow no longer exists.** Under Meta's new
  account model (all businesses moved by mid-October 2026) a number lives in
  one *WhatsApp account* (WAAC), and each provider has its own *Messaging
  account* (the old WABA). To move a number from Turn, direct Cloud API or
  another BSP, the business runs Embedded Signup and selects the existing
  number. The old provider is not removed. None of these is needed any more:
  turning off 2FA, deleting the number, `name_status` APPROVED, or a verified
  portfolio first.
  [New WhatsApp account model](https://docs.360dialog.com/partner/onboarding/new-whatsapp-account-model),
  [Move a number to 360dialog](https://docs.360dialog.com/docs/hub/migrations/move-a-number-to-360dialog-from-another-provider)
- After signup Meta keeps routing conversations to the previous provider
  **until a portfolio admin changes "Conversation routing"** in Business Suite.
  Until then no webhooks reach 360dialog, and free-form sends fail with
  **131070** ("another app is controlling this thread"). Templates still send.
  Same pages.
- Templates are **not** carried over to 360dialog's new Messaging account;
  360dialog support can duplicate them on request. The new Messaging account
  has a **new id** (what we store as `details.waba_id`). Throughput and
  messaging limits are per phone number, shared by every provider on it. Same
  pages.
- `phone_number_id`: Meta says "Phone number IDs — your existing IDs continue
  to work", and the number does not move, so the id should not change. No page
  says so outright. **UNVERIFIED until checked on a live number**, though
  strongly implied. If it holds, conversation state (keyed on `(userid,
  pageid)`) carries across the move.
  [Meta: account model evolution](https://developers.facebook.com/documentation/business-messaging/whatsapp/account-model-evolution)
- From Meta's "Phase 2", a send whose token reaches several Messaging accounts
  on one number needs `messaging_account_id`. A 360dialog key is scoped to one
  channel, so this should not affect us. **UNVERIFIED.** Same Meta page.

### Pricing (as of 2026-11-30)

- Partner plans (Partner-Paid billing):

  | plan | per month | regular channels included | extra regular channel |
  |---|---|---|---|
  | Starter | €250 / $300 | 5 | €49 / $59 |
  | Growth | €500 / $600 | 10 | €25 / $30 |
  | Premium | €1,000 / $1,200 | 20 | €15 / $18 |

  A premium channel costs €50 more. Scale is €500 per number.
  [Partner pricing](https://docs.360dialog.com/partner/get-started/pricing)
- **New: Direct-Paid billing charges the partner no plan fee.** The client pays
  360dialog directly for channels and messages, from a prepaid balance per
  channel.
  [Billing models](https://docs.360dialog.com/partner/get-started/billing-models)
- A direct client pays per number per month: Regular €49 / $59, Premium €99 /
  $119, Scale €500 / $600.
  [Pricing](https://docs.360dialog.com/docs/get-started/pricing)
- Messages are charged at Meta's rate card with no markup, confirmed. Also
  confirmed:
  - a 7% surcharge on marketing sent through `/messages` rather than the
    Marketing Messages API;
  - a 4% fee on card payments;
  - service messages billed at the utility/authentication rate;
  - Free Entry Point (CTWA) windows free.

  Same pages. Our surveys send utility and service messages, not marketing, so
  the 7% should not apply.
- The draft's "roughly $300 on top of Meta fees for a study" holds only on
  Partner-Paid Starter. A direct client, or a Direct-Paid partner's client,
  pays €49 / $59 per number per month.

## Design

Same shape as Turn: a 360dialog number is an ordinary `whatsapp` account, with
conversation identity `(whatsapp, account_id, user_id)`. Only hermes,
message-worker and, later, dashboard-server know the provider. Functional core,
imperative shell: every new mapping is a pure function with unit tests, and the
HTTP call is a thin wrapper around it.

### Account (contract)

```
entity  = 'whatsapp_business'
key     = <phone_number_id>          -- Meta's real id, read via GET /health_status?fields=id (UNVERIFIED that id is it)
details = {
  "provider": "360dialog",
  "access_token": "<D360-API-KEY>",  -- read by the existing COALESCE(access_token, token)
  "id": "<phone_number_id>",
  "waba_id": "<360dialog Messaging account id>",   -- informational; templates do not need it
  "display_phone_number": "+..."
}
```

- `key` must be the real `phone_number_id`. Turn allowed an opaque id, but
  hermes takes the account from `metadata.phone_number_id` in the body. Using
  the real id is also what keeps state continuous for a number moved from Turn
  (whose `account_id` is its `phone_number_id`) or from direct Cloud.
- `unique_messaging_account` (migration 20) is a unique index on `key` alone
  for messaging entities, so a number cannot have two rows. Moving a number to
  another provider is therefore an `UPDATE` of `details` on the existing row,
  done by a reviewed script.

### Outbound (message-worker)

Files: `tokenstore.go`, new `d360.go` and `d360_test.go`, `whatsapp_client.go`,
`config.go`, `cmd/message-worker/main.go`, `worker.go` (`resolveMedia`).

- `tokenstore.go`: add `ProviderD360 Provider = "360dialog"` and its case in
  `ParseProvider`. The query does not change.
- `d360.go` (pure):
  - `d360MessagesURL(base)`.
  - `buildD360SendBody`: the existing `WhatsAppSendRequest`, which keeps
    `messaging_product` and `recipient_type`.
  - `classifyD360Error(status, retryAfter, body, retriable)`. It reuses the
    Turn decoders, so a Graph `{"error":{code,message}}` body maps to its Meta
    code and 131047/131026/131048 behave exactly as on Cloud.
    `{"error":"<string>"}` and `{"code":"insufficient_balance",...}` carry no
    Meta code, so they fall back to the HTTP status.
    `turnResponse.Error` is a `*FacebookError`, so today a string `error` makes
    the whole unmarshal fail and the fallback happens by accident. Decode
    `error` leniently (object or string) instead of relying on that.
  - 429: always retriable; wait `max(backoff, Retry-After)`; report 130429 when
    the body has no code, by the same rule and for the same reason as
    `turnRateLimitCode`. Extract that rule into one function both providers use.
  - 5xx are retriable and other 4xx are not, which matches 360dialog's guidance
    and our `isRetriableHTTPStatus`.
  - 403 `insufficient_balance` means the client's prepaid balance has run out.
    It must not look like a participant block: map it to a plain (non-platform)
    error so the conversation goes to ERROR, which dean retries, and log it at
    error level (decisions log).
- `WhatsAppClient`:
  - Add `WithD360(baseURL)`.
  - `SendMessage` dispatches on `account.Provider`.
  - `sendD360` sets `D360-API-KEY` and no `Authorization` header. Missing
    configuration fails loudly, as `sendTurn` does.
- Pacing: none in the first pass. The Meta path has none at the same 80 msg/s
  limit, and the Turn pacer holds a pool worker while it sleeps. 429 handling
  covers bursts. Revisit if 429s show up in logs.
- Media: **designed in `planning/provider-media.md`**, which replaces this
  bullet. There, 360dialog's `modes` are `handle` and `link`, and the worker
  looks up only handles issued by the number's current provider, so until
  360dialog handles exist every 360dialog media send is a miss and goes by
  link. If this phase lands before that design's worker change
  (`provider-media.md` §9 phase 4), the interim rule is: skip the handle lookup
  for a `360dialog` account and send by link, never the Turn-style refusal
  (production has `MEDIA_HANDLE_USE=true`, so refusing would send every image
  conversation to ERROR).
- Config: `D360_BASE_URL`, default `https://waba-v2.360dialog.io`. The echo
  (`emitWhatsAppEcho`) is unchanged.

### Inbound (hermes)

Files: `config.rs`, `handlers.rs`, `signature.rs`, and tests. No new
translation module.

- Route `POST /360dialog/{account_id}`. No GET handshake; 360dialog does not do
  one.
- Authentication, in order:
  1. A per-account header token that we set when configuring the webhook:
     `X-Vlab-Webhook-Token: hex(HMAC-SHA256(D360_WEBHOOK_TOKEN_KEY, account_id))`.
     hermes recomputes it from one env secret, so no per-number secret is
     provisioned and hermes still needs no database. A missing token is 401, a
     wrong one 403.
  2. When `D360_PLATFORM_SECRETS` (an optional `{account_id: platform_secret}`
     map) has the account, also verify `x-360dialog-signature` (lowercase hex,
     constant-time). That adds body integrity wherever we know the secret: one
     shared value for a partner account, or the customer's own for a direct
     client.

  An unknown account cannot be told apart from a forged call (both fail the
  token), so there is no 404 case as on Turn.
- Body: run the existing `process_whatsapp_entry` on it unchanged, so 360dialog
  produces Kafka records byte-identical to `/whatsapp`. Then require
  `metadata.phone_number_id == account_id` for each change. A mismatch means a
  webhook pointed at the wrong URL: drop that change with an error log and
  still answer 200, because 360dialog's retries cannot fix configuration and a
  growing retry queue slows the number (decisions log).
- Respond 200 fast, as `/whatsapp` does. Non-`messages` fields and `errors[]`
  are dropped with a warning, as today.
- Fix while here: `verify_sha256` compares hex strings with `==` although its
  comment says constant-time. Use `Mac::verify_slice` for both Meta and
  360dialog.

### Media pre-upload (later)

**Designed in `planning/provider-media.md`** (upload spec keyed by
`(platform, provider)`, `media_handle.provider`, per-provider `handle_ttl`,
reconcile on connect or provider move). Facts this plan adds to it:

- 360dialog upload: the same multipart form as Graph, posted to `{D360}/media`
  with the `D360-API-KEY` header instead of `?access_token=`; the response
  field is `id`; 30-day expiry; 25 uploads/s per number.
- Until that is built, fan-out and the reconciler try Graph with a 360dialog
  key and log a failure for every asset (as they do for Turn accounts today;
  `documentation/media.md`). Phase 5 may skip non-Meta accounts in
  `fanOutHandles` to stop that noise.

### Templates (later)

- `dashboard-server/api/message-templates/`: add a 360dialog set of operations
  in `resolveAccountOps`, next to the Meta WhatsApp one. Put the key in the
  header, not the query string; no `waba_id` is needed.

  | operation | 360dialog call |
  |---|---|
  | create | `POST {D360}/message_templates`, same payload as `buildWhatsAppCreatePayload` (UNVERIFIED field for field) |
  | status | `GET {D360}/message_templates/{hsm_id}` (no `name` filter is documented) |
  | delete | `DELETE {D360}/message_templates?hsm_id=&name=` |
- Sending a template needs nothing new: the worker builds it from survey
  metadata and posts it to `/messages`. For a first survey the customer can
  create templates in the 360dialog Hub.
- A number moved to 360dialog starts with **no** templates. Our
  `message_templates` rows for that `account_id` still say APPROVED, so sends
  fail with 132001 until 360dialog support duplicates the templates. This goes
  in the provider-move runbook.

### Health (later, small)

- `get_whatsapp_health` / `numberHealth`: for `360dialog` call
  `GET {D360}/health_status?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier,name_status,status`
  with the key and reuse `shapeNumberHealth`. `throughput` is absent; report it
  as unknown rather than silently dropping the field.
- `register_whatsapp_number` must refuse non-Meta accounts with a clear
  message: 360dialog registers the number itself during onboarding.
- Partner webhooks (quality, violation, restriction) exist only with a partner
  account. They would be the first push health signal we have on any provider;
  see phase 9.

### Onboarding other businesses

**Route A chosen (2026-12-03).** Each research group has its own Fly user and
owns its `credentials` row; the 360dialog key it gives us is stored there
(`planning/provider-scaling.md`, "Provider credentials and webhook
authentication"). We have no partner account and no platform-wide 360dialog
connection. Route B is kept below only as the alternative that was rejected.

- **A. Direct client, key handed to us (chosen).** The customer:
  - opens its own 360dialog account;
  - runs Embedded Signup into its own portfolio, or adds 360dialog to a number
    it already has;
  - pays 360dialog €49 / $59 per number per month plus Meta fees;
  - generates a key and gives it to us.

  We then, by script or a dashboard form:
  1. call `GET {D360}/health_status?fields=id,platform_type,display_phone_number,verified_name`
     to learn and check the `phone_number_id`, failing if `platform_type` is
     not `CLOUD_API`;
  2. write the `credentials` row;
  3. call `POST {D360}/v1/configs/webhook` with our URL and the derived
     `X-Vlab-Webhook-Token` header.

  No partner account and no Tech Provider. The customer does the Meta-side
  steps (display name, payment, conversation routing).
- **B. 360dialog partner, Direct-Paid (not chosen).** No plan fee for us; customers pay
  360dialog. Customers onboard through our Direct Link or Connect Button. We
  receive `channel_running` on a partner webhook, generate the key through the
  Partner API, and run steps 1 to 3 automatically. We also get the quality,
  violation and template webhooks and `routing_status`. **It is capped at 3
  numbers** until we are a Meta Tech Provider, which is the stalled App Review
  again, this time with 360dialog's fast-track. Partner-Paid instead costs €250
  or more per month and puts billing on us.

## Phases

Sizes are build effort including tests, assuming the Turn seam as it stands.

| # | phase | size | needed for first live survey |
|---|---|---|---|
| 0 | Human decisions (route A decided; contracts), a 360dialog test number, and a probe that settles the UNVERIFIED send items: error body for 131047 and an invalid recipient, 429 headers, `health_status` `id`, media by link | 1–2 days elapsed, little code | yes |
| 1 | **built** (signature not built, see decisions log 2026-12-03) — hermes `POST /360dialog/{account_id}`: header token, optional signature, `phone_number_id` check, constant-time fix; Rust unit and router tests | S (1–2 days) | yes |
| 2 | worker: `ProviderD360`, `d360.go`, shared 429 rule, lenient error decoding, `insufficient_balance`, media by link for 360dialog accounts; Go tests with `-race` | S (1–2 days) | yes |
| 3 | facebot mock and e2e suite (below) | S–M (2 days) | yes |
| 4 | **built** — IaC and docs: helm values, secrets template, `documentation/360dialog-whatsapp.md` with the provider-move runbook, onboarding script (route A steps 1 to 3) | S (1 day) | yes |
| 5 | dashboard: `fanOutHandles` skips non-Meta accounts; health via `/health_status`; register guard | S (1 day) | no, but before a second customer. **Built 2026-12-03 except `fanOutHandles`** (media files belong to the provider-media work) |
| 6 | dashboard template CRUD for 360dialog | M (2–3 days) | no; the Hub works meanwhile. **Built 2026-12-03** |
| 7 | media pre-upload through 360dialog `/media`: built as part of `planning/provider-media.md` §9, not separately | — | no |
| 8 | self-serve connect: the route A "paste your key" form | M | no. **Built 2026-12-03** |
| 9 | partner webhooks into alerts (quality, violation, restriction) | — | not planned: route B only |

### Build notes (2026-12-03, phases 2 and 3 outbound)

Built as designed, with these differences:

- `buildD360SendBody` is `buildCloudSendBody`, shared with the Meta path: the
  bodies are the same bytes.
- The Turn decoders are not reused. 360dialog never sends Turn's on-premise
  `errors[]`, so `d360Response` decodes only `error` (leniently, via
  `providerError`) and `code`. The shared rule is the 429 one,
  `rateLimitError` in `message-worker/provider_errors.go`; `turnRateLimitCode`
  became `throughputLimitCode`.
- Pacing: `D360_RATE_PER_MINUTE` exists, defaulting to `0` (unpaced). The
  2026-11-30 decision (no pacer in the first pass) holds by default; the value
  is there so pacing can be turned on from the values file if 429s show up.
- Media: the interim link rule is `message-worker/media_link_only.go`
  (`Worker.WithAccounts`, one guard line in `resolveMedia`). Delete it with
  `provider-media.md` §9 phase 4.
- `insufficient_balance` is `ErrD360InsufficientBalance`; `main.go` logs it at
  error level.
- e2e tests 5 to 10 drive inbound through hermes `/whatsapp` with
  `phone_number_id = WA_D360`, so they do not depend on the `/360dialog` route.
  Tests 1 to 4 belong to the hermes work.
- facebot `/d360/v1/configs/webhook` and `/d360/health_status` (phases 4 and 5)
  are not built.

A first live survey needs phases 0 to 4, about a week of build. It covers text,
buttons, lists, media by link, and templates created in the 360dialog Hub.

## e2e tests (facebot, mirroring Turn)

facebot (`facebot/receiver/index.js`):

- `POST /d360/messages`:
  - identifies the account by the `D360-API-KEY` header through
    `tokenRegistry`;
  - queues the send on the shared per-user FIFO tagged `provider: '360dialog'`;
  - answers `{"messaging_product":"whatsapp","messages":[{"id":...}]}`.

  Register it before `/:phoneNumberId/messages`, which would otherwise match
  `/d360/messages` with `phoneNumberId = "d360"`. The stack sets
  `D360_BASE_URL=http://facebot:3000/d360`.
- `POST /d360/faults` and `/d360/faults/reset`, like `/turn/faults`, with four
  kinds:
  - `rate_limit`: 429 with an optional `Retry-After`;
  - `graph_error`: a Graph body with a Meta code;
  - `string_error`: `{"error":"..."}` with a status;
  - `insufficient_balance`: 403.
- `POST /d360/v1/configs/webhook`: records the call, for the onboarding script
  test.
- `GET /d360/health_status`: canned fields, for phase 5.

testrunner (`seed-db.ts`, `stack.ts`, `sender.ts`, `test.tc.ts`):

- Seed `WA_D360` under researcher A with `details.provider='360dialog'` and
  `details.token='tok-wa-d360'`. hermes gets `D360_WEBHOOK_TOKEN_KEY` and
  `D360_PLATFORM_SECRETS={WA_D360: <secret>}`; the worker gets `D360_BASE_URL`.
- A sender helper wraps a Cloud-shaped body in the `entry/changes` envelope with
  `metadata.phone_number_id = WA_D360`, signs it (`x-360dialog-signature`,
  lowercase hex) and adds the header token. It has a variant that breaks each
  one.
- Tests, in `describe('360dialog WhatsApp provider')`:
  1. A CTWA referral (360dialog field set, no `ref`) starts the survey, and the
     first question goes to `/d360/messages` with the key and
     `messaging_product`.
  2. A full short survey with text, button and list answers reaches END, with
     responses stored.
  3. A missing token is 401, a wrong token 403 and a bad signature 403; none of
     them creates state.
  4. A body `phone_number_id` that differs from the path gets 200 and creates no
     state.
  5. A `statuses` `failed` with `errors[]` blocks the participant, as on Meta.
  6. A 429 is retried and the message is delivered.
  7. A Graph error 131047 on send blocks without a retry, as on Meta.
  8. `insufficient_balance` sends the conversation to ERROR, not BLOCKED.
  9. Isolation: the same participant on `WA_D360`, `WA_TURN` and `WA_A` keeps
     three conversations, and each send goes to its own API.
  10. A media question on `WA_D360`, with a cached handle for that account,
      goes out by `link`, not `id`.

## IaC and secrets (nothing applied by this plan)

**As built (phase 4, 2026-12-03).** The design below was superseded by the
derived-token decision: there is no `hermes-360dialog` secret,
`D360_WEBHOOK_TOKEN_KEY` or `D360_PLATFORM_SECRETS`. What exists:

- One optional secret, `provider-webhook` (`PROVIDER_WEBHOOK_TOKEN_KEY`),
  template `dashboard-server/.env-provider-webhook-example`, read by hermes and
  dashboard-server; rows in `documentation/secrets.md`.
- Values in both `staging.yaml` and `production.yaml`: message-worker
  `TURN_BASE_URL`, `TURN_RATE_PER_MINUTE`, `D360_BASE_URL`,
  `D360_RATE_PER_MINUTE` (`"0"`, unpaced); dashboard `D360_BASE_URL`,
  `PROVIDER_WEBHOOK_BASE_URL`, `PROVIDER_WEBHOOK_TOKEN_KEY` (secretKeyRef,
  optional); hermes `PROVIDER_WEBHOOK_TOKEN_KEY` (same). All inert until a
  `credentials` row carries a provider; with the key unset hermes answers 503
  on `/turn` and `/360dialog` and the dashboard's connect form 503.
  `helm template` renders for both.
- Partner webhooks on their own host (decision 1): hermes' ingress has a second
  rule, `fly-providers.vlab.digital` / `staging.fly-providers.vlab.digital`,
  routing only `/turn` and `/360dialog`, TLS from cert-manager
  (`fly-providers-cert`, `staging-fly-providers-cert`).
  `PROVIDER_WEBHOOK_BASE_URL` names it. The DNS CNAMEs (to
  `vlab-cluster.vlab.digital`, Netlify zone, `documentation/staging.md`) are
  not code and must exist before this deploys, or 360dialog webhooks set by the
  form point at a name that does not resolve.
- `devops/associate-whatsapp-number.sh` is committed and takes
  `--provider meta|turn|360dialog`, `--update` (provider moves, rotations) and
  `--dry-run`. It only writes the row: for 360dialog the dashboard form stays
  the one implementation of route A steps 1 to 3 (after a move the owner
  submits the key there, which then updates their 360dialog row and sets the
  webhook); for Turn it prints the webhook URL. The runbook below now lives in
  `documentation/360dialog-whatsapp.md`, "Moving a live number to another
  provider".

The original design, kept for the record:

- `devops/values/{staging,production}.yaml`:
  - message-worker: `D360_BASE_URL: "https://waba-v2.360dialog.io"`.
  - hermes: `D360_WEBHOOK_TOKEN_KEY` and `D360_PLATFORM_SECRETS` from a new
    `hermes-360dialog` secret. Both are `optional: true`, so hermes starts
    before any 360dialog number exists. Without the key every `/360dialog/...`
    request is 401, and hermes says so in a log line at startup.
  - dashboard-server (phase 5 on): `D360_BASE_URL`, plus `D360_WEBHOOK_TOKEN_KEY`
    if the dashboard sets webhooks (the route A form or route B automation).
- `hermes/.env-360dialog-example` is committed; `.env-360dialog-staging` and
  `-production` are gitignored copies. Apply with
  `bash devops/secrets.sh <ns> hermes-360dialog hermes/.env-360dialog-<env>`,
  then `kubectl rollout restart deployment/gbv-hermes -n <ns>`. Add both rows
  to `documentation/secrets.md`.
- `D360_PLATFORM_SECRETS` is a JSON map, and malformed JSON stops hermes, as
  with `TURN_WEBHOOK_SECRETS`. Reuse `parse_turn_webhook_secrets` under a more
  general name.
- Keys live in `credentials.details.access_token`, like Turn and Meta tokens.
  Writing them is a DB write through a reviewed script, not a migration; the
  script is phase 4. The onboarding doc refers to
  `devops/associate-whatsapp-number.sh`, but that script is not on this branch
  (it is untracked in the main worktree). Commit it first, then extend it with
  `--provider` and an update mode for provider moves.

## Provider-move runbook (a live number moves provider)

Now maintained in `documentation/360dialog-whatsapp.md`, "Moving a live number
to another provider"; this is the design it came from.

One runbook for every move: Turn or direct Cloud → 360dialog, and any later
move between providers. It collects the steps from "Number migration",
"Templates", "Account" above and `planning/provider-media.md` §6. Write it as
a section of `documentation/360dialog-whatsapp.md` in phase 4. Rare, and
acceptable to run by hand. The order matters, because Meta switches routing in
one step:

1. **New provider on the number.** The customer adds the new provider to the
   number (Embedded Signup, existing number). The old provider is not removed.
2. **Check the `phone_number_id` is unchanged.** It must equal our
   `credentials.key` (for 360dialog, read it from `/health_status`). If it does
   not, stop: the move would start new conversations for every participant.
3. **Templates.** They do not carry over to the new Messaging account; until
   they are duplicated (360dialog support does this on request) and APPROVED
   there, template sends fail with **132001**, while our `message_templates`
   rows still say APPROVED.
4. **Webhook.** Set the new provider's webhook to our URL with the derived
   token (route A step 3).
5. **Credentials row.** `UPDATE` the existing row's `details` (provider and
   key) through the reviewed script; `unique_messaging_account` forbids a
   second row. Wait `TOKEN_CACHE_TTL` (300 s by default) so every worker sends
   through the new provider.
6. **Media.** Run the media reconcile for the account and wait for it to
   finish (`planning/provider-media.md` §6). The old provider's handles need
   no deleting: lookups are by provider, and the new uploads overwrite them.
   Until that design is built, media for the moved number goes by link.
7. **Conversation routing.** Only now does the customer switch Conversation
   routing to the new provider in Business Suite.

   Between steps 5 and 7, free-form sends fail with **131070** ("another app
   is controlling this thread"), which is not in `DEAN_FB_CODES`, so those
   participants stay BLOCKED. Either do 5 to 7 within minutes of each other at
   a quiet hour and re-drive the BLOCKED ones by hand, or add 131070 to
   `DEAN_FB_CODES` for the move.
8. **Old provider.** Keep its flows off (Turn). Remove it only after a day of
   clean traffic.

## Risks

- **Tech Provider status would be needed at scale on route B** (more than 3
  numbers). Route A avoids it.
- Route A depends on each customer running its own 360dialog account and
  keeping a prepaid balance. A balance that hits zero mid-study stops sends
  (403 `insufficient_balance`). The customer can revoke or regenerate the key
  at any time, and regenerating also deletes our webhook.
- The send error body for Meta-side rejections is undocumented. If 360dialog
  flattens Graph errors to `{"error":"string"}`, 131047 and similar codes
  arrive as a bare 400, and our BLOCKED and retry classification diverges from
  Cloud. Phase 0 must settle this before phase 2 merges.
- A provider move has a gap between our credential switch and Meta's routing
  switch (131070), and leaves stale templates behind (132001). See the
  provider-move runbook.
- That `phone_number_id` survives a provider move is implied, not stated.
- Webhook latency: 360dialog asks for a median under 250 ms and can disconnect a
  slow number. hermes only produces to Kafka, as for `/whatsapp`, so this
  should hold, but nothing measures it.
- The retry window is either 7 days or about 24 hours (the docs disagree). The
  shorter one bounds how long hermes can be down without losing participant
  messages.
- Throughput and messaging limits are per number and shared across providers,
  so a number on both Turn and 360dialog does not get double the capacity.
- BSUIDs (Meta usernames): a user with a username may arrive without `from` or
  `wa_id`. This is Meta-wide rather than specific to 360dialog, and it affects
  every provider path including `/whatsapp`; track it separately
  ([Usernames & BSUID](https://docs.360dialog.com/docs/resources/phone-numbers/usernames-and-bsuid)).
- The Scale tier "migrates the number to a higher-throughput network". If that
  changes the key's `address`, a fixed `D360_BASE_URL` would break.
  UNVERIFIED.

## Open questions for a human

1. ~~Route A or B?~~ **Closed 2026-12-03: route A.** A direct client's key is
   for making API calls, so handing it to us needs no permission.
2. ~~If B: the 3-number limit and the Tech Provider fast-track.~~ Moot: route B
   not chosen.
3. Who pays in each customer's case, and does each customer have a card for
   360dialog's prepaid balance? World Bank procurement made this hard before.
4. Move the World Bank's Turn number to 360dialog, or keep Turn for it and use
   360dialog only for new customers? A move is now possible without
   re-registration, but carries the provider-move risks above.
5. ~~Is a derived header token plus an optional signature acceptable?~~
   **Closed 2026-12-03: yes**, for every provider (`planning/provider-scaling.md`).
6. ~~Partner webhooks enough to choose route B?~~ Moot: route A chosen.

## Decisions log

- 2026-11-30: 360dialog numbers stay platform `whatsapp`, with provider
  `"360dialog"` on the account, as with Turn.
- 2026-11-30: `credentials.key` must be the real `phone_number_id` (Turn
  allowed an opaque id). hermes reads the account from the body, and keeping the
  id is what preserves state across a provider move.
- 2026-11-30: Inbound reuses `process_whatsapp_entry` unchanged, with no
  360dialog translation layer. Records must be byte-identical to `/whatsapp`.
- 2026-11-30: Webhook authentication is a header token derived from one hermes
  secret, plus `x-360dialog-signature` wherever the platform secret is
  configured. Chosen over a per-number secret map so that onboarding a number
  needs no secret apply and hermes restart. The trade-off: the token alone gives
  no body integrity and can be replayed; HTTPS covers transport. Open question
  5 may reverse this.
- 2026-11-30: A path/body `phone_number_id` mismatch drops that change, logs an
  error and answers 200. Retrying cannot fix a misconfigured URL.
- 2026-11-30: Keep `messaging_product` in the body; 360dialog's schema
  requires it (Turn's body drops it).
- 2026-11-30: No per-number pacer in the first pass; 429 handling only.
- 2026-11-30: 403 `insufficient_balance` goes to ERROR (dean retries), not
  BLOCKED.
- 2026-11-30: Media for 360dialog accounts goes by `link` until phase 7; cached
  Meta handles are never sent through 360dialog.
- 2026-11-30: Moving a number between providers is an `UPDATE` of its
  `credentials` row, because `unique_messaging_account` forbids a second row
  with the same `key`.
- 2026-12-03: **Route A (direct client).** The group opens its own 360dialog
  account, generates a key and gives it to us. No partner account. Whether a
  direct client may hand us its key is closed: the key exists to make API calls.
- 2026-12-03: **Keys are per account in `credentials`,** brought by each survey
  user; each research group has its own Fly user and owns its row. No
  platform-wide 360dialog connection.
- 2026-12-03: **The webhook token key is one Virtual Lab key for every
  provider** (`HMAC(our_key, account_id)`, `planning/provider-scaling.md`), not
  a 360dialog-only secret. `D360_WEBHOOK_TOKEN_KEY` in this plan stands for
  that key; give it a provider-neutral name when building.
- 2026-12-03: A malformed `D360_PLATFORM_SECRETS` (or any provider secret)
  stopping hermes at startup is acceptable: a rolling update keeps the old pods
  serving. No guard is built.
- 2026-12-03: **Media follows `planning/provider-media.md`.** It replaces the
  media bullets in "Outbound" and "Media pre-upload", and phase 7. The
  2026-11-30 entry above (link until phase 7) holds as the interim rule.
- 2026-12-03: **Branches.** 360dialog is built on its own short-lived feature
  branch and worktree, merged quickly and often; the builder decides when the
  Turn branch merges.
- 2026-12-03: The cutover runbook is now the provider-move runbook, which adds
  the media reconcile before the routing switch.
- 2026-12-03 (build, phases 5/6/8): what is built is in
  `documentation/360dialog-dashboard.md`. Choices made while building:
  - The webhook token key is `PROVIDER_WEBHOOK_TOKEN_KEY` (provider-neutral,
    per the entry above) in an optional `provider-webhook` secret, and
    hermes' public origin is `PROVIDER_WEBHOOK_BASE_URL`. hermes must read the
    same key value; its env name is hermes' to choose.
  - The connect form refuses (409) a number already on Meta or Turn: a
    provider move stays the runbook. Re-submitting on an existing 360dialog
    row rotates the key and re-sets the webhook.
  - Template status refresh for 360dialog reads `GET /message_templates/{id}`
    per PENDING row; delete treats code 100 or HTTP 404 as already gone.
  - Turn numbers fail clearly on health (error in the record), registration
    (409) and templates (400); none reaches Graph with a Turn token.
  - No MCP tool connects a number: nothing in MCP writes a credential.
- 2026-12-03: **Phase 1 built** (`feature/provider-hermes`), with these
  differences from "Inbound (hermes)" above: the key is
  `PROVIDER_WEBHOOK_TOKEN_KEY` from the same `provider-webhook` secret
  dashboard-server reads, and serves Turn too;
  the token is also accepted as a last path segment; an unset key answers 503,
  not 401, so 360dialog keeps retrying while we fix our config;
  `D360_PLATFORM_SECRETS` and `x-360dialog-signature` verification are **not
  built**, because they reintroduce a per-customer secret map in hermes, which
  the derived token exists to avoid; add them only if body integrity is wanted.
  hermes stays stateless: no database or lookup, only the key and Kafka. e2e
  tests 1 to 4 are built (3 without the signature case) in one
  `360dialog WhatsApp provider` block with the outbound tests 5 to 10, whose
  inbound now also goes through `/360dialog`.

## Doc gaps found (for the documentation pass)

Items 1 and 2 were fixed in the documentation pass of 2026-12-03
(`planning/provider-docs-pass.md`); the rest remain.

1. `planning/turn-integration.md` §5a says it is unverified that `media_handle`
   is keyed per sending account. It is: `(asset_id, account_id)`
   (`message-worker/mediastore.go`; `fanOutHandles` in
   `dashboard-server/api/media/media.service.js`).
2. The "Not covered" section of `documentation/turn-whatsapp.md` leaves out
   that media fan-out and the reconciler try Graph `/{account_id}/media` with
   the Turn token for Turn accounts, and log a failure for every asset.
3. `hermes/src/signature.rs`: `verify_sha256` says constant-time but compares
   with `==`.
4. `documentation/whatsapp-onboarding.md` points at
   `devops/associate-whatsapp-number.sh`, which is not committed on this branch
   (it is untracked in the main worktree). **Resolved in phase 4:** committed and extended.
5. `documentation/whatsapp-onboarding.md` and `whatsapp-templates.md` predate
   Meta's account model change. "WABA" now means the per-provider Messaging
   account, and a number can have several, each with its own templates and
   `waba_id`.
6. Doc gap 8 in `planning/whatsapp-resilience/code-provider-seam.md` (no
   `register_whatsapp_number` implementation) is stale. The implementation is
   `postRegisterNumber` in `dashboard-server/api/whatsapp/whatsapp.controller.js`.
7. `research-bsp.md` §2 and §5 describe the old number migration (2FA off,
   `name_status` APPROVED, same Business Manager). That flow no longer exists.

## UNVERIFIED

1. The send error body for Meta-side rejections: Graph object, or flattened to
   a string.
2. `Retry-After`, or any rate-limit header, on a 429.
3. That `GET /health_status?fields=id` returns the Meta `phone_number_id`.
4. That `phone_number_id` is unchanged when 360dialog is added to a number on
   Turn or direct Cloud.
5. Whether media ids uploaded by our Meta app can be sent through 360dialog, and
   the reverse.
6. Whether `GET /message_templates?name=` is accepted, and whether the create
   payload matches Graph's.
7. ~~Whether a direct client may give its key to a third-party platform.~~
   Closed 2026-12-03 (route A).
8. ~~Whether the 3-number limit is per partner account.~~ Moot (route B not
   chosen).
9. Meta escalations as a paid partner-tier perk (not in the current docs).
10. The webhook retry window: 7 days, or about 24 hours.
11. Whether a Scale-tier number's key `address` changes.
12. That `messaging_account_id` is never required with a channel-scoped
    360dialog key.
