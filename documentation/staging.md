# Staging Environment

## Overview

The staging environment runs in the `vstag` Kubernetes namespace on the same GKE cluster as production (`vprod`). It uses the same Helm chart (`devops/vlab`) with `devops/values/staging.yaml` as the values override.

**Branch:** since 2026-07-25 the `staging` branch is the integration branch — feature branches merge into it, and it is what staging runs. Pushing it rebuilds the staging Netlify sites immediately; backend services deploy separately via image tags in `devops/values/staging.yaml`. See `documentation/release-lineages.md` for the full branch → environment mapping and why production is a separate lineage.

## URLs

| Service | Staging URL | Production URL |
|---------|-------------|----------------|
| Frontend (Netlify) | `staging--vlab-research.netlify.app` | `fly.vlab.digital` |
| Dashboard API (K8s) | `staging.fly-dashboard-api.vlab.digital` | `fly-dashboard-api.vlab.digital` |
| Botserver (K8s) | `staging.fly-botserver.vlab.digital` | `fly-botserver.vlab.digital` |
| Partner-provider webhooks (hermes, `/turn` and `/360dialog` only) | `staging.fly-providers.vlab.digital` | `fly-providers.vlab.digital` |
| Moviehouse (Netlify) | `staging--virtuallab-videos.netlify.app` | `virtuallab-videos.netlify.app` |
| Linksniffer (K8s) | `staging.links.vlab.digital` | `links.vlab.digital` |

On staging, the `staging.fly-botserver.vlab.digital` host is served by **hermes** (the Rust
ingester), which fully replaces botserver in the `vstag` namespace but keeps the same public
host and the internal `/synthetic` endpoint. See `devops/values/staging.yaml` (`botserver.enabled: false`, `hermes.enabled: true`).

### DNS

All staging DNS records are CNAMEs to `vlab-cluster.vlab.digital` (the GKE ingress IP), managed in the Netlify DNS zone for `vlab.digital`. The frontend uses Netlify's auto-generated branch deploy URL (`staging--vlab-research.netlify.app`) because the Netlify account is on the Starter plan, which doesn't support branch subdomains.

### Netlify

- **Site**: `vlab-research` (ID: `57803b4c-bd0a-4650-985e-e24f8c496bb0`)
- **Production branch**: `main` → `fly.vlab.digital`
- **Staging branch**: `staging` → `staging--vlab-research.netlify.app`
- **Build config**: base `dashboard-client/`, command `npm run build`, publish `dashboard-client/build/`

### Moviehouse (video WebView)

Moviehouse (`moviehouse/`) is the Vimeo-in-Messenger-WebView player. It POSTs video
interaction events to the botserver `/synthetic` endpoint. It is a **separate Netlify site**
from the dashboard, but builds from the same `fly` repo.

- **Site**: `virtuallab-videos` (ID: `40af3fe3-4d9c-4bb2-aaa8-e4f6d3c373fc`)
- **Repo**: `vlab-research/fly`, base `moviehouse/`, command `npm start` (gulp templates
  `netlify.toml` env → `dist/`), publish `dist/`
- **Production branch**: `main` → `virtuallab-videos.netlify.app`
- **Staging branch**: `staging` → `staging--virtuallab-videos.netlify.app`
- **Per-context config**: `moviehouse/netlify.toml` sets `SERVER_URL` and `APP_ID` per context.
  Staging → `https://staging.fly-botserver.vlab.digital/video-events` + Facebook test app
  `790352681363186`. Production → `https://fly-botserver.vlab.digital/video-events` + app
  `699455733740842`.

**Enabling staging (gotcha):** the `[context.staging.environment]` block in `netlify.toml`
only takes effect if the site's **branch deploys include `staging`**. This is the
`build_settings.allowed_branches` field, which must be `["main", "staging"]` (it was
`["main"]` by default). The `netlify api updateSite` CLI wrapper silently drops nested
build-settings payloads — set it with a raw PATCH instead:

```bash
curl -s -X PATCH "https://api.netlify.com/api/v1/sites/40af3fe3-4d9c-4bb2-aaa8-e4f6d3c373fc" \
  -H "Authorization: Bearer $NETLIFY_TOKEN" -H "Content-Type: application/json" \
  -d '{"build_settings":{"allowed_branches":["main","staging"]}}'
```

**Note:** the site rebuilds on *every* push/PR to the `fly` repo (no build filter). When
`dist/` is unchanged, Netlify marks the build `error` with `Canceled build due to no content
change` — this is benign, not a real failure.

