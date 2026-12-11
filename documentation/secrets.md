# Secrets & Environment Configuration

> **This model is being replaced.** A key kept exactly as this page describes, in a
> gitignored `.env` file, was copied by an agent into a planning document, committed
> to this public repository, and used to buy $2,959.51 of gift cards: see
> [`incidents/2026-12-04-dingconnect-key-leak.md`](incidents/2026-12-04-dingconnect-key-leak.md).
> Until the replacement lands, never paste a value from an `.env` file into any other
> file, and expect every commit to be scanned (`.gitleaks.toml`).

All Kubernetes secrets are derived from **gitignored `.env` files** in the repo.
The `.env` file is the source of truth; the cluster secret is a build artifact of
it. Nothing is ever edited directly in the cluster.

## The rule

> **Never `kubectl patch` / `kubectl edit` a secret.**
> Edit the `.env` file, re-run the apply script, restart the pods.

An in-cluster edit is invisible to the repo, unreviewable in a diff, and silently
reverted the next time anyone runs the apply script. Drift between the `.env`
file and the live secret is how a value ends up wrong in one environment and
right in another with no record of why.

## Where the files live

Env files sit next to the app they configure, suffixed by environment:

| File | Feeds secret | Namespace |
|---|---|---|
| `replybot/.env` | `gbv-bot-envs` | local / dev |
| `replybot/.env-staging` | `gbv-bot-envs` | `vstag` |
| `replybot/.env-production` | `gbv-bot-envs` | `vprod` |
| `exporter/.env` | — (local dev only) | local |
| `exporter/.env-staging` | `exporter` | `vstag` |
| `dashboard-server/.env-media-production` | `dashboard-media` | `vprod` |
| `dashboard-server/.env-media-staging` | `dashboard-media` | `vstag` |
| `dashboard-server/.env-provider-webhook-production` | `provider-webhook` (optional; read by dashboard-server and hermes) | `vprod` |
| `dashboard-server/.env-provider-webhook-staging` | `provider-webhook` (optional; read by dashboard-server and hermes) | `vstag` |
| `media-proxy/.env-media-production` | `media-proxy` | `vprod` |
| `media-proxy/.env-media-staging` | `media-proxy` | `vstag` |
| `devops/backup/.env-media-mirror` | `minio-media-mirror` | `minio` |

Each app's `.gitignore` ignores `.env` and `.env-*`, with `!.env-example`
re-included. **`.env-example` is the committed template** — it carries every key
with placeholder values and any gotchas worth recording, and should be updated
whenever a key is added or removed. (`devops/.gitignore` re-includes
`.env-*-example` instead, because its templates are named per-secret.)

## Scoped service accounts for object storage

Storage credentials are **never** the MinIO root credential, and never typed by
hand. The pattern, established for the media buckets:

1. The **policy is a checked-in JSON file** — `devops/minio-media-policy.json`
   (dashboard-server: Get/Put/Delete on `media/*`),
   `devops/minio-media-readonly-policy.json` (media-proxy: Get only, **no
   ListBucket**), `devops/minio-media-backup-policy.json` (the mirror CronJob:
   Get + List). The file is the source of truth; nothing is composed at a prompt.
2. A **script applies it** — `devops/minio/media-svcacct.sh <production|staging>`
   creates the bucket, runs `mc` *inside the cluster* so the root credential is
   read from the `minio-auth` Secret by the pod and never touches a shell or the
   repo, creates each service account against its policy file, and writes the
   generated keys into the gitignored `.env` files above.
3. Then the ordinary flow: `devops/secrets.sh`, then `kubectl rollout restart`.

Re-running rotates the key pairs. The predecessor,
`devops/minio/staging-svcacct.sh`, embeds its policy in the script — the media
scripts read theirs from a file instead, so the policy is reviewable in a diff on
its own.

**Why three accounts and not one.** They want different halves and the
differences are load-bearing, not tidiness: the public read path must not hold
`s3:ListBucket`, because asset URLs are unguessable capability URLs and a list
permission would turn the bucket into a directory listing; `mc mirror` *does*
need `ListBucket`, so it is a separate identity rather than a reason to widen the
proxy's; and none of them can reach the exports buckets, which hold respondent
data.

### Never `__FILL_` in a committed file

