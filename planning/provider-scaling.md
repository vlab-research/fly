# Scaling to many messaging providers: isolation plan (2026-12-02)

Status: LONG-TERM PLAN. Nothing here is to be built now. Decided 2026-12-02:
**one hermes deployment and one message-worker deployment** for as long as
that holds. This file is the plan for when it stops holding, so the split is a
config change and not a redesign.

Context: Turn.io is built on `feature/vir-124-turn-whatsapp` (not merged as of
this writing). 360dialog is planned there (`planning/360dialog-integration.md`
on that branch). SMS and Instagram are in discussion. The worry is that
integrations which get less attention break and take the main Meta path down
with them.

## Where providers live

**Platform** is the channel the participant is on (`messenger`, `whatsapp`,
later `sms`, `instagram`) and is part of the conversation key
`(platform, account_id, user_id)`. **Provider** is the API we reach an
account through (`meta`, `turn`, `360dialog`, an SMS gateway). It belongs to
the account (`credentials.details.provider`); one platform has many providers.

Exactly three components know providers:

| edge | provider-specific work |
|---|---|
| hermes | one route and signature check per provider; emits the platform's own event shape (Meta's, for WhatsApp) in the neutral envelope |
| message-worker | client, pacing, retry and error decoding per provider, chosen from the credentials row it already reads for the token (`GetAccount`) |
| dashboard-server | connecting a number, template CRUD, media pre-upload, health reads |

replybot, dean, formcentral, exodus, `states` and `messages` never see a
provider. That holds while every edge translates into *its platform's* shape:
inbound, a neutral envelope around the platform's message shape; outbound,
commands are already neutral. Errors are the weak point: Meta error codes
serve as the shared error language only as a stopgap (next section).

## Edge contract: errors

replybot classifies a send failure by its tag and code: a `PlatformError`
is tagged `FB` and puts the conversation in BLOCKED; anything else is tagged
`STATE_ACTIONS` and puts it in ERROR. dean retries BLOCKED only for codes in
`DEAN_FB_CODES` (production:
`2022,613,-1,190,80006,551,4,80007,130429,131048,131056,131057`) and retries
ERROR by tag. A provider failure that leaves the edge with a code outside that
list, tagged `FB`, is **stranded**: BLOCKED with no retry path (the
2026-08-25 token-lookup incident, `message-worker/token_error_classification_test.go`).

So every provider failure must leave message-worker as one of: a Meta code
with Meta's meaning, or a plain error / `AccountError` (→ ERROR, retried).

This is a stopgap. Even Meta is not one code space (Messenger and WhatsApp use
different codes for the same failure), and mapping another provider's codes
onto Meta's is lossy. The planned follow-up is a provider-neutral error class
(`transient`, `rate_limited`, `window_closed`, `recipient_unreachable`,
`recipient_opted_out`, `account`, `rejected`, `unknown`) assigned at the edge,
with the provider's own code kept for display. Not built yet; until then, do
not invent Meta codes for a non-Meta platform.

| failure | Meta direct | Turn (built) | 360dialog (planned) |
|---|---|---|---|
| Graph body `{"error":{"code",...}}` | that code | that code (also accepts on-prem `{"errors":[{code,...}]}`) | that code (lenient decode planned) |
| 429 | Meta code in body | code in body, else **130429**, retriable, honours `Retry-After` | same rule, shared with Turn |
| other HTTP error with no code | n/a | **bare HTTP status as the code** | `{"error":"<string>"}` → bare HTTP status |
| out of prepaid balance | n/a | n/a | 403 `insufficient_balance` → plain error → ERROR |
| media id the provider cannot use | n/a | `ErrTurnMediaHandle` → ERROR | send by link (see `planning/provider-media.md`) |
| unknown `details.provider` | `ErrUnknownProvider` → ERROR | same | same |
| expired / revoked credential | **190** (in `DEAN_FB_CODES`) | codeless 401/403 → `AccountError` → ERROR | same rule, shared |

**Revoked or expired provider credentials (closed).** A Meta token failure
arrives as 190 and recovers. Turn tokens have expiry dates, and a group can
revoke its 360dialog key at any time. A partner 401/403 without a Meta code in
the body (whether either sends one is UNVERIFIED) is an `AccountError`
(`partnerCredentialError` in message-worker): ERROR, dean retries, logged at
error level. It no longer falls to the "bare HTTP status" row, which would
leave it BLOCKED outside `DEAN_FB_CODES` and strand every participant on the
number.

