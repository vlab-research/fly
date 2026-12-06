# CockroachDB client TLS: plan and runbook

Status: **done 2026-12-05.** vstag: clients on TLS 03:07, non-TLS refused
03:08:42 UTC. vprod: gbv revision 713 03:10:40-03:11:13, sql-exporter rev 15,
bailers, vlab PG_URL and vlab rev 159 03:11-03:12:26, migration 44 03:12:40,
non-TLS refused (migration 45) 03:20:55 UTC. Step 6 (drop
`--accept-sql-without-tls`) not done. Phase C of
`planning/cockroach-secure-mode.md`. Read that file's STATUS section and
`documentation/secrets.md` § Database logins first.

## Goal

Every connection to CockroachDB is encrypted, and the database refuses the
ones that are not. Today clients connect with `sslmode=disable` and the nodes
run `--accept-sql-without-tls`, so passwords and data cross the pod network in
clear.

Scope is `require`-level TLS: encrypted, server certificate not verified. That
stops passive sniffing. `verify-full` (clients check the server certificate)
is out of scope: it would need a CA-only Secret in every pod, kept in step with
the chart's CA rotation. Revisit separately.

Not affected: the server certificate already covers the names clients use
(SANs include `gbv-cockroachdb-public`, `.vprod`, `.vprod.svc.cluster.local`),
and with `require` an expiring or rotated server certificate does not break
clients.

## Facts established (2026-12-05)

