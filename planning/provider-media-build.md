# Provider media: build notes (2026-12-03)

Implementation record for `planning/provider-media.md` §9 phases 1–5. The
design is there; this file holds the contracts the build fixed and the choices
the design left open. Branch `feature/provider-media`, VIR-124.

## Contracts between the two edges

### `media_handle.provider` (migration 38)

`provider VARCHAR NOT NULL DEFAULT 'meta'`. Adding a column with a default
backfills every existing row to `meta`, which is correct: every row so far came
from a Graph upload. The default stays after the backfill so an older
dashboard-server image still running during a rollout writes `meta`, which is
also correct (old code only uploads through Graph). The primary key stays
`(asset_id, account_id)`.

### Provider spelling

`credentials.details.provider`: absent or `''` → `meta`; `meta`, `turn`,
`360dialog` are the known values; anything else is an error. Go
`ParseProvider` (message-worker) and JS `parseProvider` (dashboard-server) are
both tested against `testdata/provider/provider-spellings.json`.

message-worker's `ParseProvider` only accepts a provider once the worker can
send through it, so `360dialog` joins it with the 360dialog client, not here.
The media-config parser accepts all three names, so the config can name a
provider before its send path lands.

### `MEDIA_PROVIDERS` (one env var, both services)

JSON object keyed by provider:

```json
{
  "meta":      {"modes": ["handle", "link"]},
  "turn":      {"modes": ["handle"], "handle_ttl": "30d"},
  "360dialog": {"modes": ["link"],   "handle_ttl": "30d"}
}
```

- `modes`: non-empty subset of `handle`, `link`.
- `handle_ttl`: dashboard-server only; message-worker ignores it. A duration
  with a unit (`30d`, `720h`) or `none` (never expires: `expires_at` is written
  NULL). Absent → the upload spec's default for that `(platform, provider)`
  (Messenger 90 d, WhatsApp 30 d), which is how Meta keeps two TTLs.
- A provider absent from the JSON gets its built-in default (the table above).
  Unset env var → all defaults. An unknown provider key, unknown mode, empty
  `modes` or unparsable `handle_ttl` stops the service at startup.
- Defaults equal what staging and production ran with `MEDIA_HANDLE_USE=true`
  for Meta. Turn becomes `handle`-only (the design). 360dialog is `link`-only
  until the live probe (§8) says its ids work.
- Helm: one value, `mediaProviders`, under a YAML anchor in
  `devops/values/<env>.yaml`, aliased into `message-worker.env` and
  `dashboard.env` (which the reconciler CronJob reuses).
- `MEDIA_HANDLE_USE` is retired. message-worker refuses to start if it is still
  set, so a stale values file cannot silently mean something else.

### `expires_at` NULL

Written only for a provider whose `handle_ttl` is `none`, and read by the
worker as "never expires". The reconciler (`endOfLife`) reads a NULL on a
`(platform, provider)` that has a TTL as `uploaded_at + TTL`, so legacy NULL
rows are refreshed before they die rather than all at once on the first tick.
(An earlier draft of this note had them refreshed immediately; changed because
both are safe and the age-based rule needs no burst of uploads.)

## message-worker

- `resolveMedia` gets the account (`TokenStore.GetAccount`, cached) before the
  lookup, only for media messages carrying a URL. An account lookup failure is
  a plain error (conversation → ERROR), as the client would return anyway.
- Lookup: `WHERE asset_id = $1 AND account_id = $2 AND provider = $3`.
- Decision is pure: `mediaresolve.Decide(now, url, isLibraryURL, handle,
  lookupErr, modes, margin)` → by id, by link, or a miss error.
- Miss on a provider without `link`: plain error (not `PlatformError`), logged
  with asset, account, provider and reason (`no_handle`, `handle_dead`,
  `handle_expiring`, `lookup_failed`, `not_library_url`).
- `ErrTurnMediaHandle` and `checkTurnSendable` deleted.

## dashboard-server

