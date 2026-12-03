# Media

> How a file a researcher uploads becomes an image, video, audio or document
> in a participant's chat: where the bytes live, how we cache each platform's
> media id, and how message-worker decides between sending by id and by link.
>
> **Components:** `dashboard-server` (upload, asset table, handle fan-out, the
> hourly reconciler and the one-account reconcile on connect), MinIO (`media`
> bucket), `media-proxy` (the public read path), `message-worker` (resolution
> and send).
>
> **Related:** `dashboard-server/README.md` § media, `message-worker/README.md`
> § "Media handle layer", `media-proxy/README.md`, `documentation/turn-whatsapp.md`.
> Design and rationale: `planning/media-abstraction.md`; providers:
> `planning/provider-media.md`, `planning/provider-media-build.md`.

---

## 1. The one invariant

Every asset has a public URL we serve. A **handle** (a provider's own media id
for that asset) is an optimisation that spares the provider a fetch. On a
provider that can send by link (Meta, 360dialog), any send without a usable
handle goes by URL, so the whole handle layer can be empty, stale or
unreachable and messages still send. A provider that can only send by handle
(Turn) is the exception: there a missing handle fails the send, and the
conversation waits in ERROR until the reconciler has uploaded the asset (§6).

## 2. The media library

| step | where | what happens |
|---|---|---|
| upload | dashboard media tab → `POST` to `api/media` (`media.controller.js`, `media.service.js`) | type and size validated in `media.core.js` (`MEDIA_TYPE_LIMITS`); SHA-256 used to return an existing asset for the same researcher and bytes |
| store | MinIO bucket `media`, key `a/<uuid>` | bytes are written with server-set `Content-Type` / `Content-Disposition` metadata |
| record | `chatroach.media_asset` (migration 24) | one row per asset, owned by the researcher (`userid`); the UUID is the identity |
| URL | `{MEDIA_PUBLIC_BASE}/a/<uuid>/<filename>` | the filename segment is cosmetic; the URL never changes |
| serve | `media-proxy` | stateless, no database; reads `a/<uuid>` from the private bucket with a read-only key and serves it with immutable cache headers |

The researcher pastes the URL into a question (`documentation/questions.md`).
Third-party URLs also work on providers that send by link: they are always
sent by link (§4).

## 3. Handles

### What a handle is

A row in `chatroach.media_handle`, primary key `(asset_id, account_id)`:
`account_id` is `credentials.key` (a page id or `phone_number_id`), globally
unique across messaging entities. The row holds `platform_media_id` (NULL =
known dead), `uploaded_at`, `expires_at` (NULL = never expires), a descriptive
`platform`, and `provider` (`meta`, `turn`, `360dialog`; migration 38, default
`meta`): who issued the id. One row per asset and account: when a number moves
provider, the new provider's upload overwrites the old row.

### Which accounts get handles

`classifyAccount` (`media.providers.js`) decides per credentials row. An
account gets handles when its provider (`details.provider`, absent = `meta`,
spelled as in `testdata/provider/provider-spellings.json`) is known, that
provider's `modes` include `handle`, its `(platform, provider)` pair has an
upload spec, and the row has a key (`details.access_token ?? details.token`).
Otherwise it is skipped with a reason (`unknown_provider`, `link_only`,
`no_upload_spec`, `no_token`): no uploads, and its existing handles are kept,
not pruned. With the defaults, 360dialog numbers are `link_only`.

### Creating them: fan-out on upload

After the upload response, `fanOutHandles` (`media.service.js`) uploads the
bytes to every account of the owner that gets handles, through
`media.platform-upload.js` with the request built by `media.upload-specs.js`:

| platform / provider | endpoint | auth | id field |
|---|---|---|---|
| Messenger / meta | Graph `POST /me/message_attachments` | `?access_token=` | `attachment_id` |
| WhatsApp / meta | Graph `POST /{phone_number_id}/media` | `?access_token=` | `id` |
| WhatsApp / turn | `{TURN_BASE_URL}/v1/media` | `Authorization: Bearer` | `media[0].id`, else `id` |
| WhatsApp / 360dialog | `{D360_BASE_URL}/media` | `D360-API-KEY` | `id` |

