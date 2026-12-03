# Turn.io as our WhatsApp provider? (research, 2026-11-19)

Question: could Virtual Lab drive WhatsApp through Turn.io instead of Meta's
Cloud API directly, and would that help with the ban problem?

Labels: [TURN-DOC] Turn's own learn.turn.io / whatsapp.turn.io docs;
[TURN-MKT] Turn marketing/pricing pages; [META] Meta docs; [OTHER] third
party; [INFERENCE] my reasoning, not stated anywhere; [UNVERIFIED] plausible
but not confirmed by any source I could read.

## Verdict

- **Could we connect?** Yes. Turn exposes a REST messages API and outbound
  webhooks that any external bot can use. RapidPro already connects this way.
  Effort is **M (about 2–3 weeks)**. That is more than 360dialog because
  Turn's webhook is not Meta Cloud-shaped, and less than Twilio because
  message bodies are still WhatsApp JSON.
- **Would it help against bans? No.** The WABA lives in *our* Meta Business
  Manager, and Turn only gets BSP access. Business verification is ours to do.
  Turn says it cannot change quality ratings or tiers. Its docs describe no
  number pools, Turn-owned WABAs, ban escalation, or appeal service. This is
  the same ownership model as every other BSP (see `research-bsp.md`).
- **Should we?** Not as a migration. Three blockers apply to our traffic
  shape:
  1. The default API limit is 60 calls/min per number (about 1 msg/s).
  2. Webhook events are dropped after ~6 minutes of endpoint downtime.
  3. Pricing is per *inbound user per month*, which is the worst fit for
     studies with 10k short-lived participants.

  Turn's real value to us is the **relationship**: it came out of Praekelt,
  was an early WhatsApp API pilot partner, files Meta fee-waiver appeals for
  customers, and is organising a coalition on service-message fees. Talk to
  them as advisors, not as a pipe.

## 1. Integration model

### Outbound: Messages API
- `POST https://whatsapp.turn.io/v1/messages` with `Authorization: Bearer <token>`.
  There is no `phone_number_id` in the path. [TURN-DOC] https://whatsapp.turn.io/docs/api/messages.md
- The token is created in Settings > API & Webhooks with an expiry date, and
  Turn reminds you before it expires. [TURN-DOC] https://learn.turn.io/l/en/article/3bjwyqnoll-how-to-create-api-tokens
- The sending number is not stated anywhere. It is presumably implied by the
  token, since a Turn organisation maps to a WABA and the "Graph token" is
  "for this number". [TURN-DOC] https://whatsapp.turn.io/docs/api/authentication.md
  [INFERENCE]: one token per number, which slots into our `credentials.details.access_token`.
- Supported message types:
  - text and reactions;
  - `interactive` reply buttons (`{type:"reply", reply:{id,title}}`) and
    lists (sections/rows), in the same shape as Cloud API;
  - `cta_url` and `location_request_message`;
  - media (audio, image, video, document, sticker) by Turn media `id`;
  - templates with `components`; the old `hsm` type is rejected.

  [TURN-DOC] messages.md above.
- Media by public `link` is not documented for /v1/messages [UNVERIFIED].
  Upload goes to `POST /v1/media`. Turn keeps the file permanently and
  re-uploads it to WhatsApp's 30-day cache by itself, so the IDs stay valid.
  That is better than Meta's 30-day handles. Inbound media is fetched with
  `GET /v1/media/{id}`. [TURN-DOC] https://whatsapp.turn.io/docs/api/media.md
- The call is synchronous with upstream: 200 means the gateway accepted the
  message, and "Turn.io does not queue outbound messages". [TURN-DOC] messages.md
- Out-of-window sends still return 200. The failure arrives later as a
  status webhook, which is the same as Meta's behaviour. [TURN-DOC] https://learn.turn.io/l/en/article/wfoxapqb30-api-calls-returns-200-status-for-messages-outside-the-conversation-windows
- Meta error codes pass through ("Turn acts as a forwarding service to Meta").
  The error-body shape is not documented. Turn's webhook errors use an
  on-prem style `errors[]` array, while our worker parses Graph's `error{}`
  object [UNVERIFIED]. [TURN-DOC] https://whatsapp.turn.io/docs/api/errors.md