- Pure modules: `media.upload-specs.js` (request per `(platform, provider)`:
  Meta Messenger, Meta WhatsApp, Turn `{TURN_BASE_URL}/v1/media` with
  `Authorization: Bearer`, 360dialog `{D360_BASE_URL}/media` with
  `D360-API-KEY`), `media.providers.js` (`parseMediaProviders`,
  `classifyAccount`), `handleTtlFor` in `media.core.js`. A pair with no spec is
  refused, never sent to Graph.
- Provider parsing reuses `utils/providers` (`accountProvider`, `accountKey`,
  plus `isKnownProvider`) from the 360dialog dashboard work; no second parser.
  Tested against `provider-spellings.json`.
- Token: `details.access_token ?? details.token`.
- `uploadHandle` (`media.handles.js`) is the one upload-then-upsert path for
  fan-out and reconciler, so writer TTL and planner TTL cannot drift.
- Reconciler: `provider_changed` ranked first; accounts that are link-only,
  unknown-provider, spec-less or keyless are classified out, logged once, get
  no uploads and keep their handles (`frozen` in `planReconcile`, so no
  prune); an account failing `accountFailures` (3) uploads in a row is broken
  for the run and its unspent share of the bounds goes to the deferred tail
  (`takeBudget`, run in rounds).
- One-account reconcile: `reconcile({ only: { accountId } })`, CLI
  `--account`. Credentials create/update (REST) and the 360dialog connect
  queue it in process (`media.account-sync.js`): only for accounts that keep
  handles, one run at a time, coalesced per key; off with storage `none` or
  `MEDIA_ACCOUNT_SYNC=off`. (A first version spawned one child process per
  write; review found that unbounded.)
- message-worker: a `not_library_url` miss on a handle-only provider is
  reported as `MEDIA_NOT_IN_LIBRARY` (not in `DEAN_ERROR_TAGS`), so it is not
  retried; other misses stay `STATE_ACTIONS` and are retried.
- `devops/sql-exporter` `media_fanout`: 360dialog accounts excluded from
  desired state; a handle from another provider counts as missing.
- Deviation: no Turn upload pacing (design §5 said pace until U3 is answered).
  The per-account breaker bounds the damage of a quota refusal; add pacing if
  the probe shows uploads share the send quota.

## facebot e2e

- The stack builds the dashboard-server image and starts SeaweedFS
  (`chrislusf/seaweedfs:4.56`, S3 gateway) as `s3`; `media-reconcile.ts` puts
  an asset's bytes there and runs the reconciler one-shot for one account
  against facebot's upload mocks. (The MinIO images need a registry login.)
- Turn-7: library media with no Turn handle → ERROR (`STATE_ACTIONS`, nothing
  sent) → reconciler uploads through `/v1/media` → dean `errored` retry sends
  the Turn id.
- Turn-8 (the provider move): a live Meta handle on the Turn number is never
  sent → ERROR → reconciler re-issues it through Turn (`provider_changed`) →
  retry sends the Turn id.
- D360-10 covers 360dialog link-only. Each test needs exactly one dean retry.
- Found while writing them: with `keepMoving` the miss's ERROR is overwritten by
  the next question's echo (QOUT), so dean never retries and the image is
  silently skipped. Turn-7/8 use image fields without `keepMoving`. Needs a
  decision (replybot: keep ERROR sticky over echoes of later messages, or have
  message-worker hold the batch). Recorded in `documentation/media.md` §6.

## Needs live verification

See `provider-media.md` §8. Each one is a config value or one small function:

| unknown | where it lives | assumed |
|---|---|---|
| U1 Turn accepts `link` | `MEDIA_PROVIDERS.turn.modes` | no: `["handle"]` |
| U2 Turn `/v1/media` encoding and response | Turn row of the upload spec | multipart like Graph; id at `media[0].id` or `id` |
| U3 Turn uploads share the send quota | reconciler pacing | unknown; per-account breaker only |
| U4 error for an unknown/expired id | message-worker error mapping | unchanged |
| U5 Turn id lifetime | `MEDIA_PROVIDERS.turn.handle_ttl` | `30d` |
| 360dialog accepts its own ids | `MEDIA_PROVIDERS.360dialog.modes` | `["link"]` until probed |
| 360dialog upload endpoint | `D360_BASE_URL` + 360dialog spec row | `https://waba-v2.360dialog.io/media`, response `id` |