All are multipart (`messaging_product`, `type`, `file`; Messenger: `message`,
`filedata`). A pair with no row is never uploaded; nothing falls back to
Graph. The Turn and 360dialog rows are unprobed assumptions
(`planning/provider-media.md` §8). Each success upserts a handle with the
provider and `expires_at = uploaded_at + handle TTL` (§6), or NULL when that
TTL is `none`. Each failure is one warning line; nothing is retried here.

### Keeping them fresh: the reconciler

An hourly CronJob from the dashboard image (`scripts/media-reconcile.js`,
`devops/vlab/templates/media-reconciler-cronjob.yaml`, schedule `17 * * * *`)
compares desired state (every asset × every account of its owner that gets
handles) with the handle rows, and acts:

| reason | meaning | action |
|---|---|---|
| `provider_changed` | the row's `provider` is not the account's current one (the number moved) | refresh, first |
| `expiring` | handle works, but its end of life is within the refresh margin (`MEDIA_RECONCILE_REFRESH_MARGIN`, 72 h) | refresh |
| `dead` | `platform_media_id` is NULL | refresh |
| `missing` | no row | create |
| prune | the owner no longer has the account | delete the row |

- Uploads are ordered by that urgency, then soonest death first, and bounded
  per run by `MEDIA_RECONCILE_MAX_ACTIONS` (200; staging 20) and
  `MEDIA_RECONCILE_MAX_BYTES` (512 MiB; staging 128 MiB). Deferred work is
  named in the log and picked up next tick.
- An account whose uploads fail 3 times in a row is skipped for the rest of
  the run, and its remaining share of the bounds goes to the deferred work of
  other accounts, so a revoked key cannot use up the run.
- End of life is `expires_at`, or, when that is NULL, `uploaded_at` plus the
  `(platform, provider)` TTL (`endOfLife`, `handleTtlFor` in `media.core.js`).
  With a TTL of `none` a handle is never refreshed for age.
- Failures are logged one line per asset and account, and the run still exits
  0. There is no error-driven invalidation: age is the only mechanism.

**One account, on connect.** `scripts/media-reconcile.js --account <key>` runs
the same pass restricted to that account. dashboard-server runs that pass in
process (`media.account-sync.js`) whenever it writes a messaging credential
that keeps handles: `POST`/`PUT /credentials` with entity `facebook_page` or
`whatsapp_business`, and the 360dialog connect (`POST
/whatsapp/360dialog/connect`, which with default modes keeps no handles). Runs
are queued one at a time and coalesced per account, so connecting many pages at
once does not start many uploads at once. A newly connected Turn number, or one
that moved to Turn, gets its handles in seconds instead of within the hour.
Off when storage is `none` or `MEDIA_ACCOUNT_SYNC=off`; the queue is lost on
restart, which the hourly run covers.

## 4. The send path

1. replybot turns a media question into a `media` message carrying the URL as
   written in the survey; it does not resolve anything.
2. message-worker, in `Worker.resolveMedia` (`worker.go`), once per message,
   before the platform switch:
   - a legacy Messenger `media_attachment_id` is sent as is;
   - otherwise it reads the account (`TokenStore.GetAccount`, cached); a
     failure is a plain error (conversation to ERROR, dean retries);
   - the provider's `modes` decide. With `handle` and a library URL (`/a/<uuid>`,
     `mediaresolve.ParseAssetID`), it looks up the handle by
     `(asset_id, account_id, provider)`, so a handle another provider issued
     is never found;
   - `mediaresolve.Decide` sends by id when the row has an id and its
     `expires_at` is not within `MEDIA_HANDLE_MARGIN` (default 1 h) of now
     (NULL = not expiring); otherwise by link if the provider has `link`;
     otherwise it is a miss (`no_handle`, `handle_dead`, `handle_expiring`,
     `lookup_failed`, `not_library_url`): a plain error, logged with asset,
     account, provider and reason, reported as `STATE_ACTIONS`, so the
     conversation goes to ERROR and dean's errored sweep retries it. The one
     exception is `not_library_url`: no retry can heal a third-party URL, so
     it is reported as `MEDIA_NOT_IN_LIBRARY`, which dean does not retry and
     the error taxonomy counts as the study's error; its message tells the
     author to upload the file in the media tab.