- **Rate limit:** 60 calls per 60 s **per number**, split into `general`,
  `text` and `media` buckets. Over the limit you get a 429, or Turn holds
  the request open until quota frees. Headers are `X-Ratelimit-*` and
  `Retry-After`. "If your use case needs different limits, contact Turn.io."
  [TURN-DOC] https://whatsapp.turn.io/docs/api/rate_limiting.md
  - For us: a 10k study at ~100 bot messages each, with intake bursts of
    hundreds of people/hour, needs several msgs/s per number at peak. At
    1/s, sends would back up for minutes [INFERENCE].
  - **This must be raised contractually before any pilot.** Meta Cloud API's
    default is 80 msg/s.
  - Turn's marketing says it "manages rate limits" and adds protective layers
    via its proxy. [TURN-MKT] https://learn.turn.io/l/en/article/092sgy727r-why-use-turn-io-s-interface-instead-of-building-a-whats-app-chat-service-via-api
- Templates: `graph/v14.0/<number>/message_templates` on whatsapp.turn.io
  mirrors Graph and accepts Bearer or `access_token`. [TURN-DOC] https://whatsapp.turn.io/docs/api/extensions.md
- There is also a Graph base `https://whatsapp.turn.io/graph/<ver>/<phone_number_id>/`.
  [TURN-DOC] authentication.md. Whether `/messages` under that Graph base
  works as a Cloud API-compatible send is **not documented** [UNVERIFIED].
  If it did, the worker change would be config only. Ask Turn.

### Inbound: webhooks
- Configured in the UI or via `PATCH /v1/settings/application`, which sets
  the primary webhook. [TURN-DOC] https://whatsapp.turn.io/docs/api/settings.md
- Subscription types arrive in the header `X-Turn-Hook-Subscription`:
  `whatsapp` (inbound plus statuses), `turn` (outbound sent via API),
  `journey_outbound`, and `channel`. [TURN-DOC] https://whatsapp.turn.io/docs/api/webhooks.md
- **Payload shape is the old on-premise WhatsApp API, not Cloud API.**
  - The body has top-level `contacts[]`, `messages[]` and `statuses[]`.
  - There is no `object` / `entry[].changes[].value` envelope, no `metadata`,
    and so no `phone_number_id`.
  - The message items themselves (`from`, `id`, `timestamp`, `type`,
    `text.body`, media objects, `context`, `errors[]`) match what sits inside
    Cloud API's `value`.
  - Status items carry `id`, `status` (sent, delivered, read, failed) and
    `timestamp`. The recipient is shown as `message.recipient_id`, which
    differs from Cloud's top-level `recipient_id`.

  [TURN-DOC] webhooks.md
- Interactive replies (`interactive.button_reply`/`list_reply`) are not
  spelled out on the webhook page. The on-prem format used the same
  structure [UNVERIFIED].
- **CTWA `referral` is not documented anywhere** in Turn's webhook, journeys
  or expressions docs (searched). Meta's on-prem API carried `referral` on
  the first message, and Turn says it forwards the original payload
  [INFERENCE]. **Must test before relying on it.** We use `referral.ref` and
  `ad_id` for survey routing and attribution; there is a bare-text
  `form.<shortcode>` fallback.
- **Signature:** `X-Turn-Hook-Signature` is a base64 HMAC-SHA256 of the body
  using a per-webhook `hmac_secret`. It is *not* `X-Hub-Signature-256` with
  our Meta app secret. [TURN-DOC] webhooks.md
- **Delivery:**
  - 5 s timeout. 4xx and unresolvable-domain errors cancel retries.
  - Network and 5xx errors get up to 5 retries, the first at ~78 s and the
    rest ~80–90 s apart. **"Messages are dropped if the endpoint is offline
    for about six minutes."**
  - Queue priority depends on response time: ≤200 ms is high.
  - Duplicates are possible, so dedupe by message ID.
  - Persistent failure auto-disables the webhook, with an alert. [TURN-DOC] webhooks.md;
    https://learn.turn.io/l/en/article/ua3s7zn5v1-why-are-you-receiving-webhook-failure-alerts ;
    https://learn.turn.io/l/en/article/fy3l9c994w-webhook-troubleshooting
  - For comparison, Meta retries for much longer [OTHER/Meta]. A hermes
    outage over ~6 minutes would silently lose participant answers, and
    possibly the webhook itself.