| Client | Where | Library | How sslmode is set | Change |
|---|---|---|---|---|
| dean (5 CronJobs), scribble (4 Deployments), formcentral, dinersclub, exodus (api + executor CronJob) | `devops/values/<env>.yaml` | pgx v4 | env `CHATBASE_SSLMODE` (default `disable`, read by each service's `buildDSN`) | add env `CHATBASE_SSLMODE=require` to each service's env list |
| message-worker | values | pgx v5 | `?sslmode=` in `DATABASE_URL` value | `sslmode=disable` -> `require` |
| exporter | values | psycopg 3 | `?sslmode=` in `DATABASE_URL` value (overrides the secret's) | `disable` -> `require` |
| replybot | values | node-postgres 8.21.0, `new Pool({user,host,database,password,port})`, no `ssl` key | env `PGSSLMODE` | add `PGSSLMODE=no-verify` |
| dashboard + media-reconciler CronJob (same env block) | values | node-postgres 8.6.0 (own pool, no `ssl` key) | env `PGSSLMODE` | add `PGSSLMODE=no-verify`. Cube is being removed from dashboard-server; ignore it and its `CUBEJS_DB_*` env. If it is still deployed, `PGSSLMODE` covers it too (its driver leaves `ssl` unset unless `CUBEJS_DB_SSL` is set, so don't set that) |
| sql-exporter (prod only, namespace monitoring) | `devops/sql-exporter/values.yaml` `database.dataSourceName` | Go (pgx) | `?sslmode=` in the DSN | `disable` -> `require` |
| vlab-bailer-* CronJobs (prod only, 7 files) | `bailer-job/kube/` (`embedpamena-country-missing-bail/embedpamena-{ksa-ar,ksa-en,uae-ar,uae-en}.yaml`, `girleffect-baseline-endline.yaml`, `hpvincentive-endline.yaml`, `sigap-endline.yaml`); not a git repo; applied with `kubectl apply -n vprod -f` | psycopg | `DB_CONF` URL has no sslmode (libpq default `prefer`, so probably already TLS) | append `?sslmode=require` |
| vlab platform: vlab-dashboard, vlab-conf-dashboard, 9 vlab-* CronJobs (prod only) | `vlab/devops/.env-toixo` (gitignored) -> Secret `vlab-db-envs` key `PG_URL` | pgx v4 | `?sslmode=` in `PG_URL` | `disable` -> `require`, apply with `devops/secrets.sh vprod vlab-db-envs <path>`, restart the two Deployments |
| vlab migration hook (Job `vlab-apply-migrations`, runs on every `helm upgrade vlab`) | `vlab/devops/values/toixo-prod.yaml` `db.sslmode` | golang-migrate cockroach driver (lib/pq: `require` = encrypt, no verify) | values | `disable` -> `require` |
| investigator (`devops/cockroach-ro.sh`) | script | psql | `PGSSLMODE=require` | none, already TLS |
| root (`devops/cockroach-sql.sh`, migration runners) | script | cockroach CLI with certs | always TLS | none |

Why `no-verify` for Node: node-postgres treats `require` as "verify the
certificate", which fails against the chart's private CA. `no-verify` is
node-postgres's spelling of libpq's `require`.

Other DB clients: none seen in `SHOW CLUSTER SESSIONS` besides the above
(2026-12-05). tarot is scaled to 0. The backfill Job is disabled. Scripts that
still say `--insecure` are already broken since secure mode and are not in
scope.

## Steps

Staging first (vstag has no sql-exporter, bailers or vlab), then production.
No downtime: clients keep working at every step; only step 4 can refuse a
client, and it is undone by re-running migration 42.

### Before anything: coordinate

State when this runbook was last updated (2026-12-05 ~01:50 UTC): main is
`31ccb4a4` and matches live in both namespaces (gbv vstag rev 143, vprod rev
712, deployed by session "fly-f0": replybot v0.0.232, dashboard v0.0.88, Cube
removed). Work happens on branch `feature/crdb-client-tls` (from main) in the
worktree `/home/nandan/Documents/vlab-research/fly-crdb-secure`.

Before step 0: `git fetch` and `helm history gbv -n vstag --max 3` / `-n vprod`.
If main moved or there are revisions newer than 143 / 712, rebase onto main and
check that live values match main (`helm get values gbv -n <ns>` against the
values file) before deploying, so this rollout reverts nothing. Message fly-f0
before the first `helm upgrade`, and again when finished: its kubelet
read-only-port change (PR #276, merged, not applied) waits for this work,
because the node-pool update may recreate nodes.

### 0. Prepare (repo only)

In the worktree, on `feature/crdb-client-tls`:

1. `devops/values/production.yaml` and `staging.yaml`: the changes in the
   table (CHATBASE_SSLMODE on dean, scribble, formcentral, dinersclub, exodus;
   PGSSLMODE on replybot and dashboard; sslmode in message-worker and exporter
   URLs). Confirm each service's env-var name with
   `grep -rn CHATBASE_SSLMODE <svc>/*.go` (exodus may differ). Render check:
   `helm template gbv devops/vlab -n vprod -f devops/values/production.yaml`
   and confirm every DB client container has its setting (a small python/yaml
   walk over Deployments and CronJobs, as done for passwords).
2. Remove the comment at values line ~1713 (prod) / ~1268 (staging) that says
   "Remove once every client sets sslmode=require" only if step 6 is done;
   otherwise leave it.
3. `devops/sql-exporter/values.yaml`: `sslmode=require` in `dataSourceName`.
4. Migration `devops/migrations/44-auth-log-connections.sql`:
   `SET CLUSTER SETTING server.auth_log.sql_connections.enabled = true;`
   (so step 3 can see which connections are TLS). Cluster settings go through a
   migration file, never ad hoc.
5. Migration `devops/migrations/45-hba-require-tls.sql`:
   ```
   SET CLUSTER SETTING server.host_based_authentication.configuration = '
   hostssl   all root all cert-password
   hostssl   all all  all cert-password
   hostnossl all all  all reject
   ';
   ```
   Header comment: apply only after step 3 shows no `hostnossl` connections;
   roll back by re-running migration 42.

### 1. Clients use TLS (staging)

```
cd /home/nandan/Documents/vlab-research/fly-crdb-secure/devops
helm upgrade gbv vlab -f values/staging.yaml -n vstag --timeout 10m
# wait for every rollout (replybot dashboard dinersclub exodus-api exporter formcentral message-worker scribble-{states,responses,messages,chat-log})
```
Server still accepts both, so nothing can break here except a client that
fails the TLS handshake: check pod restarts and logs for `ssl`/`tls`/`certificate`
errors.

### 2. Turn on connection logging (staging)

`echo yes | bash run-migration.sh vstag migrations/44-auth-log-connections.sql`

### 3. Prove every connection is TLS (staging)

Restart the clients (`kubectl rollout restart deploy -n vstag <list>`) so all
connections are new and get logged, wait for a dean CronJob run (timeouts runs
every 10 min), then read the auth log on each node:

```
for i in 0 1 2 3; do kubectl exec -n vstag gbv-cockroachdb-$i -- sh -c 'ls /cockroach/cockroach-data/logs/'; done
```
**Unverified, check first:** the file is expected to be
`cockroach-sql-auth.log` (SESSIONS channel) and the
`client_authentication_ok` events to carry a `"Transport"` field of
`hostssl`/`hostnossl`. Summarise per user, e.g.
`grep -h client_authentication_ok ... | grep -oE '"Transport":"[a-z]+"|"User":"[a-z_]+"' | paste - - | sort | uniq -c`
(adjust to the real field order). Pass = only `hostssl` for every user seen.
If the log does not carry transport, fall back to: config audit (the render
check in step 0) plus step 4 on staging with an immediate session check, since
rollback is instant.

### 4. Refuse non-TLS (staging)

```
echo yes | bash run-migration.sh vstag migrations/45-hba-require-tls.sql
kubectl rollout restart deploy -n vstag <all clients>; wait for rollouts
```
Verify:
- `bash cockroach-ro.sh vstag -A -c "SELECT user_name, application_name, count(*) FROM [SHOW CLUSTER SESSIONS] GROUP BY 1,2"`: every service present.
- Logs: no `28000`/`28P01`/`reject`/`SSL` errors; zero restarts.
- Negative test: a `sslmode=disable` login is refused. Use the gate helper
  `/tmp/claude-1000/s/735027400771/scratchpad/crdb-client.sh vstag "<url>" "SELECT 1"`
  if it still exists (scratchpad may be gone after a reboot; otherwise a
  one-off `kubectl run` with `postgres:16` and `psql "postgresql://replybot@gbv-cockroachdb-public:26257/chatroach?sslmode=disable"`;
  expected: refused by HBA, no password prompt reached).
- Next dean-timeouts run succeeds (`kubectl get jobs -n vstag`).

### 5. Production

Same as 1-4 against vprod, plus the clients outside the gbv chart, all before
step 4:
1. `helm upgrade gbv vlab -f values/production.yaml -n vprod --timeout 10m`; wait for rollouts.
2. `helm upgrade sql-exporter sql-exporter -n monitoring` (check first that
   `helm get values sql-exporter -n monitoring` is still `null`).
3. Bailers: `kubectl diff -n vprod -f <file>` for each of the 7 (must show only
   the sslmode change), edit, `kubectl apply -n vprod -f <file>`.
4. vlab app: edit `/home/nandan/Documents/vlab-research/vlab/devops/.env-toixo`
   (`sslmode=require`; never print the file, it holds the password), then
   `bash devops/secrets.sh vprod vlab-db-envs /home/nandan/Documents/vlab-research/vlab/devops/.env-toixo`,
   `kubectl rollout restart deploy/vlab-dashboard deploy/vlab-conf-dashboard -n vprod`.
   Also update `vlab/devops/.env-toixo-example` to `sslmode=require`.
5. vlab migration hook: in the vlab repo set `db.sslmode: require` in
   `devops/values/toixo-prod.yaml`. Commit on top of branch
   `fix/migration-hook-secure-crdb` (commit 650efb1b, not pushed; leave the
   unrelated working-tree changes — modified `.gitignore`, staged deletion of
   `devops/.env-toixo`, untracked `.env-toixo-example` and
   `migrations/initvlab/seed.sql` — untouched; use `git commit -o <paths>`).
   Another session ("vlab-dd") deploys vlab too: deploy from a clean detached
   worktree of the new commit (`git worktree add --detach <scratch> <sha>`;
   `helm upgrade vlab <scratch>/devops/helm -f <scratch>/devops/values/toixo-prod.yaml -n vprod`),
   first comparing `helm get manifest vlab -n vprod` with the render of the
   commit's parent so nothing of vlab-dd's is reverted. Then tell vlab-dd (and
   push the branch / open a PR so main carries it; otherwise their next deploy
   reverts the hook to `disable` and it fails after step 4).
6. Migration 44 on vprod (`echo vprod | bash run-migration.sh vprod ...` —
   production asks for the namespace name, not "yes").
7. Step 3 check on vprod (pods `gbv-cockroachdb-0..3` in vprod). Expected users:
   replybot, scribble, dean, formcentral, dinersclub, exodus, message_worker,
   dashboard, exporter, sql_exporter, bailer (only when a bailer job runs:
   girleffect 16:00, hpvincentive 17:00 UTC; they are psycopg `prefer`
   today, so likely TLS already), vlab, investigator, root.
8. Migration 45 on vprod, restart all clients (gbv list + vlab-dashboard,
   vlab-conf-dashboard, monitoring/sql-exporter), verify as in step 4, plus
   sql-exporter metrics (`kubectl exec -n monitoring deploy/sql-exporter -- wget -qO- localhost:9399/metrics | grep -c '^survey_'`, non-zero).
9. Over the next hours: dean CronJobs, media-reconciler (:17), bailers
   (16:00/17:00), vlab CronJobs (every 10-60 min) succeed. `kubectl get jobs -n vprod`.

### 6. Optional: drop `--accept-sql-without-tls`

Functionally redundant once 45 rejects non-TLS. Removing it needs every node
restarted (StatefulSet is `OnDelete`): delete pods one at a time, waiting for
each to rejoin and for under-replicated ranges to reach 0 before the next.
No outage with 4 nodes. Do it only if wanted; then remove the values comment
from step 0.2.

### 7. Close out

- `documentation/secrets.md` § Database logins: connections must use TLS;
  Go services `CHATBASE_SSLMODE=require`, Node services `PGSSLMODE=no-verify`
  (and why), Python/URL clients `sslmode=require`; a new client that connects
  without TLS is refused by migration 45.
- `planning/cockroach-secure-mode.md` STATUS: Phase C done (times), remove it
  from "Still open".
- Consider turning connection logging back off (a migration setting it to
  false) if the log volume is unwanted; it is useful for the incident, so
  default to leaving it on and say so.
- Commit and push to PR #272; report to the owner.

## Rollback

| Problem | Undo |
|---|---|
| A client refused after step 4 | `bash run-migration.sh <ns> migrations/42-hba-require-credentials.sql` (accepts non-TLS again), then fix that client's sslmode |
| A client fails the TLS handshake after step 1 | revert its value to `disable` and redeploy; the server still accepts non-TLS until step 4 |
| vlab hook fails on deploy | helm aborts before rolling pods; fix `db.sslmode` and redeploy |

## Gotchas from the earlier rollout

- zsh: quote globs (`--include='*.go'`), or run `bash -c '...'`.
- `pkill -f <pattern>` kills the calling shell when the pattern is in its own
  command line; use `pgrep -a -x kubectl | grep ...` then `kill`.
- `run-migration.sh` on vprod asks for the namespace name (`echo vprod |`);
  on vstag `echo yes |`. `run-prod-migration.sh` takes `echo yes |`.
- Never print secret values (env files, `PG_URL`, `DB_CONF`). Check for
  64-hex strings in diffs before committing.
- `helm upgrade` from the worktree only after confirming no newer gbv revision
  than the last known (`helm history gbv -n vprod --max 3`).
