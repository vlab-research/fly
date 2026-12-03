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
key     = <phone_number_id>              -- the number's Meta id, globally unique (unique_messaging_account)
details = {
  "provider": "turn",                    -- absent or "meta" => Meta Cloud API (today's behaviour)
  "access_token": "<turn api token>",    -- testrunner uses "token"; both are read
  "id": "<account_id>", "name": "...",
  "display_phone_number": "+..."         -- informational
}
```
`account_id` is the number's Meta `phone_number_id`, as for every WhatsApp
provider (settled in the architecture review, 2026-12). It identifies the
number, not the provider relationship, so the number can move provider without
restarting conversations; `associate-whatsapp-number.sh` refuses a non-numeric
id. Earlier drafts allowed an opaque id or the E.164 digits; that is withdrawn.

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
  In-process only; document that it is per replica. *Removed 2026-12-03: see the decisions log.*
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
| A | done — reviewed and committed | `POST /turn/{account_id}`: `TURN_WEBHOOK_SECRETS` parsed in `Config`, base64 HMAC verified constant-time (`signature::verify_turn`), pure translation in `hermes/src/turn.rs`; Turn and `/whatsapp` produce byte-identical records for the same items. README updated. |
| B | done — reviewed and committed | `GetAccount` (token+provider, one cached query); Turn send via `POST {TURN_BASE_URL}/v1/messages`; errors → `PlatformError` with Meta code; 429 retriable honouring `Retry-After`; per-number pacer; Meta media ids refused loudly. `go test -race ./...` green. |
| C | done — reviewed and committed | facebot `POST /v1/messages` (token-resolved, `provider:'turn'`), `/turn/faults` (429 / `errors[]`), `POST /v1/media`; `WA_TURN` seeded, `TURN_WEBHOOK_SECRETS` / `TURN_BASE_URL` / `TURN_RATE_PER_MINUTE=6000` in `stack.ts`; signed Turn sender + fixtures; six e2e tests. `tsc` clean; full `npm run test:tc` 67/67 passing (all six Turn tests against hermes 495d664c + B's working tree). |
| D | done | helm values (staging+prod) and hermes-turn secret template committed, not applied; documentation/turn-whatsapp.md + testing.md + secrets.md; full suite 67/67 on the final tree |

## 5. Open items waiting on the World Bank / Turn

- Our own number + API token + webhook HMAC secret.
- Turn flows switched off on that number.
- Rate limit raised above 60/min.
- Confirm `referral` is forwarded on the first CTWA message.
- Confirm send body (`messaging_product`?) and error shape against a live number.
- Whether Turn's `/graph/<ver>/<phone_number_id>/messages` accepts Cloud API sends
  (would make 2.3 a config-only change).

## 5a. Media through Turn — SUPERSEDED

**Superseded by `planning/provider-media.md`** (agreed 2026-12-02/03). Do not
build from this section; it is kept only as the starting sketch that design
replaced.

Turn caches media the same way we do: upload once to `POST /v1/media`, then send
by the returned id. Turn keeps files permanently, so its ids do not expire,
unlike Meta's 30-day handles.

The sketch keeps our handle cache and swaps the uploader per provider:
- The pre-upload fan-out (dashboard-server) checks the sending number's
  `details.provider`. For `turn` it uploads to Turn's `/v1/media` and stores
  Turn's id, instead of uploading to Meta's `/{phone_number_id}/media`.
- The send path is unchanged: the worker reads the cached id for that number.
  `ErrTurnMediaHandle` in message-worker would go away once Turn ids are cached.
- Turn entries would need no expiry refresh.
- `media_handle` is keyed per sending account: primary key
  `(asset_id, account_id)` (migration 24, `message-worker/mediastore.go`).

## 6. Decisions log

- 2026-11-19: Turn numbers stay platform `whatsapp`; provider lives on the account.
- 2026-11-19: Webhook secrets in hermes env (`TURN_WEBHOOK_SECRETS`), not the DB.
- 2026-11-19: Media pre-upload for Turn deferred; must fail loud.
- 2026-11-19 (B): **Send body** — Turn's messages.md examples carry no
  `messaging_product`, so the Turn body drops it (settles the [ASSUMPTION] in 2.3).
  `recipient_type: "individual"` is kept: Turn shows it on text and media
  examples (omits it on interactive ones, which are illustrative, not strict JSON).
  Headers are only `Authorization: Bearer` and `Content-Type: application/json`.
  **No change for the facebot mock (C)**: it receives `{recipient_type,to,type,<body>}`
  and must return `{"messages":[{"id":"..."}]}`.
- 2026-11-19 (B): **Error shape is still open.** Turn's errors.md gives no body
  example, only "Turn acts as a forwarding service to Meta" and to look codes up
  in Meta's table. The worker accepts both Graph `{"error":{code,message}}` and
  on-prem `{"errors":[{code,title,details}]}` (code as number or numeric string),
  and falls back to the HTTP status. The mock (C) may return either.
- 2026-11-19 (B): **429.** Turn documents `Retry-After` in integer seconds
  (plus `X-Ratelimit-Bucket/Limit/Remaining/Reset`), and that it may hold a
  request open until quota frees before returning 429. The worker treats 429 as
  always retriable, carries `Retry-After` on `PlatformError.RetryAfter`, and the
  retry loop waits `max(backoff, Retry-After)`, bounded by `MAX_RETRY_ELAPSED`
  (not by `MAX_BACKOFF_MS`). A 429 with no Meta code in the body is reported as
  **130429** so an exhausted retry lands on a code in `DEAN_FB_CODES`; tests (C,
  2.5 #5) asserting a code after exhaustion should expect 130429.
- 2026-12-03: **The per-number pacer is removed.** `pacer.go`, `TURN_RATE_PER_MINUTE` and `D360_RATE_PER_MINUTE` are gone; provider limits are handled by the 429 retry on `RetryWithBackoff`, which now applies equal jitter (each ladder delay drawn between half and all of its value, `Retry-After` still a floor) to every platform's retries. `MAX_RETRY_ATTEMPTS` went 15 → 25 so the 120s budget still binds on the all-halves ladder. Why: the pacer parked a burrow worker while it slept and held its limit per replica, not per number. See `message-worker/README.md` "Provider rate limits".
- 2026-11-19 (B), superseded 2026-12-03 (above): **Pacing** is even spacing (one send per 60/`TURN_RATE_PER_MINUTE` s
  per number, no burst), in-process, per replica. Retries are paced too.
  `TURN_RATE_PER_MINUTE <= 0` is a startup error. **For e2e (C/D):** set
  `TURN_RATE_PER_MINUTE` high in the testrunner stack (e.g. 6000) or tests will
  wait ~1 s per send per number.
- 2026-11-19 (B): **Media.** Turn's media.md requires an uploaded Turn media `id`
  for media messages; `link` is documented only for interactive headers and
  template parameters. Production has `MEDIA_HANDLE_USE=true`, so a Turn account
  would be handed a **Meta** handle whenever one exists for its account id. The
  Turn path now refuses any media id (`ErrTurnMediaHandle`, plain error → ERROR,
  no request sent). Media **by link** is passed through as an open
  [ASSUMPTION] (on-prem API accepted `link`); confirm on a live number.
- 2026-11-19 (B): Unknown `details.provider` values are an error
  (`ErrUnknownProvider`, → ERROR), not silently Meta.
- 2026-11-19 (C): **How the mock tags a Turn send.** `POST /v1/messages` resolves the
  account from the Bearer token via facebot's existing `/accounts` registry (the
  testrunner registers `WA_TURN -> tok-wa-turn` with the other tokens) and queues the
  send on the shared per-user FIFO with `provider: 'turn'`. Every `GET /sent/...`
  entry now also carries `provider` (`meta`|`turn`) and `authToken` (the Bearer
  presented). A test ack of `{res:'success'}` becomes `{"messages":[{"id":...}]}`;
  any other ack body is returned with HTTP 400, since Turn reports errors with a 4xx.
- 2026-11-19 (C): **Fault injection** is `POST /turn/faults` `{token, to?, count?, kind:
  'rate_limit'|'errors', retryAfter?, status?, errors?}`; a 429 carries `Retry-After`
  (default 1 s) and an `errors[]` body with code 429. Faults can be narrowed to one
  recipient (`to`) so concurrent tests cannot steal each other's. `GET /turn/faults`
  shows what was served.
- 2026-11-19 (C): `POST /v1/media` answers in the on-premise shape `{"media":[{"id":...}]}`
  [ASSUMPTION; Turn's media.md to be checked when media is in scope].
- 2026-11-19 (C): The seeded Turn row uses `details.token` (not `access_token`), per §2.1.
  `WA_TURN = '108760574464144'`. Test webhooks send `X-Turn-Hook-Subscription: whatsapp`,
  timestamps as seconds strings, and the CTWA `referral` in the on-prem field set
  (`source_url, source_id, source_type, headline, body, ref`) — `ref` is the only field
  replybot reads. Test 3 also asserts a validly signed non-`whatsapp` subscription is 200
  with no state.
- 2026-11-19 (lead review of B): a paced Turn send holds a Burrow pool worker while it sleeps, so a deep Turn backlog can delay Meta sends that share the pool (`NUM_WORKERS`). Accepted for now, since the Turn number is the live one. Revisit with a per-provider pool or a non-blocking delay before sending at scale on both providers.
- 2026-12-03: **Webhook auth moves to a derived token** (`planning/provider-scaling.md`,
  "Credentials and webhook auth"). Hermes checks a token
  `HMAC(our_key, account_id)` from one Virtual Lab key, sent in a header (or in the
  URL path if the provider cannot send custom headers). This replaces the
  per-account `TURN_WEBHOOK_SECRETS` env map of §2.2 and the 2026-11-19 entry above.
  Built 2026-12-03 (branch `feature/provider-hermes`): `PROVIDER_WEBHOOK_TOKEN_KEY`,
  token in `X-Vlab-Webhook-Token` or as the last path segment, `X-Turn-Hook-Signature`
  no longer checked, `hermes-turn` secret replaced by `provider-webhook`. Responses
  are now 401 (no token) / 403 (wrong) / 503 (key unset); the 404 for an unknown
  account is gone. Still to check: whether Turn's webhook settings accept a custom
  header; until then the docs recommend the path form.
- 2026-12-03: **A malformed secret stopping hermes at startup is acceptable.** A rolling
  update keeps the old pods serving, so no guard is built for it.
- 2026-12-03: **Media** follows `planning/provider-media.md`; §5a is superseded.
- 2026-12-03: **Merge timing of this branch is the builder's call** (whoever builds Turn
  completion or 360dialog). 360dialog is built on its own short-lived feature branch and
  worktree, merged quickly and often.