**Account-level failures** (401/403 auth, `insufficient_balance`, 131031 and
similar fail every participant on a number at once, but each is handled per
participant) are tracked separately in Linear VIR-133.

## Provider credentials and webhook authentication

Decided 2026-12-03:

- **Every provider credential is per account, in `credentials`,** like every
  other token. There is no platform-wide connection with Turn or 360dialog: a
  survey user signs up with the provider, generates a key and gives it to us,
  and it is stored on that user's credentials row (`details.provider`,
  `details.access_token`). A second survey user brings a second key.
- **hermes authenticates partner webhooks with a token derived from one
  Virtual Lab key,** `HMAC(our_key, account_id)`, which we set as a header (or,
  where a provider cannot send custom headers, in the URL path) when we
  configure the number's webhook. hermes keeps no database and needs no deploy
  per new number. The key is ours and never shared with research groups.
  Verifying a provider's own body signature is optional, where it gives us a
  stable secret.
- Still to check: whether Turn's webhook settings accept a custom header.
- Built 2026-12-03: `PROVIDER_WEBHOOK_TOKEN_KEY`, header `X-Vlab-Webhook-Token` or
  last path segment, for `/turn` and `/360dialog`; operators compute tokens with
  `devops/provider-webhook-token.sh`. See `hermes/README.md`.

## Considered and rejected: provider as platform

Making `turn` / `360dialog` platforms would put the provider on every command
for free. Rejected because:
- platform selects behaviour that all WhatsApp providers share (normalizer,
  translator, button/list limits, 24-hour window, templates, synthetic echo,
  `DEAN_FOLLOWUP_PLATFORMS`, alerts, exports), so every `whatsapp` check would
  become a family check, in the field with an open guessing incident
  (`planning/platform-guess-expiry.md`);
- `chatroach.states` is keyed `(userid, pageid)` with platform computed from
  `md`, so a provider-as-platform move that keeps the `account_id` would write
  two platforms to one row;
- message-worker reads the credentials row for the token on every send anyway,
  so the provider costs nothing to look up there.

If a provider is ever needed on commands (per-provider topics), add a separate
`provider` field fixed for the life of a conversation; do not overload
`platform`.

## Principle: split deployments, not code

Every provider shares one implementation of the event envelope
(`documentation/event-envelope.md`): how `account_id` and `platform` are
stamped, the shared Messenger fixture, and partitioning by user id. Two
codebases would mean two copies of that contract, and the less-maintained copy
drifts first. So isolation always means **the same binary run as several
deployments**, each told which part of the work it owns.

Split by **who signs and how often it changes**, not by vendor:

| group | members | why together |
|---|---|---|
| meta | Messenger, WhatsApp Cloud API, Instagram (when built), `/synthetic` | signed with our Meta app secret, carries most traffic, changes rarely |
| partners | Turn, 360dialog, SMS gateways, any future BSP | per-account secrets, vendor-specific limits, lower attention |

360dialog sends Meta's Cloud API payload and reuses hermes'
`process_whatsapp_entry`. It still belongs in *partners*: the shared parsing is
code, while the group is about config, secrets and release schedule.

## Hermes (inbound)

**Now:** one deployment, all routes.

**Later: route profiles.** One env var, e.g. `HERMES_ROUTES=meta|partners|all`
(default `all`), picks which routes `build_router` mounts. Two Helm releases of
the same image, each with its own ingress host, secrets and image tag.

What it buys:
- **Config isolation.** On the Turn branch, a malformed `TURN_WEBHOOK_SECRETS`
  stops hermes from starting. That is correct for Turn, but in one deployment it
  also stops Messenger and WhatsApp ingestion.
- **Runtime isolation.** A crash, flood or memory blow-up on a partner route
  stays in the partner pods.
- **Independent releases.** The meta release can stay pinned while partner
  adapters ship fixes.

Both releases publish to the same `chat-events` topic with the same
partitioner, so nothing downstream changes.

Cost: a route switch in `build_router`, a second Helm release, and DNS/webhook
URLs for partner providers. The partner URLs should go on their own host
**from the start** even while one deployment serves both, so splitting later
needs no webhook reconfiguration at Turn/360dialog/SMS vendors.