**Follow-up for full WebView auth:** `MessengerExtensions.getContext` (the `?useExtensions=true`
path) requires `staging--virtuallab-videos.netlify.app` to be whitelisted in the staging
Facebook test app's Messenger domains. Direct mode (`?userId=`) bypasses this.

## Auth0

Staging uses a **separate Auth0 tenant** from production:

| | Staging | Production |
|---|---------|-----------|
| Tenant | `virtuallab-staging.auth0.com` | `nandan.auth0.com` |
| SPA Client ID | `St54iAeLTaIn2OQBNnV9vshbH7art6eu` | `xgbYS1u1SevxmMmK8IuN9sugp6GH6qHf` |

### Auth0 SPA app settings (staging)

| Setting | Value |
|---------|-------|
| Application Login URI | `https://staging--vlab-research.netlify.app` |
| Allowed Callback URLs | `https://staging--vlab-research.netlify.app/auth` |
| Allowed Web Origins | `https://staging--vlab-research.netlify.app` |
| Allowed Logout URLs | `https://staging--vlab-research.netlify.app` |
| Allowed Origins (CORS) | `https://staging--vlab-research.netlify.app` |

### Server-to-server JWT (HS256)

The `AUTH0_DASHBOARD_SECRET` is **not from Auth0** — it's a homegrown HS256 shared secret used for internal service JWT signing (researcher API keys were HS256 JWTs until the v2 cutover; they are opaque `fly_` keys verified against the `api_keys` table now). Despite the `AUTH0_` prefix, this has been homegrown since June 2020 (commit `b179756`). Staging uses its own random secret.

## Kubernetes Secrets

### `gbv-bot-envs` (staging)

Created from `replybot/.env-staging` via:
```bash
cd devops && bash accounts.sh vstag ../replybot/.env-staging
```

Contains 13 keys:
- `VERIFY_TOKEN` — Facebook webhook verification
- `FACEBOOK_APP_ID` / `FACEBOOK_APP_SECRET` — Facebook test app credentials
- `AUTH0_HOST` / `AUTH0_CLIENT_ID` — staging Auth0 tenant
- `AUTH0_DASHBOARD_SECRET` / `AUTH0_DASHBOARD_CLIENT_ID` / `AUTH0_DASHBOARD_ID` — homegrown HS256 config
- `TYPEFORM_CLIENT_ID` / `TYPEFORM_CLIENT_SECRET` / `TYPEFORM_KEY` — Typeform OAuth (shared with prod)
- `RELOADLY_ID` / `RELOADLY_SECRET` — Reloadly API (shared with prod)

### `exporter` (staging)

Source of truth is `exporter/.env-staging` (gitignored). Apply with:
```bash
cd devops && bash secrets.sh vstag exporter ../exporter/.env-staging
kubectl rollout restart deployment/gbv-exporter -n vstag
```

Contains:
- `DATABASE_URL`, `STORAGE_BACKEND`, `S3_ACCESS_KEY`, `S3_BUCKET_NAME`, `S3_HOST`, `S3_SECRET_KEY`, `S3_SSL_ENABLED`

`DATABASE_URL` **must** use the `postgres://` scheme — `cockroachdb://` is
rejected by libpq/psycopg. See `documentation/secrets.md`.

This secret was hand-created before the IaC convention and drifted: it carried a
`cockroachdb://` DSN, which broke every exporter worker in `vstag`.

Kafka config (`KAFKA_BROKERS`, `KAFKA_TOPIC`, `KAFKA_GROUP_ID`) is set in `staging.yaml` `exporter.env` block, not the secret.

### `gbv-redis` (staging)

Contains `redis-password`.

## Facebook Test App