`devops/secrets.sh` refuses to apply an env file whose values still contain
`__FILL_...__`. `devops/backup/.env-media-mirror-example` uses that deliberately
for the backup endpoint and its credentials: the operator must choose an
off-cluster S3 target, and the placeholder turns "not chosen yet" into a loud
failure at apply time instead of a nightly CronJob mirroring into nowhere.

## Applying

Generic form — any secret, any namespace:

```bash
cd devops
bash secrets.sh <namespace> <secret-name> <env-file>

# e.g.
bash secrets.sh vstag exporter ../exporter/.env-staging
```

`accounts.sh` is a thin convenience wrapper for the `gbv-bot-envs` case:

```bash
cd devops && bash accounts.sh vstag ../replybot/.env-staging
```

Both are idempotent (`create --dry-run=client | kubectl apply`), so re-running is
always safe.

### Pods do not reload secrets

`envFrom`/`env.valueFrom.secretKeyRef` values are injected at container start.
Changing a secret does **not** restart anything — you must roll the deployment:

```bash
kubectl rollout restart deployment/gbv-exporter -n vstag
```

Forgetting this is the most common reason a "fixed" secret appears to still be
broken.

## Bootstrapping an env file from a live secret

When a secret was created by hand before this convention existed, seed the file
from the cluster once, then treat the file as authoritative:

```bash
kubectl get secret <name> -n <namespace> -o json \
  | jq -r '.data | to_entries[] | "\(.key)=\(.value|@base64d)"'
```

Review the output before saving — hand-created secrets are exactly the ones
likely to contain a stale or malformed value.

**`gbv-bot-envs` in `vprod` is exactly this case.** It was created by hand years
before the convention and had no repo-side source until `replybot/.env-production`
was introduced. Seed that file from the cluster once, before adding any key:

```bash
kubectl get secret gbv-bot-envs -n vprod -o json \
  | jq -r '.data | to_entries[] | "\(.key)=\(.value|@base64d)"' | sort \
  > replybot/.env-production
```

This matters because `accounts.sh` **replaces the whole secret** — applying a
hand-written file that is missing a key deletes that key from the cluster. Diff
the file's key list against the live secret before every apply.

## Database logins

CockroachDB runs in secure mode. Every connection must use TLS, and every
login needs a credential (`server.host_based_authentication.configuration`,
set by migration 45; a connection without TLS is refused before
authentication):

| Who | Logs in as | Credential |
|---|---|---|
| People and agents investigating anything | `investigator` (read-only) | password, through `devops/cockroach-ro.sh <ns>` |
| Operators, migrations, writes | `root` | client certificate, through `devops/cockroach-sql.sh <ns>` |
| Each fly service | its own user (`replybot`, `scribble`, `dean`, ...) | password |
| sql-exporter (monitoring) | `sql_exporter` | password |
| bailer CronJobs (`bailer-job/kube/`) | `bailer` | password |
| vlab platform (database `vlab`) | `vlab` | password |

`chatroach`, `chatreader` and `adopt` are roles that cannot log in.

### Connections must use TLS