3. The translator writes `{"id": ...}` or `{"link": ...}` (Messenger: the
   attachment id or URL).

| setting | where | value |
|---|---|---|
| `MEDIA_PROVIDERS` | message-worker and dashboard-server (one Helm value, `mediaProviders`) | see §6 |
| `MEDIA_HANDLE_MARGIN` | message-worker | default `1h` |

`MEDIA_HANDLE_USE` is retired: message-worker refuses to start if it is set.

## 5. Health signal

message-worker logs `media resolved by_url` (with `asset_id`,
`platform_account_id`, `provider`) whenever a library URL resolves to a link
send on a provider that uses handles. For Meta accounts it should sit near
zero; a rise means fan-out or the reconciler is not producing handles.
Third-party URLs and link-only providers do not log it. On a handle-only
provider the signal is `media miss on a handle-only provider` (an error line)
and conversations in ERROR with tag `STATE_ACTIONS`. Fan-out and
reconciler failures are warning lines in dashboard-server and in the CronJob's
logs.

## 6. Providers (Turn, 360dialog)

Platform is the channel; provider belongs to the account
(`credentials.details.provider`). `MEDIA_PROVIDERS` is one JSON value, read by
both services (dashboard-server `parseMediaProviders`, message-worker
`mediaconfig.go`); a provider missing from it keeps its default, and a bad
value stops either service at startup:

```json
{
  "meta":      {"modes": ["handle", "link"]},
  "turn":      {"modes": ["handle"], "handle_ttl": "30d"},
  "360dialog": {"modes": ["link"],   "handle_ttl": "30d"}
}
```

- `modes`: non-empty subset of `handle`, `link`. message-worker uses it to
  choose; dashboard-server keeps handles only for providers with `handle`.
- `handle_ttl`: dashboard-server only. A duration with a unit, or `none`.
  Absent: the platform's TTL (Messenger 90 days, WhatsApp 30 days), which is
  how Meta keeps two.
- These defaults are what staging and production ship. Turn is handle-only
  because Turn may not accept `link` (unprobed); 360dialog is link-only until
  a probe shows it accepts its own ids. Switching 360dialog to handles is a
  config change: the upload spec exists.

**A number that moves provider** keeps its `phone_number_id`. Its old handles
are not found by the worker (wrong provider); on Meta or 360dialog that means
link sends, on Turn it means ERROR until the reconciler, which ranks
`provider_changed` first and is started for the account as soon as the
credentials row is written, has re-uploaded. Each affected conversation needs
one dean retry.

**Known gap: `keepMoving` media on a handle-only provider.** When an image
field has `keepMoving: true`, replybot sends the image and the next question
as separate commands. If the image misses, its ERROR is overwritten when the
next question's send echo moves the conversation to QOUT, so dean never
retries it and the participant simply does not see the image. Only media that
is the conversation's last send before waiting (no `keepMoving`) gets the
ERROR → reconcile → retry path. There is deliberately no code fix yet; until
it hurts enough to build one, the rule for survey authors is: **on Turn
numbers, do not use `keepMoving: true` on media questions** (a not-yet-uploaded
image is skipped, not retried), and **run the one-account reconcile**
(`node scripts/media-reconcile.js --account <phone_number_id>` in
dashboard-server) **before a media survey goes live** on the number.
`documentation/questions.md` ("Image", "Video") says the same to authors.

Out of scope: third-party URLs on a handle-only provider (they always miss:
ERROR `MEDIA_NOT_IN_LIBRARY`, not retried) and assets owned by another researcher than the number's
owner.