- **App ID**: `790352681363186` (https://developers.facebook.com/apps/790352681363186/webhooks/)
- **Webhook Callback URL**: `https://staging.fly-botserver.vlab.digital/webhooks`
- **Verify Token**: `heirloom hammock kickstarter selfies`
- **Valid OAuth Redirect URIs**: `https://staging--vlab-research.netlify.app`

Page access tokens are **not env vars** — they're stored per-page in the `credentials` table after a researcher connects their Facebook Page through the dashboard OAuth flow.

## Typeform

Single shared OAuth client across all environments. Only the redirect URL differs:
- **Staging redirect**: `https://staging--vlab-research.netlify.app/surveys/auth`
- **Production redirect**: `https://fly.vlab.digital/surveys/auth`

## Deploying

```bash
# Apply K8s secret (idempotent)
cd devops && bash accounts.sh vstag ../replybot/.env-staging

# Helm upgrade
cd devops && helm upgrade gbv vlab -f values/staging.yaml -n vstag

# Restart pods to pick up secret changes
kubectl rollout restart deployment/gbv-replybot deployment/gbv-botserver deployment/gbv-dashboard deployment/gbv-dinersclub -n vstag
```

The frontend deploys automatically via Netlify's Git integration on push to the `staging` branch.

## Known Issues

- **`checkSession` fails**: Auth0's silent renewal uses a hidden iframe, which fails with `login_required` when third-party cookies are blocked (default in modern browsers). Workaround: tokens are persisted in `sessionStorage` and restored on page reload. The return URL is saved before redirecting to login so OAuth flows (e.g. Typeform) survive the re-login.
- **Graph API version mismatch**: `netlify.toml` uses `REACT_APP_FACEBOOK_GRAPH_VERSION=25.0` (browser SDK), `staging.yaml` uses `FACEBOOK_GRAPH_URL=https://graph.facebook.com/v25.0` (server-side). Both are v25.0 now but the browser and server use different mechanisms.

## Deploy from the `staging` branch — never from `main` or a feature branch

`devops/values/staging.yaml` is maintained on the **`staging` branch**. It is the
only copy that reflects what is deployed. `main` carries a stale copy (it lagged
by 4–8 patch versions as of 2026-07-26), and any feature branch cut from `main`
inherits that staleness.

Deploying staging from the wrong branch **silently reverts live config**. The
stale copy on `main` was missing, among other things:

- `dashboard.ALERTMANAGER_URL` — turns the `/platform/notices` proxy off
- `hermes.FB_APP_SECRET` (mapped from `gbv-bot-envs/FACEBOOK_APP_SECRET`) —
  disables X-Hub-Signature-256 enforcement on `POST /webhooks` and `/whatsapp`
- `ghcr.io/vlab-research/*` repository overrides for exodus and formcentral
  (chart default is Docker Hub `vlabresearch/*`, but CI publishes to GHCR)

plus seven older image pins. None of this shows up in a version-anchor
comparison, which is why an image-only diff is not a sufficient check.

Always work in a worktree on `staging`:

```bash
git worktree add ../fly-staging staging
cd ../fly-staging/devops
helm upgrade gbv vlab -f values/staging.yaml -n vstag
```

**Always run a full `helm upgrade`.** Never make surgical `kubectl` edits to live
resources — they are invisible to the repo and reverted by the next deploy.

### Verify before applying

Diff the whole rendered manifest against what is live, not just images:

```bash
helm upgrade gbv vlab -f values/staging.yaml -n vstag --dry-run=server > /tmp/new.yaml
helm get manifest gbv -n vstag > /tmp/cur.yaml
diff /tmp/cur.yaml /tmp/new.yaml
```

Use `--dry-run=server`, not plain `--dry-run`: the plain form skips cluster
`lookup`, so the Redis chart renders a **freshly generated `redis-password`** and
the diff falsely appears to rotate the Redis credential. Under
`--dry-run=server` the existing password is looked up and preserved.

Expect two categories of benign noise: Helm hook resources (test pod, init job)
appear only in the dry-run, and `checksum/secret` pod annotations change whenever
a referenced secret changed.

## Current Versions

Recorded 2026-12-06, sourced from `devops/values/staging.yaml` **on the
`staging` branch** and reconciled with the live release (`helm get values gbv
-n vstag`); the previous recording (2026-07-26, revision 70) had drifted badly
because values were meanwhile maintained in main's copy. Update this table
when versions change.

| Service | Staging Version | Notes |
|---------|----------------|-------|
| replybot | v0.0.232 | |
| message-worker | v0.1.34 | |
| dashboard | v0.0.89 | API keys v2 (`feature/credentials-phase0`, PR #284); requires migration 46 |
| botserver | v0.0.12 | Disabled in `vstag` — hermes serves the host |
| hermes | v0.0.9 | |
| exodus | v0.2.10 | |
| dean | v0.0.50 | |
| dinersclub | v0.0.56 | |
| formcentral | v0.0.15 | |
| exporter | v0.8.3 | |
| scribble | v0.0.36 | |
| linksniffer | v0.0.9 | |
| media-proxy | v0.0.1 | |
