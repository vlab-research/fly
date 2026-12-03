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

One meaning on both sides: **never expires**. The writer only writes NULL for a
provider whose `handle_ttl` is `none`. The reconciler treats a NULL on a
`(platform, provider)` that has a TTL as already at end of life and refreshes
it, so a legacy NULL row cannot persist past one tick and the worker (which
reads NULL as usable) and the reconciler stop disagreeing.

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

- Upload spec keyed by `(platform, provider)`: Meta Messenger, Meta WhatsApp,
  Turn WhatsApp (`{TURN_BASE_URL}/v1/media`, `Authorization: Bearer`),
  360dialog WhatsApp (`{D360_BASE_URL}/media`, `D360-API-KEY`). Builders are
  pure; a missing spec is refused and logged, never sent to Graph.
- Token: `details.access_token ?? details.token`.
- Reconciler: `provider_changed` (handle provider ≠ account provider) ranked
  first; accounts whose provider is `link`-only, unknown, has no spec or no
  token are excluded before planning and logged once per account; a per-account
  breaker stops uploading to an account after consecutive failures in one run
  and gives the unused slots to other accounts.
- Reconcile one account on connect or move: credentials create/update for a
  messaging entity triggers it in the background; the CLI takes `--account`.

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
