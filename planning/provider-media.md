# Outbound media across messaging providers: design (2026-12-02)

Status: **DESIGN AGREED in outline with Nandan, 2026-12-02. Phases 1–6 BUILT
2026-12-03 on `feature/vir-124-turn-whatsapp`; phase 0 (the live probe) not
done.** Build record and deviations: `planning/provider-media-build.md`. Feature
doc: `documentation/media.md`.
Replaces `planning/turn-integration.md` §5a (on `feature/vir-124-turn-whatsapp`,
marked "NOT agreed") and phase 7 of `planning/360dialog-integration.md`.
Architecture context: `planning/provider-scaling.md` (providers live only at
the edges). Original media design: `planning/media-abstraction.md`.

## 1. The design in one paragraph

Media is an asset in our library, with a stable public URL we serve.
dashboard-server pre-uploads each asset through each number's own provider and
stores the returned id as a **handle**, recording which provider issued it.
message-worker looks up the handle for the number's current provider and sends
by it whenever a usable one exists. When none does (a **miss**), it does what
that provider's configuration says: send by link, or fail. A failure is a plain error, so the conversation goes to ERROR and dean
retries it while the reconciler creates the handle. Nothing outside
dashboard-server and message-worker knows any of this.

## 2. Per-provider media configuration

Replaces the namespace-wide `MEDIA_HANDLE_USE` boolean (currently `"true"` in
staging and production; it was the rollout switch for the handle layer).

| setting | meaning | Meta | 360dialog | Turn |
|---|---|---|---|---|
| `modes` | which ways we send: `handle`, `link`, or both | both | both | `handle` (add `link` if the live probe shows Turn accepts it) |
| `handle_ttl` | how long a handle lives before the reconciler refreshes it | 30 days | 30 days | 30 days until the probe (U5) shows Turn ids last longer |

- **`handle` + `link`**: use a usable handle; on a miss, send by link.
- **`handle` only**: use a usable handle; on a miss, fail (section 4).
- **`link` only**: never look up handles. This is the per-provider rollback
  switch that `MEDIA_HANDLE_USE=false` was for the whole namespace.

The two settings belong to different edges, so they need not share a home:

- **`handle_ttl` is dashboard-server's alone.** The uploader writes
  `expires_at = uploaded_at + handle_ttl` on the handle row
  (`media.platform-upload.js`), and the reconciler refreshes from it.
  message-worker never knows a TTL: it reads `expires_at` from the row
  (`mediastore.go`) and treats a handle as unusable inside
  `MEDIA_HANDLE_MARGIN` (1 hour) of it. A NULL `expires_at` already means
  "never expires" to the worker (`mediaresolve.Resolve`), so a provider with no
  TTL needs no worker change. `expires_at` on the row is the whole contract
  between the two.
- **`modes` is mostly message-worker's** (what to do on a miss).
  dashboard-server only needs to know whether a provider uses handles at all,
  so it does not upload for a `link`-only provider.

## 3. message-worker: what it does

Per media send, message-worker:

1. gets the number's provider from `GetAccount` (cached; the worker already
   reads that row for the token). Today it resolves media before it knows the
   provider, so this moves first;
2. if the provider's `modes` include `handle` and the URL is a library URL
   (`/a/<uuid>`), **looks up the handle for that provider**:
   `media_handle WHERE asset_id = $1 AND account_id = $2 AND provider = $3`;
3. sends by that handle if the row has an id and is not within
   `MEDIA_HANDLE_MARGIN` of its `expires_at` (unchanged from today);
4. otherwise it is a **miss**, and the provider's `modes` decide: send by link,
   or fail (section 4).

That is the whole worker change: the provider before the lookup, the provider
in the lookup, and the per-provider `modes`.

Looking up the handle *for that provider* is what keeps a number that moves
provider (and keeps its `phone_number_id`) from sending the old provider's
ids, which would still look fresh for up to 30 days. A handle from another
provider simply is not found, so it is an ordinary miss. Schema:

- add `provider` to `media_handle` as a column, backfilled to `meta` (every
  existing row came from a Graph upload);
- the primary key stays `(asset_id, account_id)`, so one row per asset and
  number: the new provider's upload overwrites the old row through the
  existing upsert, and stale rows do not pile up;
- the provider value must be spelled the same on both sides, or every lookup
  misses: absent or `''` means `meta`, an unknown value is an error. Go has
  `ParseProvider`; dashboard-server gets the same function, tested against
  shared fixtures.

`ErrTurnMediaHandle` is deleted: the provider in the lookup covers it for
every provider.

## 4. What "fail" means

On a provider without `link`, a miss must:

- be a **plain error**, not a `PlatformError`, so replybot tags it
  `STATE_ACTIONS` → ERROR and dean retries it. A `FB`-tagged code would strand
  the conversation in BLOCKED (`planning/provider-scaling.md`, "Edge contract:
  errors");
- be **loud**: log the asset, the account and the reason. A run of these on
  one number should trip the per-account error alert (also in
  `provider-scaling.md`).

The miss resolves itself: the reconciler creates the handle and dean's next
retry sends by it.

## 5. Creating handles (dashboard-server)

- **Uploader per provider.** The upload spec table in
  `media.platform-upload.js` is keyed by `(platform, provider)`, with a row
  each for Meta, 360dialog and Turn. Builders are pure (request description in,
  `{url, headers, body}` out). Auth: query `access_token` for Meta,
  `D360-API-KEY` for 360dialog, `Authorization: Bearer` for Turn. A provider
  with no spec is refused and logged, **never sent to Graph**.
- Token is read as `details.access_token ?? details.token`, the same as
  message-worker.
- **Three triggers:**
  1. an asset is created: upload to every number the owner has (existing
     fan-out);
  2. **a number is connected or moves provider: reconcile that one account
     straight away**, not on the hourly run. This matters most for
     `handle`-only providers, where every miss is a failed send;
  3. the hourly reconciler refreshes handles near their provider's
     `handle_ttl`, and treats a handle from a provider other than the number's
     as missing, ranked first (a new reason, `provider_changed`).
- Providers with `handle_ttl: none` need `endOfLife` in `media.core.js` to
  allow a handle with no expiry; today a NULL expiry still expires at upload
  time plus the platform TTL.
- Upload rate: 360dialog allows 25 uploads/s per number. Whether Turn uploads
  share Turn's 60 calls/min send quota is unknown; pace Turn uploads until the
  probe answers it.

## 6. Moving a number to another provider

Rare, and acceptable to be manual. Runbook steps (to add to the 360dialog
cutover runbook):

1. update the credentials row's `details` (provider and key);
2. nothing to delete: the old provider's handles are no longer found, and the
   new provider's uploads overwrite them;
3. run the reconcile for the account and wait for it (automatic when the row is
   written through the dashboard API; after a hand edit, run
   `node scripts/media-reconcile.js --account <phone_number_id>` from the
   dashboard image);
4. then switch Meta's conversation routing to the new provider.

## 7. Out of scope, deliberately

- **Third-party URLs.** Stop promoting them in documentation; the media
  library is the supported path. On a `handle`-only provider they always fail,
  which a researcher sees when testing the survey.
- **Media owned by another researcher than the number's owner.** Handles are
  only created for the asset owner's numbers, so this always misses. Same
  reasoning: it shows up in testing.
- **Known gap in "shows up in testing":** surveys resolve on all of a
  researcher's numbers, so a researcher who tests on a Meta number and runs the
  study on a Turn number sees media work in testing and fail live. Accepted for
  now; revisit if it happens.

## 8. Live probe (do before building the Turn parts)

On the Turn number and a 360dialog test number, send one image, video, audio
and document each by link and by uploaded id, plus a bogus id, and record:

- U1. Does Turn accept `link` on media messages? (Sets Turn's `modes`.)
- U2. Turn `/v1/media`: raw bytes or multipart, response shape, size limit.
- U3. Do Turn uploads count against the per-number send quota?
- U4. What error comes back for an unknown or expired id, on Turn and
  360dialog? It must map to a plain error, never a stranded `FB` code.
- U5. Do Turn ids really outlive 30 days? (Sets Turn's `handle_ttl`.)

## 9. Build phases

| # | what | size |
|---|---|---|
| 0 | live probe (section 8) — **not done** | ~1 day |
| 1 | **done** migration: `media_handle.provider`, backfilled to `meta` | S |
| 2 | **done** per-provider media configuration, read by both edges; retire `MEDIA_HANDLE_USE` | S |
| 3 | **done** dashboard-server: uploader per provider, token fallback, per-provider TTL (including none), `provider_changed`, reconcile on connect/move | M |
| 4 | **done** message-worker: provider before resolve, provider in the handle lookup, `modes`, miss on `handle`-only → plain error; delete `ErrTurnMediaHandle` | S |
| 5 | **done** facebot: Turn `/v1/media` recording what it receives, 360dialog `POST /media`, upload faults; e2e for each provider, a provider move, and a `handle`-only miss → ERROR → reconcile → retry succeeds | M |
| 6 | **done** docs: write `documentation/media.md` (proposed in `media-abstraction.md`, never written); update message-worker and dashboard-server READMEs and the provider docs; remove third-party URL guidance | S |

About 1.5–2 weeks after the probe.

## 10. Decisions

- 2026-12-03: `modes` lives in one block of the Helm values file, passed to
  both dashboard-server and message-worker as the same env var (a YAML anchor
  keeps it one copy).
- 2026-12-03: Turn `handle_ttl` is 30 days, like the others, until the probe
  (U5) says otherwise. Revisit then; it is a dashboard-server setting only.
