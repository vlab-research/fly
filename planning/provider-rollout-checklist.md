# Provider rollout checklist: Turn.io + 360dialog (VIR-124)

Deploy and UAT order for `feature/vir-124-turn-whatsapp`. Background:
`documentation/turn-whatsapp.md`, `documentation/360dialog-whatsapp.md`,
`documentation/360dialog-dashboard.md`, `documentation/media.md`. Repo rules:
everything through files and apply scripts (`CLAUDE.md`, "Everything Is
Infrastructure as Code").

## Hazards to keep in mind while running this

1. **Merging to `main` ships the dashboard client to production at once**
   (Netlify, `documentation/release-lineages.md`). The Accounts page gains a
   "WhatsApp through 360dialog" card whose form answers 404 until the new
   dashboard-server image is live, and 503 until the `provider-webhook`
   secret exists. Merge only when the production backend steps below are
   ready to follow the same day, or accept a dead button for that window.
2. **The values change and the image bump must land in one `helm upgrade`.**
   The branch deletes `MEDIA_HANDLE_USE` and adds `MEDIA_PROVIDERS`. Applied
   with the current message-worker image (v0.1.33), `MEDIA_HANDLE_USE` falls
   back to its default `false`: Meta media silently stops using handles and
   goes by link. The new image, in turn, refuses to start if
   `MEDIA_HANDLE_USE` is set.
3. **Migration 38 goes first.** message-worker filters `media_handle` on
   `provider`, dashboard-server writes it, and the `sql-exporter`
   `media_health` query reads it. Without the column, Meta media degrades to
   link sends, handle writes fail and the media-health metrics disappear.
4. **DNS before helm.** The hermes ingress gains a host. With no record,
   cert-manager keeps failing the HTTP-01 challenge for its certificate, and
   360dialog webhooks set by the connect form point at a name that does not
   resolve.

## 1. Staging (`vstag`)

**Status (2026-12-03): steps 1–7 done.** hermes v0.0.8, message-worker v0.1.34,
dashboard v0.0.87 (tags on 4f99dafc, PR #256), helm revision 138. Migration 38
VERIFY returned `meta | 3`. Smoke checks passed; the Meta survey check is left
to UAT (S5).

1. **DNS.** In the Netlify DNS zone for `vlab.digital`, add a CNAME from
   `staging.fly-providers` to `vlab-cluster.vlab.digital`
   (`documentation/staging.md` § DNS). Check it with `dig +short staging.fly-providers.vlab.digital`.
2. **Secret.** Copy `dashboard-server/.env-provider-webhook-example` to
   `.env-provider-webhook-staging` (gitignored), set
   `PROVIDER_WEBHOOK_TOKEN_KEY=$(openssl rand -hex 32)`, then run
   `bash devops/secrets.sh vstag provider-webhook dashboard-server/.env-provider-webhook-staging`.
   Use a different key from production's. `documentation/secrets.md`.
3. **Migration.** Run `bash devops/run-migration.sh vstag devops/migrations/38-media-handle-provider.sql`,
   then run the VERIFY query in the file. Expect one row, `meta | <n>`.
4. **Images.** Push release tags (`.github/workflows/release.yml`,
   `documentation/staging-tagging-and-deploy.md`) for `hermes`,
   `message-worker` and `dashboard` (the dashboard-server image, which the
   media reconciler CronJob also runs). Then bump `versionHermes`,
   `versionMessageWorker` and `versionDashboard` in
   `devops/values/staging.yaml`. The provider env, `MEDIA_PROVIDERS` and the
   ingress host are already in the file.
5. **Apply.** Render first with `helm template gbv vlab -f values/staging.yaml`,
   then run `helm upgrade gbv vlab -f values/staging.yaml -n vstag` from
   `devops/`. **Do not upgrade `sql-exporter` here.** It has one install, in
   `monitoring`, and its DSN points at the **vprod** database
   (`devops/sql-exporter/values.yaml`). Its `media_health` query reads
   `media_handle.provider`, so upgrading it before production has migration 38
   would break media-health metrics. It belongs to §3 step 6.
6. **Restart.** Run `kubectl rollout restart deployment/gbv-hermes deployment/gbv-dashboard deployment/gbv-message-worker -n vstag`,
   because pods do not reload secrets.
7. **Smoke checks** (read-only):
   - message-worker logs `registered WhatsApp client` with `providers`, and
     `media configured` with `media_providers=360dialog=link,meta=handle+link,turn=handle`;
     no crash loop.
   - `curl -s -o /dev/null -w '%{http_code}' -X POST https://staging.fly-providers.vlab.digital/turn/x`
     returns `401`. A `503` means hermes has no key, so recheck steps 2 and 6.
   - `https://staging.fly-providers.vlab.digital/webhooks` returns 404. That
     host serves only `/turn` and `/360dialog`.
   - The certificate `staging-fly-providers-cert` is `Ready`.
   - Existing Messenger and Meta WhatsApp test surveys still complete. The
     testrunner's cluster mode (`./dev.sh`) targets the dev kind cluster, not
     `vstag`, so on staging run a real test survey on a Meta number instead.

## 2. UAT on staging

Set-up: a real Turn number (with its journeys and automations off) and a
360dialog test number, both on test researcher accounts in `vstag`. A short
test survey covers text, a multiple-choice button, a list (more than three
choices), a webview/CTA, and one each of an image, video, audio and document
uploaded in the media tab, plus one third-party media URL.

### Connect

| # | step | pass when |
|---|---|---|
| C1 | Turn: `WHATSAPP_ACCESS_TOKEN=… bash devops/associate-whatsapp-number.sh --provider turn vstag <email> <account_id>` (try `--dry-run` first) | Row written; prints `https://staging.fly-providers.vlab.digital/turn/<id>/<token>` |
| C2 | Set that URL as the Turn webhook, subscription `whatsapp` | Turn reports delivery OK; hermes logs no 401/403 |
| C3 | 360dialog: dashboard, Accounts, "WhatsApp through 360dialog", paste key | "connected through 360dialog"; row has `details.provider = "360dialog"`; 360dialog Hub shows our webhook URL |
| C4 | `GET /credentials` in the browser network tab | No `access_token`/`token` in `facebook_page`/`whatsapp_business` rows; Accounts, Message Templates, Reloadly and Secrets pages still render |
| C5 | Media tab, after C1/C3 | Turn number gains `media_handle` rows with `provider = 'turn'` within minutes (one-account sync) |

### Conversation (run on both numbers)

| # | step | pass when |
|---|---|---|
| S1 | Start by CTWA ad / referral (Turn) and by `wa.me` text | Survey starts; first question arrives. **Confirm Turn forwards `referral` on the first CTWA message.** |
| S2 | Answer text, button, list, CTA | Each advances; `responses` rows stored; reaches END |
| S3 | Read receipts / failed status (send to a number that blocks us) | Status events arrive. A failed status blocks the participant with the Meta code, as on Meta |
| S4 | Idle into a timeout/follow-up | dean fires it through the provider |
| S5 | A conversation on a Meta number at the same time | Unaffected; no cross-account state |

### Needs live verification

These are the items that `planning/` and `documentation/` mark UNVERIFIED,
ASSUMPTION or "live probe". Record each answer in the source doc and change
the one config value or function it names.

| # | question | how | decides |
|---|---|---|---|
| U1 | Does Turn accept `link` on media messages? | Send an image by link via `/v1/messages` (curl with the Turn token) | `MEDIA_PROVIDERS.turn.modes`. If yes, add `"link"` |
| U2 | Turn `/v1/media`: multipart or raw? Response shape? Size limit? | Observe C5; upload a >16MB video | Turn upload spec row (`media.upload-specs.js`) |
| U3 | Do Turn uploads count against the per-number send quota? | Reconcile a library of 50 or more assets while sending | Reconciler pacing |
| U4 | Error for an unknown or expired media id, on Turn **and** 360dialog | Send a bogus id | Must become a plain error (ERROR, dean retries), never a stranded `FB`/BLOCKED code |
| U5 | Do Turn media ids outlive 30 days? | Re-send a 31-day-old id (calendar follow-up) | `turn.handle_ttl` |
| U6 | Does 360dialog accept media by `link`? Does it accept its own uploaded ids? | Send each media type both ways | `360dialog.modes` (currently `["link"]`) |
| U7 | Turn send body: is a missing `messaging_product` accepted? What is the error shape (`errors[]`)? | S2 plus a send to an invalid recipient | `buildTurnSendBody`, `parseSendResponse` |
| U8 | 360dialog: are Meta-side rejections (131047, 131026) Graph-shaped or `{"error":"<string>"}`? | Send a free-form message outside the 24h window; send to an invalid recipient | If flattened, they land BLOCKED with code 400, which dean does not retry: fix `parseSendResponse` |
| U9 | Does a 429 carry `Retry-After` (Turn and 360dialog)? | Burst above the limit (Turn: >60/min) | Retry wait; Turn-5 covers only the mock |
| U10 | 360dialog `GET /health_status?fields=id`: are the fields top-level, and is `id` the Meta `phone_number_id`? | C3 plus `get_whatsapp_health` | `parseIdentity` (`utils/d360/d360.core.js`) |
| U11 | Is `phone_number_id` unchanged when a number moves Meta → 360dialog or Turn? | Only if a move is planned | Provider-move runbook (`documentation/360dialog-whatsapp.md`) |
| U12 | 360dialog templates: does the create payload match Graph field for field? Is `GET /message_templates?name=` accepted? | Create, list and delete a template from the dashboard | `d360.core.js` |
| U13 | Does a Scale-tier 360dialog key's `address` differ from `D360_BASE_URL`? | Inspect the key response in the Hub | Per-number base URL |
| U14 | 360dialog webhook retry window: 7 days or about 24h? Is `messaging_account_id` never required? | 360dialog docs or support | Outage runbook |
| U15 | Does Turn's webhook settings page accept a custom header? | Turn UI | Switch from the path token to `X-Vlab-Webhook-Token` |
| U16 | 360dialog `insufficient_balance` | Only if a zero-balance test key is available | Logged at error level; the conversation goes to ERROR and dean retries |
| U17 | Media not in the library on Turn | Survey uses a third-party URL | ERROR with tag `MEDIA_NOT_IN_LIBRARY`, not retried |

UAT is signed off when C1–C5 and S1–S5 pass on both numbers and U1, U4, U6,
U7, U8 and U9 are answered, because those six decide send behaviour. The rest
can follow, recorded as open.

## 3. Production (`vprod`)

**Status (2026-12-04): steps 2–8 done; step 1 (DNS) is NOT done, and step 9
waits on it.** Deployed on the user's go-ahead, before UAT sign-off.

- Migration 38 applied before the helm upgrade. VERIFY: `meta | 207`; the
  column is `provider VARCHAR NOT NULL DEFAULT 'meta'`.
- hermes v0.0.8, message-worker v0.1.34, dashboard v0.0.87 (the staging tags),
  helm revision **705** (11:27:20 UTC). The same upgrade pruned the completed
  `gbv-messages-sentinel-prod-gate-1` Job, which PR #255 had disarmed in the
  file but not applied (its logs were already in
  `devops/backfill-logs/sentinel-vprod/`). The image change rolled all three
  deployments with the secret already present, so no separate restart was
  needed.
- `sql-exporter` revision **13** in `monitoring`, after the migration:
  `media_handles_desired 234`, `media_handles_missing 27`.
- Smoke: message-worker logs `registered WhatsApp client` with both providers
  and `media_providers=360dialog=link,meta=handle+link,turn=handle`. Through
  the ingress (curl `--resolve` to the cluster IP), POST `/turn/x` and
  `/360dialog/x` answer 401 and `/webhooks` answers 404.
- Live traffic, first ~12 min against the hour before (message-worker logs):
  Messenger only (no WhatsApp sends in either window), no `AccountError`,
  `provider_not_supported`, `credential_rejected` or handover errors, Meta
  media still sent by `attachment_id`, no restarts. Final failures on the
  running `recontact_button_restart` campaign (page 111108121363615) rose from
  about 6% to about 20%, all Graph 551/1893047 "Recipient Not Available". Not a
  regression: request bodies are the same shape, failing commands made the
  same ~15 budget-bound attempts, 70 of the 122 users who failed had already
  failed before the deploy, and none had succeeded before. The new failures
  per 10 minutes (about 50) match the earlier rate (about 40).
- **DNS gap.** `fly-providers.vlab.digital` has no record at the
  authoritative servers (NOERROR with no answer; only `staging.fly-providers`
  exists). So `fly-providers-cert` stays not Ready: cert-manager's HTTP-01
  self-check fails with `no such host` and keeps retrying. Add the CNAME from
  step 1, then check that the certificate goes Ready. Until then, do not
  connect a production Turn or 360dialog number, because the connect form
  would point its webhook at a name that does not resolve (hazard 4). Meta
  traffic does not use this host.

Do this only after UAT sign-off. Same order as staging:

1. **DNS.** Add a CNAME from `fly-providers` to `vlab-cluster.vlab.digital`.
2. **Secret.** Create `.env-provider-webhook-production` with a **new** key,
   then run `bash devops/secrets.sh vprod provider-webhook dashboard-server/.env-provider-webhook-production`.
3. **Migration.** Run `bash devops/run-migration.sh vprod devops/migrations/38-media-handle-provider.sql`
   and the VERIFY query. It is additive: a `NOT NULL DEFAULT 'meta'` column,
   with no key change.
4. **Merge** the branch to `main`. This deploys the frontend (hazard 1). The
   merge-tree is clean against `origin/main` as of this writing.
5. **Images and values.** In `devops/values/production.yaml`, bump
   `versionHermes`, `versionMessageWorker` and `versionDashboard` to the
   UAT-tested tags **in the same commit** as the provider values (hazard 2).
   If UAT changed `mediaProviders`, carry that change over too.
6. **Apply.** Run `helm template` to check, then
   `helm upgrade gbv vlab -f values/production.yaml -n vprod`, then
   `helm upgrade --install sql-exporter devops/sql-exporter -n monitoring`.
   This is the only place it runs: the exporter reads vprod's database, so it
   must come after step 3's migration.
7. **Restart.** Run `kubectl rollout restart deployment/gbv-hermes deployment/gbv-dashboard deployment/gbv-message-worker -n vprod`.
8. Run the smoke checks from 1.7 against `fly-providers.vlab.digital`.
9. Connect the production Turn and 360dialog numbers (C1–C3), then run one
   full survey on each before any study traffic. Ask Turn to raise the
   number's limit (no values change: 429s are retried with jittered backoff).

## 4. Watch after the production deploy (first 24h)

Logs are in Loki (`devops/LOGGING.md`):

- message-worker errors: `media miss on a handle-only provider`,
  `account cannot send` (AccountError, error level), `no WhatsApp send path
  for provider`, `unknown messaging provider`, or `MEDIA_PROVIDERS`
  startup errors.
- message-worker info: the `media resolved by_url` rate for Meta should stay
  at its pre-deploy level. A jump means the `provider` filter is missing
  handles, so recheck migration 38.
- hermes: `[ERR] ... webhook` lines; the rate of 401/403/503 on `/turn` and
  `/360dialog`; `[DROP]` lines.
- dashboard-server: `[media/sync] reconcile for account … failed`; 360dialog
  connect 5xx.
- Metrics and alerts: `media_handles_missing`/`media_handles_desired`
  (MediaHandleFanoutGap; a number that moved provider counts as missing
  until it is re-uploaded), `ProviderErrors`, and the study-health error
  tags `MEDIA_NOT_IN_LIBRARY` and `STATE_ACTIONS` per page. On Meta pages the
  ERROR and BLOCKED counts should be unchanged against the previous week.
- Meta regression signal: Messenger and Meta WhatsApp send-error rates and the
  media sent-by-id ratio, compared with the 24h before the deploy.

## 5. Rollback

- **One provider misbehaving.** If the problem is media, set its
  `mediaProviders` modes to `["link"]`, then run `helm upgrade` and restart
  message-worker and dashboard. If it is sends, pause the studies on its
  numbers, or move the numbers with `associate-whatsapp-number.sh --update
  --provider meta` (runbook: `documentation/360dialog-whatsapp.md`, "Moving a
  live number"). Meta numbers are untouched either way.
- **Whole release.** Revert the image tags **and** restore
  `MEDIA_HANDLE_USE: "true"` while removing `MEDIA_PROVIDERS` in
  `devops/values/<env>.yaml`, in one commit. Each image refuses or ignores the
  other's switch, so a partial revert either crash-loops message-worker or
  turns Meta handles off. Then run `helm upgrade` and restart.
- **Migration 38 stays.** The old images ignore the column, and the default
  keeps old writers correct. Do not drop it.
- **Frontend.** Revert the merge on `main` (Netlify redeploys), or leave it:
  with the old backend the 360dialog card only answers 404.
- **Webhooks.** Rotating `PROVIDER_WEBHOOK_TOKEN_KEY` cuts off every partner
  webhook at once (the kill switch). Afterwards re-submit the 360dialog keys
  and rerun the associate script for Turn.