Clients encrypt but do not verify the server certificate (it is signed by the
chart's private CA, which no client carries). How each kind of client asks
for that:

| Client | Setting |
|---|---|
| Go services (dean, scribble, formcentral, dinersclub, exodus) | env `CHATBASE_SSLMODE=require` (the code defaults to `disable`) |
| node-postgres (replybot, dashboard, media-reconciler) | env `PGSSLMODE=no-verify`. Not `require`: node-postgres reads `require` as "verify the certificate", which fails against the private CA |
| URL clients (message-worker, exporter, sql-exporter, bailers, vlab `PG_URL`, vlab migration hook) | `?sslmode=require` in the URL |
| `cockroach-ro.sh`, `cockroach-sql.sh` | already TLS |

A new client that leaves sslmode at `disable` gets `authentication rejected
by configuration`. Every connection is logged with its transport (`hostssl`
or `hostnossl`) in each node's `cockroach-data/logs/cockroach-sql-auth.*.log`
(migration 44).

### Read-only access: `devops/cockroach-ro.sh`

The default way to look at a database, for people and agents alike:

```bash
bash devops/cockroach-ro.sh vprod                                  # interactive psql
bash devops/cockroach-ro.sh vprod -c "SELECT count(*) FROM states"
bash devops/cockroach-ro.sh vprod -A -F $'\t' -c "SHOW CLUSTER SESSIONS"   # TSV
bash devops/cockroach-ro.sh vprod --db vlab -c "SELECT ..."         # other databases
bash devops/cockroach-ro.sh vprod url    # holds a tunnel open, prints a URL for any client
```

`investigator` reads every table in every database (`chatroach`; in vprod also
`vlab` and `tarot`), including tables created later and `credentials`, plus
the cluster's own activity: live and past statements and sessions, insights,
contention, jobs, settings, ranges and `system.*` tables. It cannot write, and
its sessions start read-only. Statements stop after 5 minutes; for a longer one,
`SET statement_timeout = '30m'`. On big tables (`messages` has 100M+ rows), add
`AS OF SYSTEM TIME '-10s'` to read a snapshot without holding up writers.

It needs `kubectl` access and `psql`; it tunnels with `kubectl port-forward`.
Its password is in the gitignored `devops/cockroach/.env-investigator-<env>`
(`investigator=<hex>`), kept out of the `cockroach-users` Secret so no pod has
it. The script finds that file in the main worktree when run from another
worktree. To rotate: write a new value, then
`bash devops/cockroach/set-passwords.sh <ns> devops/cockroach/.env-investigator-<env>`.

Grants: `devops/migrations/43-investigator-read-only.sql`, and
`devops/migrations/prod/18-investigator-read-only.sql` for vlab and tarot.

Each user can touch only the tables its code uses:
`devops/migrations/41-service-db-grants.sql` lists them, and later migrations
add to them (47 and 48: the foreign key grants below). A service that starts using a new table
fails with SQLSTATE `42501`; grant it in a new migration. An applied migration
is never re-run; only its comments may be edited.

CockroachDB enforces foreign keys as the user doing the write:

| Write | Needs | Example |
|---|---|---|
| Insert or update a child row | `SELECT` on the parent | exodus writing `bails` reads `users` |
| Delete a parent row (child is `NO ACTION`) | `SELECT` on the child | dashboard deleting `credentials` reads `campaigns` |
| Delete a parent row (child is `ON DELETE SET NULL` / `CASCADE`) | `UPDATE` / `DELETE` on the child | exodus deleting `bails` updates `bail_events` |

These checks never appear as statements of their own in
`system.statement_statistics`, so an audit of executed queries misses them. A
`DELETE ... WHERE false` probe catches a missing `NO ACTION` check, but not a
missing cascade privilege: CockroachDB builds the cascade only when rows match.

The passwords live in one gitignored file per environment,
`devops/cockroach/.env-<env>` (`username=password`, hex from
`openssl rand -hex 32`; template `.env-example`). That one file sets the
database side and the Kubernetes side:

```bash
bash devops/cockroach/set-passwords.sh <ns> devops/cockroach/.env-<env>    # ALTER USER ... WITH PASSWORD
bash devops/secrets.sh <ns> cockroach-users devops/cockroach/.env-<env>    # the Secret pods read
bash devops/secrets.sh monitoring cockroach-users devops/cockroach/.env-production  # sql-exporter (prod only)
```

Pods read their password from the `cockroach-users` Secret by key
(`secretKeyRef` in `devops/values/<env>.yaml`). Clients that take a single URL
build it with Kubernetes interpolation, e.g.
`postgresql://exporter:$(DB_PASSWORD)@...`. vlab is the exception: its
`PG_URL`, password included, is in the gitignored `vlab/devops/.env-toixo`,
applied as the `vlab-db-envs` Secret.

To rotate a password, change it in the file, run both commands, then restart
the clients (pods do not reload secrets). Between the two commands the client
holds the old password, so new connections fail until the restart.

## Gotcha: database URL schemes

`DATABASE_URL` values consumed by libpq-based clients (psycopg, `pg`, anything
speaking the PostgreSQL wire protocol) **must** use the `postgres://` or
`postgresql://` scheme. libpq recognises only those two as connection URIs. Any
other scheme — including the intuitive-looking `cockroachdb://` — is not
rejected as an unknown scheme; it falls through to keyword/value DSN parsing,
which splits the string on `=` and produces a confusing error naming most of
your URL as an option:

```
invalid connection option "cockroachdb://root@gbv-cockroachdb-public:26257/chatroach?sslmode"
```

CockroachDB's own docs and `cockroach` CLI output sometimes show
`cockroachdb://`, which is where the mistake originates. It works for
CockroachDB-aware drivers, not for libpq.

## See also

- `documentation/staging.md` — which secrets exist in `vstag` and what they hold
- `devops/secrets.sh` — the apply script
- `devops/run-migration.sh` — the schema-migration counterpart
