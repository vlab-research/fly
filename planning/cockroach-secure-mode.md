# CockroachDB: insecure → secure mode

Tracks `../security/PROGRESS.md` **TC-004** (TLS in production) and **TC-018**
(empty DB password). The target is set by
`../security/policies/02-access-control-policy.md` §4.5: TLS on every
connection, applications not running as `root`, and humans using named users.

Review date: 2026-12-05. Live state was read with read-only `kubectl` and SQL
`SHOW` queries.

## STATUS (2026-12-05 03:30 UTC)

**Phases A and B, and the least-privilege part of D, are done in vstag and
vprod.** Every login needs a credential: root a client certificate, every
application user a password. No `trust` rule remains (migration 42). Each user
has only the table privileges its code uses (migration 41); `chatroach`,
`chatreader` and `adopt` can no longer log in, and `test` is dropped. How the
passwords are kept and applied: `documentation/secrets.md` § Database logins.

- Secure-mode restarts: vstag 23:43 UTC 12-04 (~40 s), vprod 00:17:45 to
  00:23:21 UTC (~5.5 min; the old pods took ~5 min to terminate). Before the
  vprod restart: GCE snapshots of all four data disks
  (`crdb-pre-secure-20261205-n0..n3`) and a copy of each node's log directory.
- Passwords and grants: vstag 00:39 UTC, vprod 00:46 UTC, no downtime. Verified
  in both: every client connects as its own user; no auth or privilege errors;
  root, admin and service users without a password are refused; `chatroach` is
  refused. sql-exporter metrics are intact.
- Outside the gbv chart: sql-exporter (chart `devops/sql-exporter`), the
  `vlab-bailer-*` CronJobs (`bailer-job/kube/`, applied with `kubectl apply`),
  and the vlab platform (`vlab/devops/.env-toixo`, now gitignored). tarot is
  scaled to 0. The stale NodePort `db-cockroachdb-external` is deleted.

- Read-only `investigator` login for people and agents (migration 43, prod/18),
  used through `devops/cockroach-ro.sh`. Live in vstag and vprod.

- Phase C, client TLS (runbook `planning/cockroach-client-tls.md`): every
  client connects over TLS, and non-TLS connections are refused (migration
  45). vstag: clients 03:07, refusal 03:08:42 UTC. vprod: gbv 03:11,
  sql-exporter, bailers and vlab 03:11-03:12, refusal 03:20:55 UTC. The auth log (migration 44) confirmed transport per user before
  the switch.
