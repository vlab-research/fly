# Media

> How a file a researcher uploads becomes an image, video, audio or document
> in a participant's chat: where the bytes live, how we cache each platform's
> media id, and how message-worker decides between sending by id and by link.
>
> **Components:** `dashboard-server` (upload, asset table, handle fan-out, the
> hourly reconciler), MinIO (`media` bucket), `media-proxy` (the public read
> path), `message-worker` (resolution and send).
>
> **Related:** `dashboard-server/README.md` § media, `message-worker/README.md`
> § "Media handle layer", `media-proxy/README.md`, `documentation/turn-whatsapp.md`.
> Design and rationale: `planning/media-abstraction.md`. Providers (agreed, not
> built): `planning/provider-media.md`.

---

## 1. The one invariant

Every asset has a public URL we serve. A **handle** (a platform's own media id
for that asset) is an optimisation that spares the platform a fetch. Any send
without a usable handle goes by URL, so the whole handle layer can be empty,
stale or unreachable and messages still send.

## 2. The media library

| step | where | what happens |
|---|---|---|
| upload | dashboard media tab → `POST` to `api/media` (`media.controller.js`, `media.service.js`) | type and size validated in `media.core.js` (`MEDIA_TYPE_LIMITS`); SHA-256 used to return an existing asset for the same researcher and bytes |
| store | MinIO bucket `media`, key `a/<uuid>` | bytes are written with server-set `Content-Type` / `Content-Disposition` metadata |
| record | `chatroach.media_asset` (migration 24) | one row per asset, owned by the researcher (`userid`); the UUID is the identity |
| URL | `{MEDIA_PUBLIC_BASE}/a/<uuid>/<filename>` | the filename segment is cosmetic; the URL never changes |
| serve | `media-proxy` | stateless, no database; reads `a/<uuid>` from the private bucket with a read-only key and serves it with immutable cache headers |

The researcher pastes the URL into a question (`documentation/questions.md`).
Third-party URLs also work: they are always sent by link (§4).

## 3. Handles

### What a handle is

A row in `chatroach.media_handle`, primary key `(asset_id, account_id)`:
`account_id` is `credentials.key` (a page id or `phone_number_id`), globally
unique across messaging entities. The row holds `platform_media_id` (NULL =
known dead), `uploaded_at`, `expires_at`, and a descriptive `platform`. There
is no provider column: a handle does not record which provider issued it.

### Creating them: fan-out on upload

After the upload response, `fanOutHandles` (`media.service.js`) uploads the
bytes to every messaging account the owner has (`credentials` entities
`facebook_page` and `whatsapp_business`) through `media.platform-upload.js`:

| platform | Graph endpoint | id field | TTL |
|---|---|---|---|
| Messenger | `POST /me/message_attachments` | `attachment_id` | 90 days |
| WhatsApp | `POST /{phone_number_id}/media` | `id` | 30 days |

The token is `details.access_token`; the call always goes to Graph. Each
success upserts a handle with `expires_at = uploaded_at + TTL`. Each failure is
one warning line; nothing is retried here.

### Keeping them fresh: the reconciler

An hourly CronJob from the dashboard image (`scripts/media-reconcile.js`,
`devops/vlab/templates/media-reconciler-cronjob.yaml`, schedule `17 * * * *`)
compares desired state (every asset × every account of its owner) with the
handle rows, and acts:

| reason | meaning | action |
|---|---|---|
| `expiring` | handle works, but its end of life is within the refresh margin (`MEDIA_RECONCILE_REFRESH_MARGIN`, 72 h) | refresh |
| `dead` | `platform_media_id` is NULL | refresh |
| `missing` | no row | create |
| prune | the owner no longer has the account | delete the row |

- Uploads are ordered by that urgency, then soonest death first, and bounded
  per run by `MEDIA_RECONCILE_MAX_ACTIONS` (200; staging 20) and
  `MEDIA_RECONCILE_MAX_BYTES` (512 MiB; staging 128 MiB). Deferred work is
  named in the log and picked up next tick.
- End of life is `expires_at`, or, when that is NULL, `uploaded_at` plus the
  platform TTL (`endOfLife` in `media.core.js`). A handle cannot be marked as
  never expiring for a platform that has a TTL.
- Failures are logged one line per asset and account, and the run still exits
  0. There is no error-driven invalidation: age is the only mechanism.

## 4. The send path

1. replybot turns a media question into a `media` message carrying the URL as
   written in the survey; it does not resolve anything.
2. message-worker, in `Worker.resolveMedia` (`worker.go`), once per message,
   before the platform switch:
   - a legacy Messenger `media_attachment_id` is sent as is;
   - otherwise the default is **send by URL**;
   - if `MEDIA_HANDLE_USE` is true and the URL parses as `/a/<uuid>`
     (`mediaresolve.ParseAssetID`), it looks up the handle by
     `(asset_id, account_id)`; a lookup error is logged and treated as a miss;
   - `mediaresolve.Resolve` sends by id only when the row has an id and its
     `expires_at` is not within `MEDIA_HANDLE_MARGIN` (default 1 h) of now. A
     NULL `expires_at` counts as not expiring here.
3. The translator writes `{"id": ...}` or `{"link": ...}` (Messenger: the
   attachment id or URL).

The fallback to URL is unconditional, and resolution happens before the worker
knows the account's provider.

| setting | where | value |
|---|---|---|
| `MEDIA_HANDLE_USE` | message-worker | code default `false`; `"true"` in staging and production |
| `MEDIA_HANDLE_MARGIN` | message-worker | default `1h` |

## 5. Health signal

message-worker logs `media resolved by_url` (with `asset_id` and
`platform_account_id`) whenever a library URL resolves to a link send. For
Meta accounts it should sit near zero; a rise means fan-out or the reconciler
is not producing handles. Third-party URLs do not log it. Fan-out and
reconciler failures are warning lines in dashboard-server and in the CronJob's
logs.

## 6. Providers (Turn, 360dialog)

**Today.** Nothing in the media path reads `details.provider`. For a Turn
account, fan-out and the reconciler post to Graph with the Turn token, which
fails, so no handle is written and every media send goes by link; each upload
and each reconciler run logs a failure for each asset on that account, and the
reconciler's `missing` actions for it count against the per-run cap every
hour. If a Meta handle exists under the same `account_id` (a number that moved
from the Cloud API), the worker hands that id to the Turn path, which refuses it
with `ErrTurnMediaHandle` and the conversation goes to ERROR
(`documentation/turn-whatsapp.md`). 360dialog is not built.

**Agreed, not built: `planning/provider-media.md`.** Handles record the
provider that issued them; dashboard-server uploads through each number's own
provider; the worker looks up the handle for the number's current provider;
per-provider `modes` (`handle`, `link`) and `handle_ttl` replace
`MEDIA_HANDLE_USE`; a miss on a handle-only provider is a plain error that
dean retries while the reconciler uploads. Update this document when that
lands.
