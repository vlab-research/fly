# Turn.io WhatsApp integration — build plan and coordination (VIR-124)

**This is the single source of truth for the build.** Every agent working on
VIR-124 reads this first and updates its own row in "Status" when done.
Do not change a contract in §2 without recording it in "Decisions log".

- Linear: VIR-124 (related VIR-123, STOP opt-out)
- Branch / worktree: `feature/vir-124-turn-whatsapp` at
  `/home/nandan/Documents/vlab-research/fly-turn-integration`
- Turn API facts with source URLs: `planning/whatsapp-resilience/research-turn.md`
- Where Meta assumptions live in our code: `planning/whatsapp-resilience/code-provider-seam.md`
- Why: `planning/whatsapp-resilience/README.md`

We build from Turn's documentation. Anything the docs leave open is marked
**[ASSUMPTION]** here and must be kept easy to change once we have a live number.

## 1. Shape of the change

A Turn-connected number is still **platform `whatsapp`**. Conversation identity
stays `(platform='whatsapp', account_id, user_id)`; replybot, scribble, dean and
formcentral do not learn about Turn. The provider is a property of the
**account** (its `credentials` row), consulted only at the two edges:

```
Turn ──webhook──▶ hermes POST /turn/{account_id}   (verify X-Turn-Hook-Signature,
                                                    wrap to Meta item shape)
                    │  same raw event hermes emits for POST /whatsapp
                    ▼
               Kafka → replybot → … → message-worker
                                         │ credentials.details.provider == 'turn'
                                         ▼
                          POST {TURN_BASE_URL}/v1/messages  (Bearer per-number token)
```

## 2. Contracts (all workstreams depend on these)

### 2.1 credentials row for a Turn number
```
entity  = 'whatsapp_business'           -- unchanged entity
key     = <account_id>                   -- opaque, globally unique (unique_messaging_account)
details = {
  "provider": "turn",                    -- absent or "meta" => Meta Cloud API (today's behaviour)
  "access_token": "<turn api token>",    -- testrunner uses "token"; both are read
  "id": "<account_id>", "name": "...",
  "display_phone_number": "+..."         -- informational
}
```
`account_id` [ASSUMPTION]: the number's Meta `phone_number_id` if the World Bank
can read it from their Business Manager; otherwise the E.164 digits. Code must
treat it as an opaque string.

The webhook HMAC secret is **not** in `credentials` (hermes has no DB). See 2.2.

### 2.2 hermes inbound
- `POST /turn/{account_id}`. No GET handshake (Turn does not do one).
- Secrets: env `TURN_WEBHOOK_SECRETS`, a JSON object `{"<account_id>": "<hmac_secret>", ...}`,
  provisioned from a k8s secret via `devops/secrets.sh`. Parse at startup;
  malformed JSON is a startup error (fail loud).
- Verify `X-Turn-Hook-Signature` = base64(HMAC-SHA256(raw body, secret)), constant-time.
  - Unknown `account_id` (no secret configured) → **404** (Turn cancels retries on 4xx).
  - Missing/invalid signature → **401**, nothing produced.
  - Unlike `/whatsapp`, there is **no unsigned dev mode**: tests configure secrets.
- Only handle `X-Turn-Hook-Subscription: whatsapp` (absent header ⇒ treat as `whatsapp`).
  Other subscriptions (`turn`, `journey_outbound`, `channel`) → 200, drop with a log line.
- Body (on-premise WhatsApp shape): top-level `contacts[]`, `messages[]`, `statuses[]`.
  For each item in `messages[]` and `statuses[]`, produce **exactly what POST /whatsapp
  produces** for the equivalent Cloud API item, with `phone_number_id = account_id`
  (reuse `stamp_whatsapp_event`).
  - Status items: Turn puts the recipient at `message.recipient_id`; Cloud API has
    top-level `recipient_id`. Copy it up when top-level is absent.
  - Messages: items are already Cloud-shaped (`from`, `id`, `timestamp`, `type`, `text`,
    `interactive`, `button`, media, `context`, `referral` [ASSUMPTION: present on the
    first CTWA message as in on-prem]). Pass through unchanged.
- Respond 200 fast (we only produce to Kafka). Turn may deliver duplicates; downstream
  is already idempotent on message id — do not add dedupe state in hermes.

### 2.3 message-worker outbound
- Account lookup returns token **and** provider. Extend `TokenStore` (or add a sibling
  `AccountStore`) so one cached query reads
  `COALESCE(details->>'access_token', details->>'token')` and `details->>'provider'`.