### Journeys, claims, and "pass-through"
- Turn's flow engine is Journeys (formerly Stacks): a DSL with
  `MESSAGE RECEIVED`, `FIRST TIME` and `CATCH ALL` triggers, plus
  Automations. [TURN-DOC] https://whatsapp.turn.io/docs/journeys/journeys_overview.md ;
  https://whatsapp.turn.io/docs/api/stacks.md
- **Conversation claiming:** an Automation's "Call a webhook" action can
  claim a conversation (`X-Turn-Claim` header). While the lease is held, all
  other webhooks and automations for that conversation are bypassed. The
  lease lasts at most 5 minutes and is extended or released with
  `X-Turn-Claim-Extend` / `X-Turn-Claim-Release` headers on
  `/v1/messages`. [TURN-DOC] extensions.md. This is designed for bots that
  take over briefly, not for a 60-question survey that idles for hours
  between answers.
- **Pass-through:** no explicit "API-only" mode is documented. The working
  pattern is the RapidPro one:
  1. create a token;
  2. point the webhook at the external engine;
  3. configure no journeys or automations.

  [TURN-DOC] https://learn.turn.io/l/en/article/5zaw759ves-rapid-pro-integration-2.
  With nothing configured, Turn should only relay [INFERENCE]. Any `CATCH ALL`
  journey or a Turn operator replying in the Inbox would interfere.
- The Context API (alpha) is read/assist only: sidebar context, suggested
  replies and operator actions. It does not drive conversations. [TURN-DOC] https://whatsapp.turn.io/docs/api/context.md ;
  https://learn.turn.io/l/en/article/3xdoxwweoh-custom-integrations
- Turn moved all numbers to Cloud API in 2024 and kept its API
  "backward-compatible". So Turn is an on-prem-shaped facade over Cloud API.
  [TURN-DOC] https://learn.turn.io/l/en/article/dh2od9dbbg-migration-to-the-cloud-api-capi

## 2. Fit with our code (see `code-provider-seam.md`)

Spot-checked:
- `hermes/src/handlers.rs:43-72` verifies `x-hub-signature-256` with
  `FB_APP_SECRET`.
- `hermes/src/handlers.rs:166-168` reads `value.metadata.phone_number_id`.
- `message-worker/whatsapp_client.go:107-114` posts to
  `{base}/{phone_number_id}/messages` with a Bearer token.