## Message-worker (outbound): the larger blast radius

Outbound is where providers really interfere with each other. Turn is limited
to about 60 calls/min per number. 360dialog answers 429 at throughput limits.
SMS gateways have their own latency. All of these share one process and one
burrow worker pool with Meta sends. A send backing off after a 429 parks its
burrow worker for the jittered retry ladder (up to `MAX_RETRY_ELAPSED`); there
is no client-side pacer (removed 2026-12-03, `message-worker/README.md`
"Provider rate limits").

**Now:** one deployment, one consumer group, every provider.

**Later: filtered deployments on the same topic.** Each deployment gets its
own consumer group on `commands`, reads everything, and acts only on its own
providers. Separate groups keep separate offsets, so a Turn backlog grows only
the partner group's lag. Per-user ordering is safe because a user belongs to
one account, which uses one provider.

### Where the provider comes from (for the filter)

**The provider is not on the command.** `SendMessageCommand` carries
`platform` and `platform_account_id`. The provider lives in
`credentials.details.provider` and message-worker resolves it with
`GetAccount` (cached, Turn branch `tokenstore.go`). The filter therefore runs
*after* that lookup, not on a field in the message. Replybot cannot add the
provider without a credentials lookup of its own, which is also why
per-provider topics are not the first choice (below).

### Exactly-one ownership (the one real hazard)

Every command must be sent by exactly one deployment.

1. **No deployment sends it.** If the lookup fails and every deployment skips,
   the message disappears without trace. Rules:
   - Skip only on a *known* other provider.
   - A lookup error is retried as today, never skipped.
   - Ownership is a complement: a partner deployment with
     `PROVIDERS=turn,360dialog` owns exactly those; the meta deployment owns
     **everything else**, including an unknown provider. An unknown provider
     fails loudly through the existing `machine_report` → ERROR path. Startup
     validation rejects a `PROVIDERS` list naming an unknown provider.
2. **Two deployments send it.** While a number moves provider (e.g. Meta →
   360dialog), the two deployments' cached providers can disagree until their
   TTLs expire. Moving providers is rare and manual. Runbook: change the
   credentials row, wait out the token cache TTL before sending new traffic on
   the number, then confirm only the new group is sending for it.

### Side effects

- **Lag alerting.** The partner group's lag includes the commands it skips.
  Alert on each group's own processing (sends, errors per provider), not raw
  topic lag (`documentation/kafka-consumer-lag-alerting.md`).
- **Waiting behind a backoff.** In the partner deployment, burrow can queue other
  users' commands behind a Turn send backing off after a 429 on the same worker. There they are
  skips or other partner traffic, which is acceptable. This queuing is the
  reason Meta must not share that pool.
- **WhatsApp echoes.** Each deployment emits `bot_echo` onto `chat-events`,
  partitioned like hermes. That is already true per process, so no change.

### When to use per-provider topics instead

Separate topics would be a handful (`commands-meta`, `commands-partners`), not
one per account. Switch only if one of these becomes true:
- partner volume is large enough that every deployment reading everything
  matters;
- replybot gains the provider at produce time.

Neither is close.

## Robustness that applies at any number of providers

Do these as each provider is added, regardless of deployment split:

1. **Validate at the edge.** Every partner adapter in hermes emits only events
   that pass the same envelope checks as `/synthetic`, so a broken adapter
   fails in hermes instead of in replybot's normalizer.
2. **Fixtures and mocks per provider**, as Turn has (facebot Turn mock,
   `turn_test.go`), so a provider nobody is working on still runs in CI.
3. **Provider label on metrics and alerts** in hermes and message-worker, so
   an integration that breaks quietly shows up as its own signal.
Not needed: guarding against a provider's bad config stopping hermes from
starting. A rolling update leaves the old pods serving while the new ones fail
readiness, so a bad config shows up as a stuck rollout, not an outage.

## Triggers to do the split

- Hermes: a partner-route incident or config error affects Meta ingestion, or
  the partner adapters need a release schedule the meta path should not follow.
- Message-worker: Meta send latency or burrow queue depth rises because of
  partner pacing/429s, or a second partner provider carries a live study
  alongside Turn.