- `WhatsAppClient.SendMessage`: provider `turn` →
  `POST {TURN_BASE_URL}/v1/messages`, `Authorization: Bearer <token>`, body = same JSON
  as Cloud (`to`, `type`, `recipient_type`, type body). [ASSUMPTION] drop
  `messaging_product` for Turn unless Turn's docs show it.
  - Env `TURN_BASE_URL`, default `https://whatsapp.turn.io`.
  - Success: `{"messages":[{"id":"..."}]}` (same as Cloud).
  - Errors: Turn returns `{"errors":[{"code":N,"title":"...","details":"..."}]}` [ASSUMPTION
    from Turn docs]; also accept Graph `{"error":{...}}`. Map to `PlatformError` with
    the Meta code so existing retry/blocked classification keeps working.
  - **429** → retriable `PlatformError`; honour `Retry-After` if the retry machinery allows.
- Pacing: per-account limiter for Turn accounts, env `TURN_RATE_PER_MINUTE` (default 60).
  In-process only; document that it is per replica.
- Media pre-upload (`mediastore`/`mediaresolve`) is **out of scope for this pass**:
  document what happens today if a Turn number sends media, and make it fail loud
  rather than silently send a Meta handle to Turn.
- The WhatsApp send echo (`emitWhatsAppEcho`) is unchanged.

### 2.4 facebot mock (e2e)
- `POST /v1/messages` — Turn send. No number in path: the mock identifies the account
  by the Bearer token and records it, queuing for polling exactly like
  `POST /:phoneNumberId/messages`, tagged so tests can tell a Turn send from a Meta send.
  Returns `{"messages":[{"id":"<uuid>"}]}`.
- A control route to make the next N Turn sends for a token return 429 (with
  `Retry-After`) or a Turn `errors[]` body, for retry/blocked tests.
- `POST /v1/media` — Turn media upload, recorded in `/uploads` (for later).

### 2.5 testrunner
- Seed one Turn WhatsApp account (`WA_TURN`) under researcher A with
  `details.provider='turn'` and its own token; hermes gets
  `TURN_WEBHOOK_SECRETS={"<WA_TURN>":"<secret>"}`; worker gets
  `TURN_BASE_URL=http://facebot:3000`.
- A sender helper that posts Turn-shaped webhooks to `/turn/{account_id}` with a valid
  `X-Turn-Hook-Signature` (and a variant with a bad one).
- E2E tests (testcontainers, `test.tc.ts`):
  1. CTWA referral on Turn → first question delivered via `/v1/messages` with the Turn token.
  2. Full short survey via Turn: text answer, button reply, list reply → END; responses stored.
  3. Bad signature → 401 and no state created; unknown account → 404.
  4. Turn `statuses` `failed` (with `errors[]`) → participant `BLOCKED`, same as Meta.
  5. 429 from Turn → retried and delivered.
  6. Isolation: the same user on `WA_TURN` and a Meta `WA_A` keep separate state, and
     Meta sends for `WA_A` still go to `/{phone_number_id}/messages`.

## 3. Workstreams

| id | owner | scope | files (only touch these) |
|---|---|---|---|
| A | agent | hermes inbound (2.2) + Rust unit/integration tests | `hermes/**` |
| B | agent | worker outbound (2.3) + Go unit tests | `message-worker/**` |
| C | agent | facebot mock (2.4) + testrunner seed/stack/tests (2.5) | `facebot/**` |
| D | lead | devops/helm values + secrets example, docs pass, full e2e run | `devops/**`, `documentation/**`, READMEs |

Agents must **not commit**; the lead commits per workstream after review.
Never touch another workstream's files; if you need a contract change, write it under
"Decisions log" and stop to report.

## 4. Status

| id | state | notes |
|---|---|---|
| A | not started | |
| B | not started | |
| C | not started | |
| D | not started | |

## 5. Open items waiting on the World Bank / Turn

- Our own number + API token + webhook HMAC secret.
- Turn flows switched off on that number.
- Rate limit raised above 60/min.
- Confirm `referral` is forwarded on the first CTWA message.
- Confirm send body (`messaging_product`?) and error shape against a live number.
- Whether Turn's `/graph/<ver>/<phone_number_id>/messages` accepts Cloud API sends
  (would make 2.3 a config-only change).

## 6. Decisions log

- 2026-11-19: Turn numbers stay platform `whatsapp`; provider lives on the account.
- 2026-11-19: Webhook secrets in hermes env (`TURN_WEBHOOK_SECRETS`), not the DB.
- 2026-11-19: Media pre-upload for Turn deferred; must fail loud.
