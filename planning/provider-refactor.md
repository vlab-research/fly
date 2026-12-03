# Provider refactor: one table per service (VIR-124 code review follow-up)

Source: the VIR-124 code review (findings B1, S1–S11, N1–N10). This plan
records what is done about each finding and why, so the provider code ends up
as one table per service rather than one `if provider ===` per call site.

## Already fixed before this task (verified on `eeb2aa76`)

| finding | where it was fixed |
|---|---|
| B1 media fan-out posted partner keys to Graph | `dashboard-server/api/media/media.providers.js` `classifyAccount`, used by `media.service.js` and the reconciler |
| S5 partner webhooks on the Meta host | `devops/values/*.yaml` `PROVIDER_WEBHOOK_BASE_URL` = `fly-providers.vlab.digital` host, own ingress |
| S10 `not_library_url` retried forever | `message-worker/mediaresolve/decide.go` (never-heals, not retried) |
| S11 one node process per credential write | `dashboard-server/api/media/media.account-sync.js` (in process, serial, coalesced) |
| S7 `media_link_only.go` INTERIM header | file deleted |

## Work, split by service (each in its own worktree, merged into `feature/provider-refactor`)

### message-worker (S1, S2, S6, S7 comments, N2, N3, N4, N6)
- One `waProvider` table entry per provider (Meta included): url, auth header,
  body builder, pacer, optional account-level error, whether a 429 gets the
  partner rate-limit rule. One HTTP round trip, one lenient response decoder,
  one classifier.
- Meta behaviour preserved: its tests are not edited. The only intended
  difference is the codeless-error class (S2) where a 2xx or 4xx body carries
  an `error` with no code; Graph always sends a code, so this is unreachable
  for Meta in practice, and the unified rule (ERROR, retried) is the safe one.
- S6: a provider-neutral `AccountError` (not a `*PlatformError`, so the state
  goes to ERROR) that `main.go` checks; 360dialog's exhausted balance is the
  first instance. VIR-133 will add 401/403 and locked numbers to it.

### facebot (S3, S8, cold-stack readiness, S7 comments)
- One fault store + `/faults` routes; one provider send-mock factory, the same
  shape as `mediaUpload`; one `enqueue` for every send route.
- `asTurn(waBody)` replaces the `makeTurn*` builders; one `waitForState`.
- `stack.ts` waits until the consumers are really assigned before tests start.

### dashboard-server / dashboard-client (S4, S7, S9, N4, N5, N7)
- One capability table in `utils/providers`; health, registration, templates
  look it up.
- `webhookToken` moves to a provider-neutral module; `isUniqueViolation`
  moves next to the queries.
- `GET /credentials` redacts secret fields if the client does not read them.

### hermes (N1)
- One stamp-and-produce helper and one parse-or-400 helper for the partner
  routes.

## Not done, and why
- N8 (token not bound to provider): note only in the review; no change.
- N8b (jitter on unpaced 360dialog 429s): recorded decision in
  `provider-scaling.md`; left as is here. Done later (2026-12-03): every
  retry is jittered and the pacer is gone (`turn-integration.md` decisions log).
- N10 (onboarding script): handled by the onboarding task.

## Outcome (done)

| finding | result |
|---|---|
| S1 | `message-worker/whatsapp_providers.go` `waProviders` (Meta, Turn, 360dialog); one `SendMessage`, one `parseSendResponse`; `turn.go`, `d360.go` deleted |
| S2 | a codeless error in a 2xx body is a plain error for every provider (`TestParseSendResponse_ErrorIn2xx`) |
| S3 | facebot `/faults` store, `providerSendMock`, `queueSend` for all four send routes |
| S4 | `dashboard-server/utils/providers` `CAPABILITIES` + `providerCapabilities`; health, registration, templates look it up |
| S6 | `AccountError` (provider, reason, message); `main.go` checks it |
| S7 | planning pointers replaced; `GET /credentials` drops messaging secrets (`credentials.core.js`) |
| S8 | `asTurn`; one `waitForState(userId, accountId, predicate)` |
| S9 | `utils/provider-webhook`, `utils/db` |
| N1 | hermes `produce_stamped`, `parse_json_body` (the d360 `only_account` walk skipped: not smaller) |
| N2 | Retry-After capped at 5 min without `MAX_RETRY_ELAPSED`; injectable retry sleep |
| N3 | unknown-provider rows cached |
| N4 | per-provider config read generically; "not configured" guards gone; unused `DEFAULT_BASE_URL` gone |
| N5, N6, N7 | done |
| cold `-g` failure | not a consumer-readiness gap: WhatsApp timestamps are whole seconds, so a first message sent within the seed's second predated its survey (`FORM_NOT_FOUND`). Seeded surveys are created a minute in the past (`seed-db.ts`). |

Meta behaviour differences (only where Graph sends what it never sends): an
`error` without a code, an `errors[]` array, or a string `error` are now read;
on a 2xx a codeless error is a plain error rather than a code-0
`*PlatformError`, and on a 4xx it falls back to the HTTP status.

Decision (user): the `keepMoving` media gap on Turn numbers gets no code fix
yet; authors are told not to use `keepMoving: true` on media questions on Turn
numbers and to run the one-account reconcile before going live.