| piece | change | size |
|---|---|---|
| hermes | New `/turn/{account_id}` route, one webhook URL per number because the payload has no business-number field. Verify `X-Turn-Hook-Signature` (base64) against a per-webhook secret stored per account. Wrap the body into the Meta item shape hermes already emits (`messages[]`/`statuses[]`, stamped with `phone_number_id = account_id`), mapping `message.recipient_id` → `recipient_id`. Dedupe on message id. Respond in <200 ms (we already just produce to Kafka). | S–M |
| replybot normalizer | ~0 if hermes emits the Meta item shape. Add golden fixtures. Verify `referral`, `interactive` and status `errors[]` parity with a live number. | S (testing) |
| message-worker | Provider-aware URL (`https://whatsapp.turn.io/v1/messages`, no number in path, or Turn's `/graph/...` if that works). Possibly drop `messaging_product`. Error parser for an `errors[]` body. Treat 429 and `Retry-After` as retriable. Client-side pacing to the per-number limit. Media: upload to Turn `/v1/media`; handles become Turn-scoped (`mediastore`/`mediaresolve` keyed by provider). | S–M |
| credentials | `details.provider='turn'`, `details.access_token`, `details.webhook_secret`. Token expiry needs rotation and alerting. | S |
| dashboard-server | Templates: point the 7 Graph URL builders at Turn's `graph/v14.0/<number>/message_templates`. Media pre-upload goes to Turn. Health tool: Turn exposes no quality/limit API in its docs, so either keep a Meta token for Graph reads or lose health. Embedded Signup is replaced by Turn's onboarding. | M |
| devops/tests | Helm env, testrunner mock for the Turn endpoints. | S–M |
| Ops | A prepaid USD balance on Turn: when it is empty the service "can't send or receive messages". Needs a balance alert. https://learn.turn.io/l/en/article/p1kwnp0ym6-billing-management | S |

Overall **M, about 2–3 weeks**. Replybot stays untouched if hermes adapts the
payload. The biggest unknowns are referral passthrough, the rate-limit raise,
and whether the `/graph/` send path exists. Moving the existing number would
keep `phone_number_id` only if Turn adopts the same Meta number
[UNVERIFIED]. A new number means new `(userid, pageid)` conversations.

## 3. WABA ownership and enforcement

- **The WABA is ours:** "You own your WhatsApp Business Account, and it
  appears in your Business Manager. Turn.io, as your BSP, is automatically
  given access to it." [TURN-DOC] https://learn.turn.io/l/en/article/xir1qecgmd-your-checklist-for-your-whats-app-business-account-waba
- Onboarding requires our own Meta business:
  - we register on WhatsApp Business Platform;
  - business verification within 30 days ("will not be live until this is
    done");
  - display name approval;
  - Turn access granted by OBO request or embedded signup.

  [TURN-DOC] https://learn.turn.io/l/en/article/kwcv3ivesr-getting-a-whats-app-line-overview ;
  https://learn.turn.io/l/en/article/zass9thdrg-what-s-an-obo-request.
  Government entities verify in their own Business Manager too.
  https://learn.turn.io/l/en/article/9xf2qxly77-government-facebook-business-verification
- **Turn does not lend its portfolio.** Its only shared number is a sandbox:
  rate-limited, entry-code start, no templates, "not for production".
  https://learn.turn.io/l/en/article/md524zo9x5-try-turn-io-using-a-sandbox
- Turn can **provide phone numbers** (virtual numbers from a third party,
  transferable to you, not deactivated for inactivity). This is a
  convenience for getting fresh numbers, not ban isolation.
  https://learn.turn.io/l/en/article/6000zbsvwq-what-happen-to-my-number-if-i-off-board-or-leave-after-trial
- Turn "cannot change or request a change to your quality rating" and
  cannot change tiers. Messaging limits are shared across the portfolio.
  https://learn.turn.io/l/en/article/uvdz8tz40l-quality-ratings-and-messaging-limits ; messages.md
- Turn's help centre has no article on bans, restrictions, disabled
  accounts, or appeals (index checked: https://learn.turn.io). No Turn-side
  escalation for bans is documented.
- Evidence of a Meta channel, but only for fees: Turn collected **Meta
  Fee-Waiver appeals** and submitted them to Meta (due 2026-04-17).
  https://learn.turn.io/l/en/article/3rbui3l7zd-meta-fee-waiver-faqs. It is
  also "building a coalition of affected organisations and funders to
  negotiate better rates with Meta" on the 2026-10-01 service-message fees.
  https://learn.turn.io/l/en/article/d4vkdto61u-how-to-reduce-your-whats-app-service-message-costs
- Background: Turn was incubated by Praekelt.org, an early WhatsApp Business
  API pilot partner (MomConnect). [OTHER] https://business.whatsapp.com/resources/success-stories/momconnect ;
  https://civictech.africa/initiative/turn/. It is a PBC serving health
  orgs (WHO, Noora, CARE, Penda). [TURN-MKT] https://www.turn.io/
- **Policies are stricter, not more tolerant.** The ToS (dated 2021) says:
  - §5: the customer must tell end users they can opt out by texting
    "STOP", and is "solely responsible" for end users' acts;
  - §7: indemnity for breaches;
  - §8: Turn may suspend if WhatsApp revokes its BSP licence;
  - §1: Turn calls itself "just a conduit".

  https://www.turn.io/legal/turn-io-terms-of-service. We currently have **no
  STOP handling** (README Phase 1.5), so we would breach §5 on day one.
  [INFERENCE] A BSP whose licence covers WHO and ministries has every
  incentive to drop a customer generating spam reports, not to shield it.
- Use case fit: Turn is now positioned for health ("patients", "care
  loops"). Surveys and research are not mentioned. [TURN-MKT] https://www.turn.io/pricing

## 4. Pricing

- There is **no public price list**. Pricing is quote-only:
  - one platform subscription billed per **inbound user per calendar month**,
    with the base fee covering the first 1,000 and per-user rates beyond
    that, falling with volume;
  - nonprofit discount "if you say so";
  - 6/12-month prepay discounts.

  https://www.turn.io/pricing ; https://www.turn.io/product/pricing.
  Third-party searches found no figures.
- **Meta fees pass through at cost plus a 5% processing fee** (pricing page,
  fee-waiver FAQ). The billing articles say "no additional cost", which
  conflicts; assume 5%. Prepaid USD balance, with Paddle as merchant of
  record. https://learn.turn.io/l/en/article/nqsy58vod8-how-are-conversations-charged ;
  https://learn.turn.io/l/en/article/p1kwnp0ym6-billing-management
- "No message limits" means messages per user are not charged by Turn, so
  high per-user volume is fine. **High unique-user volume is what costs.**

Estimate for a 10k-participant, 1.2M-message study:
- Meta fees use the same inputs as `research-bsp.md`: ~800k outbound service
  messages, Nigeria at $0.0067, 1,000 free per number.
- Turn platform fee: unknown. It depends on how many participants are active
  per month.

| scenario | Meta | Turn 5% | Turn platform | total |
|---|---|---|---|---|
| no FEP, study in 1 month | ~$5,350 | ~$270 | quote for ~10k MAU (unknown) | $5.6k + X |
| all inside CTWA free-entry window | $0 | $0 | same | X |
| direct Cloud API, for comparison | ~$5,350 / $0 | – | – | $5.35k / $0 |
| 360dialog Starter | same | – | ~€250/mo | +~$300 |
| Twilio | same | – | $0.005 × 1.2M | +~$6,000 |

[INFERENCE] Per-MAU pricing scales with our recruitment, the opposite of
360dialog's flat fee. Ask Turn for a nonprofit quote at 3k / 10k / 20k
inbound users per month before ruling it in or out. The Meta fee-waiver
programme covered only utility/authentication templates for health, crisis
and civic orgs (2026-04-01 to 09-30), and would not cover our service
replies.

## 5. Comparison

| | Tech Provider (ours) | 360dialog | Twilio | Turn |
|---|---|---|---|---|
| who owns WABA | any business we onboard | customer | customer | customer |
| solves "need a verified business" | no | no | no | no |
| ban shield / number pool | no | no | no | no (not documented) |
| payload | Cloud API (unchanged) | Cloud API | form-encoded | on-prem-shaped JSON |
| code effort | S (embedded signup) | M (1–2 wk) | L (4–6 wk) | M (2–3 wk) |
| throughput default | 80 mps | Cloud | Twilio queue | **60 calls/min/number** |
| inbound durability | Meta retries | Meta-like | Twilio retries | **dropped after ~6 min down** |
| cost on top of Meta | $0 | ~€250/mo | ~$6k/study | 5% + per-MAU quote |
| Meta relationship | Direct Support | paid escalation tier | – | Praekelt lineage, fee-waiver appeals channel, coalition |

## Recommendation

1. Do not migrate to Turn for resilience. It shares the ownership model of
   every BSP and adds throughput and durability risk.
2. Do contact Turn (Mary's NGO network may already know them) and ask:
   - (a) Do they have a Meta partner manager who can look at a disabled
     portfolio, or advise on rebuilding without evasion optics?
   - (b) Would they take a research/survey use case at all?
   - (c) A nonprofit quote at 10k MAU.
   - (d) Can the per-number limit go to ≥20 msg/s?
   - (e) Is `referral` forwarded, and does `/graph/<ver>/<id>/messages` work
     as a Cloud-compatible send?
   - (f) Join their service-fee coalition.
3. Keep the Tech Provider route as the integration plan. If a BSP is ever
   needed for convenience, 360dialog remains cheaper and payload-compatible.
4. Whatever the provider, ship STOP handling (README Phase 1.5). Turn's ToS
   requires it, and so does sanity.