- The vlab migration hook connects as `vlab` with a password over TLS (vlab
  PRs for 650efb1b and #287).

**Still open:**
- Nodes still run `--accept-sql-without-tls`. Redundant once migration 45
  rejects non-TLS; removing it needs a rolling restart (runbook step 6).
- Scripts that hard-code `--insecure` (Makefile, associate-whatsapp-number.sh,
  backfill scripts, the study-health and triage skills) need switching to
  `devops/cockroach-sql.sh`.
- Stale `gbv-cockroachdb-rotate-self-signer-client` Jobs to clean up.

Surprises recorded for next time:
- Both namespaces had ~80-90 Jobs from `gbv-cockroachdb-rotate-self-signer-client`,
  stuck for years because their ServiceAccount only exists with TLS on. They
  launched once it did; they are idempotent and skipped.
- The chart's post-upgrade `cockroach init` hook blocks until the nodes restart
  secure, so the first TLS upgrade holds helm until the manual restart.
- `trust` must list users by name. A blanket rule would admit `admin`.

---

## 1. What we have now

### The cluster

| | vprod | vstag |
|---|---|---|
| StatefulSet | `gbv-cockroachdb`, 4 replicas, v24.1.28 | `gbv-cockroachdb`, 1 replica, v24.1.28 |
| Mode | `--insecure` (`cockroachdb.tls.enabled: no` in `devops/values/production.yaml`) | `--insecure` |
| Chart | `cockroachdb` 13.0.3, a subchart of `devops/vlab` (helm release `gbv`) | same |
| Pod policy | `podManagementPolicy: Parallel`, `updateStrategy: RollingUpdate` | |

What insecure mode means: **no authentication at all**. Any client that can
reach `:26257` can log in as any user, `root` included, with no password. The
Admin UI on `:8080` has no login. Traffic between nodes and between clients is
plaintext.

### Who can reach it

- **Every pod in every namespace.** NetworkPolicy is **not enforced** on cluster
  `toixo`: there is no Dataplane V2, and the network-policy addon is disabled.
  The existing `gbv-redis` NetworkPolicy is decorative. Fencing the database at
  the network layer would mean enabling enforcement, which recreates the node
  pool. That is not a quick win, so **authentication is the control.**
- **Anything on the VPC.** The firewall rule `default-allow-internal` allows
  `10.128.0.0/9`, all ports.
- **Not the internet.** No firewall rule opens 26257 or the NodePort range.
  The nodes do have public IPs.
- **The stale NodePort `vprod/db-cockroachdb-external` (`:32432`).** It was
  applied by hand 432 days ago, and no file governs it. Its selector
  (`instance: db`) matches nothing today, so it has no endpoints. A label change
  would turn it into a live, unauthenticated, cluster-wide port. Delete it.

### Users (all passwordless; passwords are impossible in insecure mode)

| user | live use | privileges |
|---|---|---|
| `root` | **`vlab-dashboard` (the vlab platform)**, plus every ops script | ALL on everything; owns `chatroach`, `vlab`, `tarot` |
| `admin` | role | ALL |
| `chatroach` | every fly service (see below) | SELECT/INSERT/UPDATE/DELETE on chatroach tables, no DDL |
| `chatreader` | none seen | SELECT on 18 tables, INSERT on 2 |
| `adopt` | none seen (may be the vlab adopt jobs) | SELECT on 8 tables, INSERT on 1 |
| `test` | none seen | none |

Databases: `chatroach`, `vlab`, and `tarot` have grants for root and admin only.
So everything in the **vlab platform** (helm release `vlab`: `vlab-dashboard`,
`vlab-conf-dashboard`, the `vlab-adopt-*` jobs, `vlab-source-*`, `vlab-swoosh`)
and **`tarot`** (helm release `tarot`, from 2022) can only be using `root`. The
secrets `vlab-db-envs` and `tarot-db-envs` were not read; confirm before
cut-over.

The backup schedules (`chatroach_backup`, daily and weekly) and the row-level
TTL job are owned by `root` and run inside the cluster. They do not depend on
client authentication.

### Clients, and what each needs to change

**Code changes are needed in the five Go services below.** Each one builds its
DSN by hand with `sslmode=disable` hard-coded, and four of them never put a
password in it:

| client | file | today | needs |
|---|---|---|---|
| dean (5 CronJobs) | `dean/dean.go:146` | reads `CHATBASE_PASSWORD`, **then drops it** | use the password; sslmode from env |
| dinersclub | `dinersclub/db.go:20` | has **no password field** | add `CHATBASE_PASSWORD`; sslmode from env |
| formcentral | `formcentral/db.go:26` | **no password** in the DSN | same |
| scribble (4 Deployments) | `scribble/scribble.go:48` | reads the password, **then drops it** | same |
| exodus (API and executor) | `exodus/config/config.go:45` | uses the password if set; sslmode hard-coded | sslmode from env |

**URL-driven clients need only config.** The URL must move out of plaintext
values and into a Secret:

| client | where the URL lives |
|---|---|
| message-worker | `DATABASE_URL` in plaintext in `values/{production,staging}.yaml` |
| exporter | `DATABASE_URL` in the `exporter` secret |
| sql-exporter (`monitoring` ns) | `dataSourceName` in plaintext in `devops/sql-exporter/values.yaml` |
| messages-backfill Job | template default `root@…sslmode=disable` (job disabled; fix the default) |
| vlab bailers (`vlab-bailer-*`, other repo) | `DB_CONF=postgres://chatroach@…` in plaintext |

**Node clients use `pg` and already pass a password.** Today that password is
`""`.

| client | notes |
|---|---|
| replybot (`lib/chatbase/chatbase.js`) | `pg` reads `PGSSLMODE` from the environment; no code change needed |
| dashboard-server and gbv-media-reconciler (`config/index.js`, Cube.js) | `DB_PASSWORD` / `CUBEJS_DB_PASS`; TLS through `PGSSLMODE` and `CUBEJS_DB_SSL` |

**Other repos:** vlab platform (`../vlab`, `vlab-db-envs`, as root), bailers,
tarot.

**Humans and ops tooling.** Every one of these hard-codes `cockroach sql
--insecure`, and every one breaks at cut-over:
`devops/run-migration.sh`, `devops/run-prod-migration.sh`, `devops/Makefile`
(prod target), `devops/associate-whatsapp-number.sh`,
`devops/backfill-responses-pageid.sh`, `devops/scripts/*.sh`, the
`kubectl exec` lines in migration file headers, and `documentation/backups.md`.
Local port-forward users also break: `devops/port-forwards.sh`, the
`study-health` skill, and the `triage-linear-tickets` skill.

Not deployed, ignore for now: `sms-sender`, `system/`, `foo.yaml`, and local
docker-compose/Makefile test DBs. Those stay insecure, because they are dev
only.

---

## 2. Constraints that shape the plan

1. **No rolling switch is possible.** Insecure and secure nodes cannot talk to
   each other, so all 4 nodes must restart together. That costs **one outage
   window of a few minutes**. Data is untouched.
2. **Passwords can't be set in insecure mode.** CockroachDB rejects
   `ALTER USER … WITH PASSWORD` until the cluster is secure. So "give every app
   a password first, then flip" is impossible. Done naively, the flip would lock
   out every app at once.
3. **The way out is the host-based-auth (HBA) cluster setting.** Set
   `server.host_based_authentication.configuration` with a `trust` rule for
   application users, and start nodes with `--accept-sql-without-tls`. The
   cluster is then secure, with TLS between nodes and root protected, while
   every app keeps connecting exactly as it does today. The outage is then only
   the restart. After that, each app moves to a password on its own normal
   rollout, with no downtime, and the `trust` rule is removed last.
   **Verify on vstag before relying on it (gate G1).**
4. **The chart can do all of this from values.** It needs `tls.enabled: true`
   with `tls.certs.selfSigner.enabled: true` (the default), which creates the
   CA, node, and root client cert Secrets and rotates them.
   `statefulset.args: [--accept-sql-without-tls]` passes the extra flag. This
   is all repo-driven (`helm upgrade`), which keeps it within the IaC rule.
5. **Self-signed CA.** Clients that verify certificates (`verify-full`) need the
   CA mounted. `sslmode=require` encrypts without verification. That satisfies
   policy §4.5 as written, and it is the fast target. `verify-full` is a
   follow-up.
6. **Client-cert rotation.** The self-signer rotates the root client cert every
   28 days (`clientCertDuration: 672h`). Anything that uses a client cert must
   read it from the Secret at run time, never copy it.

---

## 3. Plan

Each phase leaves production working. Phases A and B are the "as fast as
possible" core. C and D finish the job.

### Phase 0: no-downtime hygiene (day 0, ~1 hour)

- [ ] Delete the stale NodePort `vprod/db-cockroachdb-external`. Nothing
      governs it, so record the deletion in this file. **Needs explicit
      approval:** it is a live mutation with no file behind it.
- [ ] Inventory the remaining unknowns. Read the user keys in `vlab-db-envs`
      and `tarot-db-envs`. Name the owners of `adopt`, `chatreader`, and `test`.
      Decide whether `tarot` is retired.
- [ ] Generate passwords (`openssl rand -base64 32`) for `root`, `chatroach`,
      and `vlab`, plus `adopt`/`chatreader` if they are kept. Store them in
      gitignored `.env` files (`devops/cockroach/.env-production`, with an
      `.env-example`) and apply them as a `cockroach-users` Secret via
      `devops/secrets.sh`.

### Phase 1: code and tooling prep (days 1–2, no prod impact)

All of this ships before the flip, and stays harmless while the cluster is
still insecure. An insecure cluster ignores passwords, and `sslmode=prefer`
quietly falls back to plaintext.

- [ ] Fix the five Go DSN builders (dean, dinersclub, formcentral, scribble,
      exodus). Build the DSN with `url.URL`/`url.UserPassword`, so passwords
      with special characters survive. Include the password. Take sslmode from
      a `CHATBASE_SSLMODE` env var (default `prefer` now, `require` later). Add
      a unit test per service for DSN construction. Cut releases.
- [ ] Wire `CHATBASE_PASSWORD` / `DB_PASSWORD` / `CUBEJS_DB_PASS` in
      `values/{production,staging}.yaml` to `secretKeyRef: cockroach-users`.
      This replaces the `value: ""` entries.
- [ ] Move the message-worker, exporter, and sql-exporter URLs into Secrets
      that include the password.
- [ ] Add `devops/cockroach-sql.sh <ns> [-f file | -e sql]`. It runs a
      short-lived client pod that mounts the chart's root client-cert Secret
      (`--certs-dir`). Ops tooling then never handles the root password, and the
      wrapper adapts automatically when certs rotate. Switch `run-migration.sh`,
      `run-prod-migration.sh`, the Makefile, `associate-whatsapp-number.sh`,
      `backfill-responses-pageid.sh`, and the docs over to it. Until cut-over
      the wrapper can detect insecure mode and fall back to `--insecure`.
- [ ] Prepare the vlab platform and bailer changes (other repos): a new `vlab`
      user, a password in their env.

### Phase 2: rehearse on vstag (day 2–3)

- [ ] Run the whole of Phase A and Phase B against vstag.
- [ ] **Gate G1:** apps connect over `trust` with no TLS after the flip, before
      any password exists.
- [ ] **Gate G2:** apps connect with a password once `trust` is removed.
- [ ] **Gate G3:** `sslmode=require` works for Go (pgx), Node (`pg`, Cube.js),
      and Python (psycopg).
- [ ] Also check: the backup schedules still run, the init Job is harmless on
      an already-initialised cluster, and the Secret names match what
      `cockroach-sql.sh` expects.
- [ ] Time the restart. That measurement is the prod outage estimate.

### Phase A: flip prod to secure mode (one window, ~5 min outage)

Pick a low-traffic window. Avoid 00:00 UTC, when the backup schedules run.
Announce it. Kafka-fed consumers catch up afterwards; replybot sends fail during
the window.

1. While the cluster is still insecure (it accepts the setting and ignores it),
   set the HBA. The SQL lives in a migration file: `trust` for application
   users, `cert-password` for root, and no `trust` for root.
2. In `values/production.yaml`, set `cockroachdb.tls.enabled: true`,
   `statefulset.args: [--accept-sql-without-tls]`, and
   `statefulset.updateStrategy.type: OnDelete`, so helm doesn't start a
   rolling restart that can't converge.
3. Run `helm upgrade`. The self-signer creates the CA, node, and client
   Secrets.
4. Delete all 4 cockroach pods at once. They come back secure. Check that
   `SHOW USERS` works through `cockroach-sql.sh`, that the apps reconnect
   (`SHOW CLUSTER SESSIONS`), and that error rates and consumer lag recover.
5. Set `ALTER USER root WITH PASSWORD …`. **Root is now secured.** It needs a
   client cert or a password, and from this point the Admin UI requires a login.
6. Rollback: revert the values, `helm upgrade`, delete all pods. That returns
   to insecure mode, with the same few minutes of downtime.

### Phase B: passwords for every app (days, no downtime)

- [ ] `ALTER USER chatroach WITH PASSWORD …`, and the same for `vlab`, `adopt`,
      and `chatreader`.
- [ ] Create a `vlab` user owning or granted on the `vlab` DB. Move the vlab
      platform off root. Roll the deployments one at a time; the password is
      ignored while `trust` is still on.
- [ ] Once `SHOW CLUSTER SESSIONS` and the service logs show every client is
      authenticating, replace the `trust` rule with `password`. Root keeps
      `cert-password`. Drop `test`.

**At the end of Phase B: root is credentialed, every connection is
authenticated, and node-to-node traffic is TLS.** That meets TC-018 and most of
TC-004.

### Phase C: require TLS for clients (~1 day)

- [ ] Set `CHATBASE_SSLMODE=require`, `PGSSLMODE=require`, and
      `CUBEJS_DB_SSL=true`, and add `sslmode=require` to the URLs. Roll each
      service.
- [ ] Remove `--accept-sql-without-tls`, then run a normal rolling restart.
      Mode doesn't change here, so this is safe to roll. TC-004 is done.

### Phase D: least privilege and follow-ups (later)

- One DB user per service: dean, scribble, replybot, exporter (read-only),
  sql-exporter (read-only, `chatreader`), dinersclub, and so on, each with
  minimal grants. A leak then exposes one service, not every table.
- `verify-full` with the CA mounted from the chart Secret.
- Named human users instead of root for interactive access (policy §4.5).
- Enforced NetworkPolicy (Dataplane V2) restricting `:26257` to known pods. It
  needs a node-pool recreation, so schedule it separately.
- Delete the decorative `gbv-redis` NetworkPolicy, or make it real.

---

## 4. Timeline estimate

| | effort | elapsed |
|---|---|---|
| Phase 0 | ~1 h | day 0 |
| Phase 1 | ~1–1.5 days (5 small Go changes + releases, values, wrapper script) | days 1–2 |
| Phase 2 (vstag rehearsal) | ~half a day | day 3 |
| Phase A | ~1 h of attention, ~5 min outage | day 3–4 |
| Phase B | ~half a day | day 4–5 |
| Phase C | ~half a day | week 2 |

Root can be credentialed within **~4 working days**. The pacing items are the Go
service releases and the vlab-platform repo, not the database.

## 5. Open questions (need a human)

1. Approval to delete the stale NodePort, which has no file behind it.
2. Is `tarot` alive? If not, retire it rather than migrate it.
3. Who uses `adopt` and `chatreader`? Keep them or drop them?
4. When is the outage window, and who is told?
5. Should Phase D's per-service users be folded into Phase B? That is slower
   but avoids touching every service twice.
