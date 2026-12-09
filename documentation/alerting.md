# Alerting — inventory & runbooks

> Every alert we rely on, where it's defined (all version-controlled), and what
> to do when it fires. AlertManager routes everything to Slack `#vlab-alerts`.
>
> **Related:** `MONITORING_STACK.md` (stack overview),
> `documentation/kafka-consumer-lag-alerting.md` (consumer-lag alerts + runbook).

---

## 1. Where alerts are defined (all in Git)

The monitoring stack (Prometheus/AlertManager/Grafana) is a **singleton** in the
`monitoring` namespace, shared by prod and staging. Prometheus watches
PrometheusRules in **all** namespaces (`ruleSelector: {}`,
`ruleNamespaceSelector: {}`), so hand-authored rules live in the `monitoring`
namespace and are versioned as Helm charts.

| Source (repo path) | Release / how applied | Alerts |
|---|---|---|
| **`devops/alerts/`** | Helm `vlab-alerts` (monitoring) | Kafka **broker health** + **app health** + **study health** + **media storage capacity** + **media handle health** + **payment health** (this doc) |
| **`devops/kafka-consumer-health/`** | Helm `kafka-consumer-health` (monitoring) | Kafka **consumer-lag** — see the dedicated doc |
| `devops/kminion/` | Helm `kminion` (default) | *(metrics source for consumer-lag; no alerts)* |
| `devops/sql-exporter/` | Helm `sql-exporter` (monitoring) | *(metrics source for study health **and media handle health**; no alerts)* |
| `devops/minio/servicemonitor.yaml` | `kubectl apply -f devops/minio/` | *(metrics source for media storage capacity; no alerts)* |
| `dinersclub/chart/templates/servicemonitor.yaml` | vlab umbrella (`gbv`) | *(metrics source for **payment health**; no alerts. The **only** application service in this repo Prometheus scrapes — see §12)* |
| `devops/vlab/charts/redis/templates/prometheusrule.yaml` | vlab umbrella (`gbv`) | Redis health (subchart) |
| `devops/prometheus/values.yaml` → `defaultRules` | kube-prometheus-stack | Kubernetes/node/Prometheus infra alerts (`Kube*`, `Node*`, `Watchdog`, …) |

**Retired:** the banzaicloud koperator default `kafka-alerts` (was
`devops/kafka-operator/prod/kafka-prometheus.yaml`) — stale static thresholds
that fired permanently; replaced by `devops/alerts/kafka-broker-health.yaml`.
The static `prometheus/rules/lag.yaml` (superseded by kafka-consumer-health) and
`prometheus/rules/replybot.yaml` (migrated here) were deleted.

### Editing / adding alerts

Edit the chart values or templates and re-run its `helm upgrade`:

```bash
helm upgrade --install vlab-alerts devops/alerts --namespace monitoring
```

Thresholds live in `devops/alerts/values.yaml`. To delete a rule, remove it from
the template (or gate it behind a value) and upgrade. Everything is ours to
change — no orphaned operator defaults.

---

## 2. AlertManager routing

**Status: LIVE.** `devops/alertmanager/alertmanager.yaml` is the deployed config.
Apply changes with `devops/alertmanager/apply.sh` (injects the webhooks from the
gitignored `secret.env`, validates with `amtool`, writes the `alertmanager` secret;
the operator regenerates the mounted config and AlertManager hot-reloads within
~1m — **no `helm upgrade` needed**).

PagerDuty, email/FYI routing and the dead-man's switch were **designed but never
built** — there is no paging vendor and no heartbeat monitor. Phone paging is
handled by **ntfy** instead (§8), attached to the `slack-critical` receiver.

### Routing model

```
All Alerts
    │
    ├─ Watchdog ────────────────────────────► null   (no dead-man's switch yet)
    ├─ InfoInhibitor ───────────────────────► null   (plumbing, not an alert)
    ├─ KubeJobFailed / KubeJobNotCompleted ─► null   (replaced by §6 cronjob rules)
    │
    ├─ severity=critical ───────┬───────────► slack-critical (#vlab-alerts-critical)
    │                           └───────────► ntfy phone push (priority 4)
    │
    └─ everything else ─────────────────────► slack-warning (#vlab-alerts)
```

Group by `alertname`; `group_wait` 30s, `group_interval` 5m, `repeat_interval` 12h
(4h for criticals). `send_resolved: true` everywhere — **every episode is two
messages**, which is what makes a flapping alert so expensive.

Note the default receiver is a catch-all: anything without `severity=critical`
lands in `#vlab-alerts`, **including `severity=info` and `severity=none`**. That
is why the inhibit rules below are load-bearing rather than cosmetic.

### Inhibition rules

The three stock kube-prometheus-stack rules, plus the `InfoInhibitor` null route:

| Source | Mutes | Keyed on |
|---|---|---|
| `severity=critical` | `severity=warning\|info` | `namespace`, `alertname` |
| `severity=warning` | `severity=info` | `namespace`, `alertname` |
| `alertname=InfoInhibitor` | `severity=info` | `namespace` |

> ⚠️ **Restored 2026-08-04 after being silently lost.** This config replaced the
> operator-generated default *wholesale*, which dropped all `inhibit_rules` and the
> `InfoInhibitor` null route. `InfoInhibitor` is plumbing — it exists only so the
> third rule has a source to key on — but with `severity=none` it fell through the
> catch-all and posted to Slack; and with the third rule gone, chronic `info` alerts
> were never muted. Between them they produced **251 of the 310 firing episodes (81%)
> in the 4 days to 2026-08-04**. If you ever regenerate this file from scratch, carry
> the inhibit rules over.

`severity=info` is deliberately **not** null-routed outright. The third rule's design
is that an info alert *does* surface when a warning/critical is firing in the same
namespace — that is precisely when `InfoInhibitor` stops firing, and precisely when
the info alert has diagnostic value. Muting info unconditionally discards that.

**Rollback:** `apply.sh` writes `alertmanager.live-backup.yaml` (gitignored, contains
real webhooks) before each apply; the restore command is printed on success.

---

## 3. Kafka broker health — runbooks

Defined in `devops/alerts/templates/kafka-broker-health.yaml`. These fire only
when the cluster is **actually** unhealthy (unlike the retired koperator
defaults). Metrics come from the koperator JMX ServiceMonitors in
`devops/kafka-operator/prod/kafka-prometheus.yaml`.

### KafkaOfflinePartitions
`max(kafka_controller_kafkacontroller_offlinepartitionscount) > 0` — **critical**.
One or more partitions have no leader → produce/consume on them fails.
1. `kubectl -n default get pods -l app=kafka` — is a broker down/NotReady?
2. Check broker logs and disk (see disk alert). A dead broker or full disk is the
   usual cause.
3. Check the controller: `KafkaControllerCountAbnormal`. If a broker is
   recoverable, restart it; leadership should re-elect and partitions come online.
4. CruiseControl (`kafka-cruisecontrol` in `default`) can rebalance once brokers
   are healthy.

### KafkaControllerCountAbnormal
`sum(activecontrollercount) != 1` — **critical**. Should be exactly 1 controller.
- **0** = no controller electing leaders (often a ZooKeeper/KRaft or network
  issue). Check ZooKeeper pods and broker↔ZK connectivity.
- **>1** = split brain. Check for a network partition between brokers.
- `kubectl -n default get pods` for kafka + zookeeper; restart the misbehaving
  broker if needed.

### KafkaUnderReplicatedPartitions
`max(underreplicatedpartitions) > 0` for 15m — **warning**. ISR below replication
factor for a sustained time (transient during rolling restarts is normal).
1. Identify the lagging broker; check its CPU/disk/network.
2. Sustained under-replication risks data loss if another broker fails — treat as
   urgent if it persists or climbs.
3. Once the broker catches up, ISR recovers automatically.

### KafkaBrokerDiskSpace
`KafkaBrokerDiskSpaceLow` (< 20% free, **warning**) / `KafkaBrokerDiskSpaceCritical`
(< 10% free, **critical**). A full Kafka log dir takes the broker offline.
1. `kubectl -n default get pvc | grep kafka` — which volume.
2. Expand the PVC (storageClass `pd-ssd` supports online resize) **or** reduce
   topic `retention.ms` (see `kafkaTopics` in `devops/values/*.yaml`).
3. Don't let it hit 0 — that causes `KafkaOfflinePartitions`.

---

## 4. Study health — runbooks

Defined in `devops/alerts/templates/study-health.yaml`. Metrics from sql_exporter
(CockroachDB survey states, 1h window). Full design doc + runbooks:
`documentation/study-error-alerting.md`.

These alerts detect study misconfiguration, platform regressions, and UX issues by
analyzing error, blocked, stuck, and expired states across surveys.

> ⚠️ **All thresholds are stale by roughly 20×.** They were tuned against ~8 active
> users/hr across 5 forms. Measured 2026-07-26: **~156/hr across 11 shortcodes**, 2,951
> distinct users/24h. Recalibration is outstanding work — see
> `planning/core-visibility-alerting-plan.md` W5.

**Changed 2026-07-26 — two things that affect what these rules see:**

- **The `"(none)"` form sentinel.** States with no `current_form` used to be dropped by
  the exporter, hiding **55%** of platform-fault errors from `PlatformInternalErrors`.
  They are now exported. Per-form rules exclude the sentinel via `studyHealth.nullForm`;
  **`PlatformInternalErrors`, `PlatformRateLimited` and `DeanExpiredWaits` deliberately
  do not** — that inclusion is the fix, and adding a guard there would restore the bug.
- **Four new recording rules** (group `vlab-study-health-recordings`, no alert reads
  them): `survey:error_ratio:fleet:1h`, `survey:error_ratio_excess:1h`,
  `survey:erroring_studies:platform:1h`, `survey:erroring_studies:study_side:1h`. They
  back the Study Health triage table. `> 0` guards and `or vector(0)` are load-bearing —
  see `study-error-alerting.md`.

### ProviderErrors
`sum by (page) (survey_blocked_states{category=~"provider_error|provider_unreachable"}) >= 10`
for 30m — **critical**. The messaging channel is failing users on a specific page: either
Meta returning its own internal error (code `-1`) or the platform never reaching Meta at
all (code `(none)`/`0`, typically a missing page access token).

Scoped `by (page)`, not by form — a provider failure hits every form on that page, so a
form-scoped rule fires N times and reads as N unrelated study problems instead of one
channel outage.

This whole class was **silent until 2026-07-26**: both categories fell into `other`, which
no rule has ever referenced. **Read the `code` label first** — `provider_error` is
transient and dean retries it; `provider_unreachable` is *not retryable* and leaves users
blocked permanently. See
`documentation/study-error-alerting.md#providererrors`.

**Second, lower-threshold consumer:** the dashboard's Monitor tab surfaces
the same study-health signals to **survey owners** at effectively zero
threshold (quiet notes) with its own alarm rules, via a direct CockroachDB
query (24h window) — it does not read these alert rules. It shares only the
classification taxonomy (see the "Taxonomy contract" section of
`documentation/study-error-alerting.md`). The dashboard additionally proxies
a whitelist of the alerts on this page (`ProviderErrors`,
`PlatformInternalErrorsSevere`, `PlatformRateLimited`,
`MultiSurveyErrorRegression`, `DeanExpiredWaits`) as in-product platform
notices via `GET /platform/notices`. Full design:
`documentation/dashboard-study-health.md`.

> ⚠️ **A paging threshold is not a notice threshold.** Whitelisting an alert
> there shows it to every survey owner, and their only available response is to
> stop their surveys. Paging thresholds are deliberately low noise gates for an
> on-call who can triage; reused as notices they cry wolf. `PlatformInternalErrors`
> is whitelisted **only** in its `Severe` variant for exactly this reason (see
> below). When the two audiences need different bars, add a second alert rule —
> the notice is driven by firing state, so that is the only way to express it.

### PlatformInternalErrors
`sum(survey_error_states{error_tag=~"INTERNAL|STATE_ACTIONS|NETWORK"}) >= 15` for
30m — **critical**. Platform bugs (DB failures, state machine errors, network
issues). See `documentation/study-error-alerting.md#platforminternalerrors`.

**Not researcher-facing** — see the Severe variant below.

> **Retuned 2026-08-04 (was `>= 5` for 10m).** At 5 this was not a low noise gate,
> it was a coin flip: over the 4 days to 2026-08-04 the signal's **median was 4 and
> its max 8**, so the threshold sat *inside* the background band and the alert
> flapped across it — **21 firing episodes in 4 days**, i.e. ~5 phone pushes a day,
> none a live fault. The background is the known lost-`md` stuck population Dean
> re-emits every 30m, not a regression. 15 clears the observed max with headroom
> while staying under the Severe variant's 25, so the on-call is still paged well
> before any researcher sees a banner. The 30m `for:` does equal work — it stops a
> threshold crossing becoming a page when the count wobbles back on the next
> evaluation.

### PlatformInternalErrorsSevere
Same signal, gated for the **researcher** audience: `>= 25` affected users AND
`>= 25%` of active users AND `>= 50` active users, for 30m — **info** (does not
page; the on-call is already paged by `PlatformInternalErrors`). Its only
consumer is the dashboard's platform-notices banner.

Added 2026-07-30. The paging threshold of 5 sits *inside* the measured 1–6
background, which is essentially all the lost-`md` stuck population rather than a
live fault — so `PlatformInternalErrors` flapped through **4 firing episodes in
the 4 days to 2026-07-30**, each one banner-ing every researcher. Both extra
gates are load-bearing: active users swing 13 → 1107 across a day while the error
count stays flat, so a ratio with no volume floor fires at a quiet hour on 6 stuck
users, and a floor with no ratio ignores traffic entirely. Verified not to fire at
any point in the available history. See
`documentation/study-error-alerting.md#platforminternalerrorssevere`.

### PlatformRateLimited
`sum(survey_blocked_states{category="rate_limit"}) >= 10` for 10m — **critical**.
Facebook rate-limiting the platform (code 2022). We're hitting Meta API limits. See
`documentation/study-error-alerting.md#platformratelimited`.

### SurveyTemplateMissing
`sum by (form)(survey_blocked_states{category="template_missing"}) >= 5` for 15m —
**warning**. A study's Meta template is missing/unapproved (code 100). Study config
issue, ticket to that study. See
`documentation/study-error-alerting.md#surveytemplatemissing`.

### SurveyErrorSpike
Single study with >50% error ratio + volume gate (≥10 active users, ≥5 errors) for
15m — **warning**. Study-level issue (bad form, broken logic). Excludes form 305
(fallback). See `documentation/study-error-alerting.md#surveyerrorspike`.

### MultiSurveyErrorRegression
≥3 active surveys erroring at once (>30% error rate each, ≥10 active users per
form) for 10m — **critical**. Multi-survey pattern = platform regression, not study
issues. Excludes form 305. See
`documentation/study-error-alerting.md#multisurveyerrorregression`.

### SurveyStuckUsersSpike
`survey_stuck_users >= 10` for 20m — **warning**. Users stuck on a question
(validation loop / confusing form). Study UX issue, ticket. Excludes form 305
(fallback) and the `"(none)"` sentinel. See
`documentation/study-error-alerting.md#surveystuckusersspike`.

> **Fallback-form exclusion added 2026-08-04.** This rule excluded the `"(none)"`
> sentinel but not form 305, unlike every other per-form rule here. 305 holds users
> who never resolved to a real form, so they are "stuck" permanently and by design
> and there is no study to ticket — it was the noisiest study alert we had (13
> episodes / 29h firing in 4 days, **all** of it form 305).

### DeanExpiredWaits
`sum(survey_expired_waits) >= 10` for 15m — **warning**. WAIT_EXTERNAL_EVENT past
timeout. Dean (external event processor) not clearing timeouts. Platform issue. See
`documentation/study-error-alerting.md#deanexpiredwaits`.

---

## 5. Application health — runbooks

Defined in `devops/alerts/templates/app-health.yaml`.

### ReplyBotCrashing
`delta(kube_pod_container_status_restarts_total{container="replybot"}[10m]) > 2`
for 1m — **warning**. A replybot container is crash-looping; users' messages are
dropped/delayed while it restarts. The `namespace` label shows prod (`vprod`) vs
staging (`vstag`).
1. `kubectl -n <vprod|vstag> get pods -l app.kubernetes.io/name=replybot`
2. `kubectl -n <ns> logs <pod> --previous --tail=200` — why it exited (OOM? bad
   config? dependency down — CockroachDB / Redis / formcentral / Facebook Graph?).
3. Check recent deploys (`helm history gbv -n <ns>`); roll back if a bad image.
4. If OOM, bump `replybot.resources` in the values file.

---

## 6. CronJob health — runbooks

Defined in `devops/alerts/templates/cronjob-health.yaml`. Thresholds in
`devops/alerts/values.yaml` (`cronjob:`).

**Philosophy:** a single failed cronjob run is expected noise and is **not**
alerted on. The kube-prometheus-stack default `KubeJobFailed` (fires on *any*
failed Job object, and lingers until that object is deleted — that's how failed
jobs sat firing for 79 days) and `KubeJobNotCompleted` are **null-routed in
AlertManager**. We alert only on *repeated* failure, via two complementary rules
keyed on `kube_job_owner` (Job → owning CronJob) and the cronjob status metrics.
Both are **warning** → `#vlab-alerts`, and the `namespace` label shows prod
(`vprod`) vs staging (`vstag`).

### CronJobRepeatedlyFailing
`>= 3` distinct failed runs of one cronjob within a rolling `6h` window (Rule A).
Uses `max_over_time(kube_job_failed{condition="true"}[6h])`, so it counts from
Prometheus history and **still works after `ttlSecondsAfterFinished` deletes the
Job object**. Covers frequent crons (sub-hourly … hourly). One or two transient
failures never trip it.
1. `kubectl -n <ns> get jobs | grep <cronjob-name>` — see the recent runs.
2. `kubectl -n <ns> logs job/<most-recent-failed-job> --tail=200` — root cause.
3. Fix the underlying issue (dependency down, bad image, auth/creds, upstream API).
4. The alert self-resolves once the window rolls past the failures (≤ 6h) or the
   cron starts succeeding.

### CronJobNotSucceeding
`(now - last_successful_time) > 50h` **AND** `(now - last_schedule_time) < 26h`
(Rule B). Absolute-time, **not** period-relative — KSM's `next_schedule_time`
gives unreliable periods for daily/seasonal crons. The 50h floor means a single
missed daily run can't trip it (only ~2+ consecutive misses can); the 26h
schedule-recency gate **excludes seasonal / yearly crons** (e.g. the `bailer-*`
crons, whose last schedule is months ago). Covers slow (daily) crons that Rule
A's 6h window can't see.
1. `kubectl -n <ns> get cronjob <name>` — confirm `LAST SCHEDULE`; it *is* running.
2. `kubectl -n <ns> get jobs | grep <name>` then `logs job/<latest>` — why no success.
3. Self-resolves on the next successful run.

> Not covered by design: crons scheduled less often than daily (weekly+) are
> excluded by the 26h gate to keep seasonal crons quiet. If a weekly cron needs
> coverage later, widen `activeWithinHours` carefully (re-check it doesn't
> re-admit the seasonal `bailer-*` crons).

---

## 7. Agent-checkable monitoring

The `/study-health` skill provides an end-to-end health check that agents can invoke to assess platform + study health. It queries Prometheus, AlertManager, and CockroachDB and returns a structured JSON verdict identifying:

- **Broker health:** offline partitions, controller count, under-replication, disk free %.
- **Consumer lag:** drain time per group/topic vs. SLO.
- **Error anomalies:** ERROR/BLOCKED state spikes in CockroachDB, per survey + study owner.
- **Synthetic diagnosis:** ≥3 surveys spiking = platform regression; 1–2 = study-level issue.
- **Firing alerts:** currently-active Kafka/app alerts from AlertManager.
- **Overall verdict:** green/degraded/critical + actionable next steps.

**Invoke with:** `/study-health` (an agent will run the helper script and report findings).

**Location:** `.opencode/skills/study-health/SKILL.md` (skill definition) + `study-health.sh` (helper script).

### How agents reach Prometheus

There is **no ingress** on the monitoring stack (no k8s auth/MFA model), so agents
reach it the same way `mcp__postgres` reaches CockroachDB — over `localhost` via a
port-forward:

- **`prometheus` MCP server** (`~/.claude.json`, project scope) → `uvx
  prometheus-mcp-server`, `PROMETHEUS_URL=http://localhost:9090`. Gives agents a
  first-class PromQL tool (`mcp__prometheus`). **Requires a Claude Code restart to
  activate**, and a running Prometheus port-forward.
- **`devops/port-forwards.sh`** opens the forwards the MCP servers + `/study-health`
  expect: Prometheus `9090`, AlertManager `9093`, CockroachDB `26257`. Idempotent.
- The `/study-health` helper works today via `kubectl port-forward` + `curl`
  (unique ports) and should prefer the MCP tools once available.

### Connect → read → investigate alerts (agent runbook)

**1. Connect to AlertManager.** No ingress on the raw stack — three ways in:
- **Port-forward (preferred for local agents):** `devops/port-forwards.sh` opens
  `localhost:9093` (AlertManager), `:9090` (Prometheus), `:26257` (CockroachDB).
  Idempotent.
- **In-cluster service:** `prometheus-kube-prometheus-alertmanager.monitoring:9093`
  (what Karma reads).
- **No local tooling?** Exec the AM pod:
  `kubectl -n monitoring exec $(kubectl -n monitoring get pod -l app.kubernetes.io/name=alertmanager -o name | head -1) -c alertmanager -- wget -qO- http://localhost:9093/api/v2/alerts`

**2. Read the CURRENT firing alerts** (state, not history) via the AM v2 API:
```bash
curl -s 'http://localhost:9093/api/v2/alerts?active=true&silenced=false&inhibited=false' \
  | jq -r '.[] | "\(.labels.severity)\t\(.labels.alertname)\t\(.labels.namespace // "-")\t\(.annotations.summary // "")"'
```
Each alert has `.labels.alertname`, `.labels.severity`, `.labels.namespace`
(prod=`vprod`, staging=`vstag`), `.annotations.summary/description`, and
`.status.state`. `amtool alert query --alertmanager.url=http://localhost:9093` is
the CLI equivalent. **Humans:** use the **Karma** board (`https://alerts.vlab.digital`,
Google login) — same data as a live state view; resolved alerts disappear.

**3. Investigate a firing alert:**
- **What it means + fix:** find the alertname in §§3–6 of this doc (runbooks). Every
  alert is documented with its PromQL and remediation steps.
- **Where it's defined / its exact threshold:** the PrometheusRule — `devops/alerts/`
  (broker/app/study/cronjob), `devops/kafka-consumer-health/` (lag),
  `devops/vlab/charts/redis/` (redis). Grep the alertname to find the `expr`.
- **Underlying metrics:** run the rule's `expr` (or narrower) against Prometheus via
  the **`mcp__prometheus`** tool (PromQL at `:9090`).
- **Study/error alerts** (`Platform*`, `Survey*`, `MultiSurvey*`, `Dean*`):
  cross-reference CockroachDB survey states (port-forward `:26257`,
  `mcp__postgres`) and `documentation/study-error-alerting.md`; the `/study-health`
  skill returns a one-shot green/degraded/critical verdict with next steps.

---

## 8. Alert overview, phone push, dashboards (Karma + ntfy + Grafana)

Slack `#vlab-alerts` is a firehose — poor for *overview* when several alerts fire
chronically, and it can't push to a phone selectively. Two OSS, self-hosted pieces
fill the gap (both in the `monitoring` namespace). Full build/rollout plan:
`planning/karma-ntfy-alerting-plan.md`.

**Grafana** joins them as the third browser-facing surface — where you go *after*
an alert, to see magnitude and history. All three now have public hostnames with
Google login; the two auth patterns in use are compared below and in
`devops/grafana/README.md`.

| Host | What | Auth |
|---|---|---|
| `alerts.vlab.digital` | Karma — live alert board | oauth2-proxy (nginx `auth_request`) → Auth0 → Google |
| `grafana.vlab.digital` | Grafana — dashboards | Grafana's own `auth.google` → Google (no broker) |
| `ntfy.vlab.digital` | ntfy — phone push | ntfy's own users/tokens (clients can't do browser OIDC) |

### Karma — the overview board (`devops/karma/`)
[Karma](https://github.com/prymitive/karma) at **`https://alerts.vlab.digital`**
reads AlertManager (`prometheus-kube-prometheus-alertmanager:9093`, **read-only**)
and shows **all** live alerts grouped/collapsed — the at-a-glance state view. Works
in a phone browser, so it's also how you *see everything* on your phone.

- **Auth:** Karma has no built-in auth, so it's fronted by **oauth2-proxy**
  (`devops/oauth2-proxy/`) doing OIDC to **Auth0** (`https://virtuallab.auth0.com/`);
  Auth0's Universal Login shows **"Sign in with Google."** Access is gated by an
  **email allowlist** (`oauth2-proxy-emails` ConfigMap). oauth2-proxy runs in nginx
  `auth_request` mode; two ingresses on the host (`/oauth2/*` open, `/` gated).
- **Auth0 app:** a dedicated **Regular Web Application** (confidential client) — NOT
  the dashboard SPA. Client id/secret live in `devops/alerts/.env-karma`
  (gitignored). Callback `…/oauth2/callback`, logout `https://alerts.vlab.digital`.

### ntfy — phone push for criticals (`devops/ntfy/`)
[ntfy](https://ntfy.sh) at **`https://ntfy.vlab.digital`** pushes to the ntfy phone
app on topic **`vlab-alerts`**. **Only `severity=critical` pushes** (low noise —
everything is still visible in Slack + Karma). Achieved by adding a `webhook_configs`
(ntfy's built-in `template=alertmanager`) to the **`slack-critical`** receiver in
`devops/alertmanager/alertmanager.yaml`, so criticals hit **both** Slack and phone.
The publish token is injected via `secret.env` → `apply.sh` (`${NTFY_TOKEN}`), same
pattern as the Slack webhooks — never committed.

- **Auth (deliberately different from Karma):** ntfy's clients are the **phone app**
  (streaming subscribe) and **AlertManager** (machine publish) — neither can do the
  browser OIDC flow, so ntfy uses its **own** auth (users + tokens + per-topic ACLs,
  `auth-default-access: deny-all`), **not** oauth2-proxy. See `devops/ntfy/README.md`
  for the user/token/access setup.

### Grafana — the dashboards board (`devops/grafana/`)
Grafana at **`https://grafana.vlab.digital`** is the third browser-facing piece on
the cluster, and the one you reach for when an alert tells you *that* something
is wrong and you need to see *how much* and *since when*. It reads Prometheus,
Loki, and prod CockroachDB (via a `PostgreSQL` datasource). Previously
port-forward-only.

- **Auth: deliberately unlike Karma.** Karma has no login of its own, hence
  oauth2-proxy in front reaching Google *through* Auth0 as an OIDC broker.
  Grafana has a first-class OAuth client, so it goes **straight to Google**
  (`auth.google`) — **one** ingress, no `auth_request` annotations, no
  oauth2-proxy, no broker, and real per-user identity instead of one shared
  anonymous session.
- **Who may log in** is enforced in Grafana: a `role_attribute_path` JMESPath
  allowlist plus `role_attribute_strict = true`, which denies any email that
  doesn't map to a role. Adding a teammate means editing that line in
  `devops/prometheus/values.yaml` and running `helm upgrade` — the counterpart to
  Karma's `oauth2-proxy-emails` ConfigMap. Not `allowed_domains`: the team is not
  on one Workspace domain.
- **The OAuth client is created by hand in the Google Cloud Console**, once, and
  that is on purpose. Google has no live API for creating "Sign in with Google"
  web clients (the IAP OAuth Admin API that Terraform used was shut down
  2026-03-19, and needed an org this project doesn't have). Brokering through
  Auth0 *would* make it Terraformable — that design was rejected, because it adds
  a vendor to the critical login path and a standing tenant-admin credential to
  avoid one console form. See `devops/grafana/README.md`.
- **Config lives in `devops/prometheus/values.yaml`**, not in a `grafana` Helm
  release — Grafana is a subchart of `kube-prometheus-stack`. Client id/secret
  arrive as `GF_*` env vars from the `grafana-oauth` secret so they never land in
  the ConfigMap that `grafana.ini` renders into.

### Why not Grafana OnCall
OnCall **OSS is archived** (2026-03-24) and its mobile push/SMS/phone features (which
were Cloud-backed) stopped working for OSS users the same day; push now lives only in
paid Grafana Cloud IRM. Karma + ntfy keeps the whole path OSS + self-hosted.

## 9. Other alert sources (aware, not yet curated)

- **kube-prometheus-stack default rules** are enabled (`defaultRules` in
  `devops/prometheus/values.yaml`). Triage status:
  - `KubeProxyDown` — **resolved**: GKE false positive (kube-proxy healthy, metrics
    not scrapeable). `kubeProxy.enabled: false` added to `devops/prometheus/values.yaml`
    (matching `kubeScheduler`/`kubeControllerManager`); live rule/ServiceMonitor removed.
  - `KubeJobFailed` / `KubeJobNotCompleted` — **replaced**: null-routed in
    `devops/alertmanager/alertmanager.yaml`; superseded by the cronjob-health rules
    in §6 (alert on *repeated* failure only). Rules remain in Prometheus for debugging.
  - `CPUThrottlingHigh` (info; chronic on `kminion` in `default` and
    `gbv-redis-replicas-0` in `vstag`) — **now inhibited**, not muted. It flaps
    constantly (202 firing episodes in the 4 days to 2026-08-04, 65% of all alert
    activity) and the stock `InfoInhibitor` rule exists precisely to swallow it; that
    rule had been lost and is restored (§2). The rule itself is left enabled — if the
    underlying throttling ever matters it will surface alongside a real warning in the
    same namespace.
  - `Watchdog` is an always-on liveness signal (expected) and is null-routed;
    `InfoInhibitor` is plumbing and is **also** null-routed (§2) — it is not an alert
    and must never reach a human.
- **Redis** alerts ship with the redis subchart (`vlab/charts/redis`).

---

## 10. Media object storage capacity — runbooks

Defined in `devops/alerts/templates/media-storage-capacity.yaml`. Thresholds in
`devops/alerts/values.yaml` (`mediaStorage:`). Metrics come from
`devops/minio/servicemonitor.yaml` — **MinIO was not a Prometheus target at all
before media landed**, so these series only exist from that apply onward.

### Why this section exists at all

CSV exports have never needed a capacity alert, because they are bounded by a
server-side **2-day lifecycle rule** (`documentation/exports-storage.md`) — the
footprint is self-limiting, so a growth alert would only ever report normal
operation.

**The `media` bucket has no lifecycle rule and only grows.** That is the design,
not an oversight: an asset URL is permanently readable
(`planning/media-abstraction.md` §4.6), so nothing may expire objects out from
under a published survey. The consequence is that the only thing between the
bucket and a full volume is somebody noticing — which is what these rules are.

Two further facts shape every threshold here:

- **Usable capacity is half of raw.** MinIO runs distributed across 4 nodes with
  EC:2 (2 data + 2 parity shards). `devops/minio/minio.yaml` provisions 4 × 50Gi
  = 200Gi raw ≈ 100Gi usable. The PVC alerts measure **raw**, so 25% raw free is
  already tight in usable terms.
- **Bucket-usage metrics come from MinIO's background scanner**, not from the
  scrape. They move in steps on the order of minutes to hours. Nothing here is a
  real-time gauge, and none of it should be tuned as if it were — hence the long
  `for:` windows.

### MinioPVCSpace
`MinioPVCSpaceLow` (< 25% free, 30m, **warning**) and `MinioPVCSpaceCritical`
(< 12% free, 10m, **critical**), per PVC in the `minio` namespace.

Per-PVC and not summed, deliberately: a distributed erasure set writes shards
evenly, so one volume filling *is* the cluster filling, and an average across
four would hide the first one to go.

More headroom than the Kafka equivalents (20/10) because **Kafka can be recovered
by cutting retention and MinIO cannot** — media has no retention to cut. The only
remedy is a volume expansion, which takes a human.

1. `kubectl -n minio get pvc` — which volume, and how much is actually left.
2. Decide what is consuming it: `minio_bucket_usage_total_bytes` per bucket in
   Prometheus separates media (permanent) from exports (transient, `fly` /
   `staging`). A spike in *exports* is usually a large `full_messages` run and
   will clear within the 1-day window; a rise in *media* will not clear.
3. **Expand, in the repo, not in the cluster.** Raise the
   `volumeClaimTemplates` size in `devops/minio/minio.yaml` and re-apply.
   `standard-rwo` (GKE pd.csi) expands online, so this is non-destructive.
   Do **not** `kubectl edit` the StatefulSet — the change would be reverted by
   the next apply and the wrong value would stay wrong in the file it came from.
4. Note that the replica count is **not** the lever: MinIO cannot resize an
   erasure set. Grow the volumes, or add a second server pool.

### MediaBucketSizeHigh
`minio_bucket_usage_total_bytes{bucket=~"media|media-staging"} > 20Gi` for 1h —
**warning**.

The leading indicator: `MinioPVCSpace` fires when the problem has arrived, this
one fires while there is still time to choose a response. It is an absolute
threshold rather than a growth rate on purpose — the bucket starts empty and
adoption is a step function, so a rate-of-change rule would fire through the
first week of real use and then never again.

**This threshold is v1 and is not calibrated against observed data**, because
there is none: §11.1 measured zero adoption of the media tab. It is derived from
the volume (≈100Gi usable, ≈25Gi of it wanted by exports), so it marks the point
where remaining headroom stops being comfortable, not the point where anything
is wrong. Tune it **upward** as real growth appears; do not lower it to make the
alert feel sensitive.

1. Confirm the trend in Prometheus rather than reacting to one sample — the
   scanner-derived series is steppy.
2. Choose between the two real answers: **expand the PVCs** (above), or **give
   researchers a delete action** (`planning/media-abstraction.md` §11.6 — safe
   now that identity is a UUID: delete the row, delete the object, handles
   cascade).
3. Check the mirror target has room too — a backup that starts failing on a full
   destination is the one failure mode that turns a capacity problem into a data
   loss problem.

### MinioDrivesOffline
`sum(minio_cluster_drive_offline_total) > 0` for 10m — **critical**.

Pages even though nothing is failing yet, and that is the point. The erasure set
tolerates 2 of 4 drives offline and then tolerates nothing; **media is
unrecoverable by construction — we hold the only copy** (Meta offers no download
for an attachment id), so the next failure is permanent data loss rather than an
outage.

1. `kubectl -n minio get pods -l app.kubernetes.io/name=minio` — which replica.
2. `kubectl -n minio logs minio-<n>` and `kubectl -n minio describe pvc data-minio-<n>`.
3. If a node is gone, let the StatefulSet reschedule; MinIO heals the shard.
4. **Do not take a second replica down for maintenance while this is firing.**
   The PDB (`maxUnavailable: 1`) blocks a drain, which is exactly its job — do
   not override it.
5. Verify the `mc mirror` CronJob (`devops/backup/minio-media-mirror.yaml`) ran
   recently. A degraded cluster is the moment the off-cluster copy matters.

---

## 11. Media handle health — runbooks

Defined in `devops/alerts/templates/media-handle-health.yaml`. Thresholds in
`devops/alerts/values.yaml` (`mediaHandles:`). Metrics come from the
**`media_health` collector** in `devops/sql-exporter`, which reads
`chatroach.media_asset` and `chatroach.media_handle` (migration
`24-media-assets.sql`) directly. Design: `planning/media-abstraction.md` §2,
§8.5, §13.

**This is not §10.** §10 watches the *bytes* — MinIO volumes and bucket growth —
and its failures are permanent, because we hold the only copy of an uploaded
file. This section watches the *cache of platform media ids*, whose total loss
costs nothing: you can `DELETE FROM media_handle` at any moment, every send
degrades to a URL send, and the reconciler refills on the next tick (§5). Two
adjacent concerns with opposite blast radii.

### Why these alerts exist, and why none of them page

§8.5 designed a **by-URL send counter** in message-worker as the handle layer's
health signal, on a correct observation: in this design a by-URL send for
dashboard-uploaded media is an *anomaly* and should sit near zero, whereas in a
lazy design it is expected on first send — so a completely broken handle pipeline
would look healthy. That counter is still the right idea and these metrics do not
replace it. But it measures the **symptom**, moving only after a respondent has
already been served the degraded path, and it has nowhere to live yet: **no
application service in this repo exposes `/metrics` at all**, so shipping it means
first standing up a metrics endpoint, Service and ServiceMonitor for
message-worker.

The **cause** is a SQL query. The desired state (§2) is "one fresh handle per
(asset × each of the owner's messaging accounts)", so a fan-out that never
happened is visible the moment the upload returns, and a handle that will be dead
in three days is visible today. These metrics lead the by-URL counter by days.

**Nothing here is `critical`, by explicit decision.** At the moment these fire,
zero respondents are affected and zero messages have failed — what has failed is
an optimisation, silently, and "silently" is the entire reason the rules exist.
§13's table is the argument: every handle-layer failure mode degrades to a URL
send. Escalate one of these only if you can name the respondent-visible
consequence.

### What these metrics cannot see

Worth knowing before reading a clean board as proof that media is healthy:

- **Third-party URLs.** An imgur link in a survey has no asset row (§2 — not
  mirrored, deliberately), so it is invisible here and is a by-URL send forever.
  Not a fault, but it is why the by-URL counter's floor is not zero.
- **Codec-level ineligibility.** §11.5's eligibility invariant holds for size and
  MIME (enforced at upload) and **not** for codecs — an H.265 MP4 passes
  validation and is then refused by WhatsApp. That shows up here, but as a
  missing or dead handle indistinguishable from a reconciler fault without
  looking at the rows.
- **The read path.** If message-worker's handle lookup errors and it treats the
  miss as by-URL (§13's "CRDB slow or down" row), or if `MEDIA_PROVIDERS` takes
  `handle` out of a provider's modes, the rows are perfect and this collector reports perfect health
  while every send degrades. **This is the one failure mode that genuinely
  requires the worker-side counter**, and it is the reason §8.5 should still be
  built eventually.

### Reading the numbers

Seven gauges, all safe at zero — `media_asset` and `media_handle` are empty in
production and stay empty until a researcher uses the media tab (§11.1 measured
zero adoption), so every query is an ungrouped aggregate that returns one row of
zeros rather than no rows at all. Nothing here fires on an empty table.

| Metric | Meaning |
|---|---|
| `media_handles_desired` | (asset × owner's messaging account) pairs — the target state |
| `media_handles_missing` | …of those, the ones with no handle row at all |
| `media_handles_expired` | handles past `expires_at` — should be 0 |
| `media_handles_expiring` | handles inside the 72h refresh margin — the leading indicator |
| `media_handles_dead` | `platform_media_id IS NULL`, migration 24's "known-dead" marker |
| `media_handles` | total rows, **including orphans** for disconnected accounts |
| `media_assets` | total assets — also the media tab's adoption signal |

Three recording rules, read by no alert, exist to size a problem:
`media:handles_missing:ratio`, `media:handles_expired:ratio`, and
`media:handles_orphaned` (= `media_handles - (desired - missing)`). The last is
the only place the reconciler's **prune** half is observable — a reconciler that
refreshes but never prunes looks perfect on every other metric here.

**`media_handles_expiring` is deliberately not alerted on.** The exporter's
margin is set equal to `mediaReconciler.refreshMargin`, so this metric *is the
reconciler's work queue*, counted from the outside — and its healthy steady state
is therefore *non-zero and churning*: with a 72h margin against a 30-day WhatsApp
clock, roughly 10% of handles sit inside the window at any moment — so any
threshold on it would be a guess with no measured background to calibrate
against. The better version of that alert is a *minimum time to expiry* gauge
(`min(expires_at) - now()`, an O(1) seek on the `(expires_at)` index), which
turns "is the set churning?" into a continuous quantity that marches downward
when the reconciler stalls. Add it when there is real data to calibrate it, not
before.

### MediaHandlesExpired
`media_handles_expired > 0` for **6h** — **warning**.

The confirmation, not the early warning. A handle cannot reach `expired` without
first sitting in the 72h refresh margin unrefreshed for the whole margin, and the
reconciler ticks **hourly** (`mediaReconciler.schedule: "17 * * * *"`) — so by
the time this fires it has missed roughly 72 consecutive chances to refresh that
handle, and then another 6.

The threshold is `0` because this is an **invariant, not a rate**: a working
reconciler produces exactly zero expired handles, so unlike almost every other
threshold in this document it is not a v1 guess. The **`for:` carries all the
noise control instead** and is keyed to the tick interval, not to a wall-clock
intuition — 6h is six missed hourly ticks on top of the margin, ~78h of silent
lead time in total. A single failed tick must never alert.

> **If `mediaReconciler.schedule` slows, raise `expiredFor` to match.** On a
> daily schedule 6h is less than one cycle and this alert would report the
> schedule rather than a fault.

1. Is the reconciler running at all? It is the component §11.3 left undecided —
   check the CronJob (`kubectl -n vprod get cronjob`) and its last successful
   run. `CronJobNotSucceeding` (§6) may already be firing for the same cause; if
   so, triage there, this is downstream.
2. Size it: `media:handles_expired:ratio`. A handful out of thousands is a
   partial failure (one account's credentials rotated, one platform refusing);
   everything at once is the job not running.
3. Which handles: connect to CockroachDB read-only and look, rather than guessing
   from the label-free gauge —
   ```sql
   SELECT platform, count(*), min(expires_at), max(expires_at)
   FROM chatroach.media_handle
   WHERE expires_at < now()
   GROUP BY platform;
   ```
   All one `platform` means a platform-side or token problem; both means the job.
4. **No emergency action is required on the messages themselves.** Expired
   handles resolve to a by-URL send. Fix the reconciler and the handles refill on
   the next successful tick — there is nothing to repair by hand, and nothing to
   `kubectl` into the cluster.

### MediaHandleFanoutGap
`media_handles_missing > 0` for **6h** — **warning**.

Assets with no handle for one or more of their owner's connected messaging
accounts, for longer than several reconciler cycles. A gap on its own is
**expected and harmless**: upload fan-out is best-effort and never blocks the
upload response, precisely because the reconciler backfills it (§2). What this
alert detects is the *conjunction* — fan-out failed **and** the reconciler is not
backfilling.

The `for:` is load-bearing rather than defensive here: without it, every single
upload would fire this alert in the window between the response and the next
tick. It also has to outlast a **deferred pass** — the reconciler bounds each run
at `maxActions` / `maxBytes` and pushes the remainder to the next tick, so a
researcher uploading a large library legitimately shows a gap that drains over
several ticks.

1. **Check `media_handles_dead` first.** An asset the platform *refused* should
   appear there (migration 24's `platform_media_id IS NULL` marker), not here.
   `dead` means "we tried and were told no"; `missing` means "nobody tried".
2. Is this a new researcher or a newly connected account? A researcher who
   connects a fourth page after uploading legitimately shows a gap until the next
   tick — §2's "new account" reconciler case. That is the system working.
3. Which pairs are missing:
   ```sql
   SELECT u.email, c.entity, count(*)
   FROM chatroach.media_asset a
   JOIN chatroach.users u ON u.id = a.userid
   JOIN chatroach.credentials c
     ON c.userid = a.userid
    AND c.entity IN ('facebook_page','whatsapp_business')
   LEFT JOIN chatroach.media_handle h
     ON h.asset_id = a.id AND h.account_id = c.key
   WHERE h.asset_id IS NULL
   GROUP BY 1, 2 ORDER BY 3 DESC;
   ```
   One researcher and one entity is a credentials/token problem for that account.
   Spread across everyone is the reconciler.
4. ⚠️ **Do not raise `missingThreshold` as a first response.** The one legitimate
   cause of a permanent non-zero floor is a codec-ineligible asset (§11.5), and
   the design's answer to that is for the reconciler to record the refusal as
   `platform_media_id = NULL`, moving the row into `media_handles_dead`. **A
   stuck floor here means the reconciler is not writing the dead marker** — fix
   the reconciler. The knob is for a floor you have consciously decided to live
   with.

---

## 12. Payment health — runbooks

> Rules: `devops/alerts/templates/payment-health.yaml`.
> Thresholds: `devops/alerts/values.yaml` → `payments:`.
> Metrics: **dinersclub's own `/metrics`** (`dinersclub/metrics.go`), scraped via
> `dinersclub/chart/templates/servicemonitor.yaml`.
> Design: `planning/payment-failure-handling.md` §0,
> `documentation/payment-recovery.md`.

### Why this section is different from every other one here

Every other alert in this document reads a metric derived from something the
platform **wrote down** — sql_exporter querying CockroachDB, kminion reading
consumer offsets, MinIO reporting its own bucket sizes. That works because the
failures they watch leave a trace: an error state, a lagging offset, a full disk.

Payment failures stopped leaving one. Since `dinersclub/classify.go`, a payment
failure classified `transient` or `precondition` sends **no external event at
all** — deliberately, so the respondent stays parked in `WAIT_EXTERNAL_EVENT`
and dean can re-drive the payment for up to 14 days. Nothing is written, so
there is nothing to query.

That silence is the feature and it is also the risk. **An empty researcher
wallet — the single largest payment failure mode on this platform, 34% of all
recorded failures — now produces no row, no error state, and no respondent
complaint.** These alerts are the only thing that notices.

**Every rule here is scoped to `namespace="vprod"`** (`payments.namespace` in
`devops/alerts/values.yaml`). Prometheus is a singleton across `vprod` and
`vstag` and a ServiceMonitor scrape carries a `namespace` label, so both
environments report into the same series. Unscoped, these rules would break in
both directions at once: staging's sandbox wallet running dry would page the
platform owner, and — far worse — **a staging deployment would satisfy
`absent(dinersclub_up)` and mask a production scrape that had stopped**, which
is the one failure this section exists to catch.

The recording rules keep `namespace` in their `by()` clause instead: they exist
to be looked at, and seeing both environments there is useful.

Two consequences worth internalising before triaging anything here:

- **A missing metric is a failure, not a gap.** `DinersClubMetricsMissing` pages
  for exactly that reason. If the scrape stops, `PaymentWalletEmpty` does not
  get louder, it stops existing.
- **Nothing here is respondent-visible when it fires.** Every alert in this
  section describes money not arriving, quietly. Nobody is going to complain and
  escalate it for you; that is what makes the time-to-human the whole game.

### PaymentWaitingOverdue
`sum by (provider) (survey_payment_waiting_overdue) > 0` for **15m** — **warning**.

Respondents parked on a `payment:*` wait whose wait started between 15 minutes
and 14 days ago, from sql_exporter's `survey_payment_waiting_overdue` (labelled
by researcher, survey, shortcode and page, so the series names who is affected).
Waits that started more than 14 days ago are not counted.

Unlike every other rule in this section it reads the respondent's state, not
dinersclub's counters, so it also catches a payment that is stuck without
dinersclub reporting any failure.

When it was written (2026-12-02) it would have fired at once: 6 Girl Effect
DingConnect waits between 5.5 hours and 11.6 days old, retried by dean daily.
A further 24 waits had started more than 14 days earlier (17 SSO Morocco, 2 LAC
Argentina, 5 Girl Effect) and are outside it.

Diagnosis: the payments row of the live-traffic dashboard, then
`PaymentWalletEmpty` and `PaymentsDeferredByProvider` below.

### PaymentWalletEmpty
`increase(dinersclub_payment_results_total{code=~"INSUFFICIENT_BALANCE|InsufficientBalance"}[1h]) > 0`
by provider, for **10m** — **critical**, routes to `#vlab-alerts-critical`.

> **Two spellings, and the reason matters.** dinersclub synthesises
> `INSUFFICIENT_BALANCE` for Reloadly and giftcards, but keeps DingConnect's own
> code verbatim — `InsufficientBalance`. Until 2026-09-10 this rule matched only
> the snake spelling, so the one payment alert that **pages** was blind to every
> DingConnect wallet, and `recoveryByCode` missed it the same way — a DingConnect
> empty wallet took the permanent default and told the respondent their payment
> had failed. Both are fixed. When adding any DingConnect code anywhere, check
> the spelling in `go-dingconnect/errors.go` first.

**A researcher's provider wallet is empty and respondents who finished a survey
are not being paid.** This is the alert the whole payment-recovery workstream
was built to produce.

The threshold is `0` as an **invariant, not a rate**: one occurrence is one
person owed money that is not there. It never self-heals — no retry, no backoff
and no amount of dean patience refills an account — so the alert is really
asking *has a human been told*, and any non-zero answer is yes.

**The respondent has not been told, on purpose.** dinersclub withholds this
failure so they stay in `WAIT_EXTERNAL_EVENT`; dean re-drives the payment every
6h for 14 days. Top the account up inside that window and **everyone parked is
paid automatically**, having never learned anything went wrong. Miss it and
those payments are lost silently.

1. **Which account.** The counter carries `provider`, not the credential — a
   deliberate limit, since the alternative is researcher identifiers in metric
   labels. Find it in the database:
   ```sql
   SELECT u.email, c.entity, c.key
   FROM chatroach.credentials c
   JOIN chatroach.users u ON u.id = c.userid
   WHERE c.entity = 'reloadly'
      OR (c.entity = 'secrets' AND c.key = 'DINGCONNECT_API_KEY');
   ```
   **The two providers are not stored the same way, and `entity = 'dingconnect'`
   matches nothing.** Reloadly has its own `entity`; DingConnect is a generic
   secret, `entity = 'secrets'` with `key = 'DINGCONNECT_API_KEY'` (see
   `TestDingConnectAuth_ReadsGenericSecret`). A query that looks only for an
   entity named after the provider returns zero rows for DingConnect and reads
   as "no such account" rather than as a wrong query. There are ~13 Reloadly
   accounts and (2026-09-11) 2 DingConnect keys, so this is a short list, not a
   search.
2. **Size the backlog** — how many people are waiting on this money:
   ```sql
   SELECT count(*) FROM chatroach.states
   WHERE current_state = 'WAIT_EXTERNAL_EVENT'
     AND state_json->'wait'->'value'->>'type' LIKE 'payment:%';
   ```
3. **Get the wallet funded.** It is the researcher's account and their top-up;
   the platform owner's job here is to make sure they know, quickly.
4. **Confirm recovery.** After the top-up, dean's next sweep (`0 */6 * * *`)
   re-drives the parked payments. Watch
   `payment:results:rate5m{outcome="success"}` climb and the alert resolve an
   hour after the last failure.

> **Do not "fix" this by reclassifying `INSUFFICIENT_BALANCE` as `respondent`** so
> respondents get told. That converts a recoverable delay into a permanent
> failure for every parked person at once, and it is precisely the behaviour
> this design replaced.

### PaymentsDeferredByProvider
`increase(dinersclub_payment_results_total{outcome="failure", recovery="transient"}[15m]) > 5`
by provider, for **30m** — **warning**.

A payment provider is failing repeatedly with retryable errors. Nobody has to do
anything and it usually clears on its own, which is why this is a warning and
the wallet is a page.

It exists because of a specific blind window: dinersclub's in-process retry
budget is **60s** and dean's grace period is **2h**. Between those two numbers
payments are silently deferred and every other signal looks healthy — no error
states, no failed sends, no complaints. This is the only thing that reports the
window is open.

1. Is the provider actually down? Check their status page before assuming the
   classifier is wrong.
2. Size it with `payment:withheld:rate5m` and compare against
   `payment:results:rate5m` — a provider failing 100% of calls is an outage, one
   failing 5% is an operator-level problem for particular numbers.
3. **No respondent action and no manual replay.** Payments deferred here are
   re-driven by dean from 2h onward. Confirm recovery the same way as above.
4. If it persists for hours, the question is whether dean's 2h grace is right
   for this failure mode, not whether dinersclub should retry harder —
   `planning/payment-failure-handling.md` §5.2.

**THRESHOLD IS v1 WITH NO MEASURED BACKGROUND.** These counters did not exist
before this change, so unlike most thresholds in this document it is not
calibrated against observed data. Watch `payment:withheld:rate5m` for a week and
retune — and prefer lengthening `transientFor` to raising the count.

### PaymentUnclassifiedErrorCode
`increase(dinersclub_unclassified_error_codes_total[6h]) > 0`
by provider and code, for **15m** — **warning**.

A provider returned an error code that `recoveryByCode` in
`dinersclub/classify.go` does not know. It defaulted to `precondition`, so **the
failure was withheld: the respondent was told nothing and is parked** in
`WAIT_EXTERNAL_EVENT`. A code nobody has looked at says nothing about the
respondent's number, so asking them for another one would be a guess.

This alert is not measuring a fault rate. It is asking someone to add a row to a
table, and the threshold is `0` for that reason. If it fires often, the
frequency is itself the finding.

1. Read the code and decide what it means. The provider's docs are the source;
   the dinersclub line `{"msg":"unclassified payment error code",...}` gives
   the `provider`, `error_code`, `user_id` and `payment_id`; the provider's
   message for it is in that respondent's state (`e_payment_*`), not in the
   log.
2. Add it to `recoveryByCode` **and to the table in `classify_test.go`** — the
   test asserts that every code in the map is pinned there, so an unpinned
   addition fails the build. That is intentional: a code's class changes what a
   respondent is told, so it should never move as a side effect.
3. **If the code means the number cannot be paid, classify it `respondent`.**
   Until the row exists those respondents stay parked, and dean's re-drive draws
   the same refusal each time. Once it is deployed, the next re-drive delivers
   the failure and the form can ask them for another number. If it is transient
   or a precondition nothing was lost: they are still in the wait and dean
   re-drives them.

### PaymentsBlockedByConfiguration
`increase(dinersclub_payment_results_total{outcome="failure", recovery="precondition", code!~"INSUFFICIENT_BALANCE|InsufficientBalance|PIN_DRIFT|AMOUNT_CURRENCY_MISMATCH|NO_PIN_FOR_OPERATOR|unclassified"}[6h]) > 3`
by provider and code, for **30m** — **warning**.

Something on our side of the wire is refusing payments: a malformed payment
block, a missing secret, an amount the provider will not send, revoked
credentials, DingConnect's rate limit. It is every `precondition` code that has
no alert of its own — the wallet, pin drift and unclassified codes are excluded
because `PaymentWalletEmpty`, `PaymentPinDrift` and
`PaymentUnclassifiedErrorCode` cover them.

**The respondent cannot fix any of these, so they were told nothing** and are
parked in `WAIT_EXTERNAL_EVENT`. A form's only answer to a delivered failure is
to ask for another phone number, which would be the wrong question here. None of
these self-heal and none leave a trace in state, so this alert is the only place
they are seen.

The window is 6h because dean re-drives a parked respondent every 6h, so a
standing fault keeps the count up. The threshold is above `0` so one malformed
test payment stays quiet.

1. The `code` label says what is wrong; `recoveryByCode` in
   `dinersclub/classify.go` says what each code means, and the dinersclub log
   line `{"msg":"payment failure withheld",...}` carries the `user_id`,
   `provider` and `error_code` alongside it.
2. **Decide whose it is.** `AUTH_ERROR` / `AuthenticationFailed` is the
   researcher re-authorising. `IMPOSSIBLE_AMOUNT`, `INVALID_AMOUNT*`,
   `INVALID_SKU_CODE`, `INVALID_PAYMENT_DETAILS` and the JSON codes are the
   survey's payment block. `MISSING_SECRET`, `INVALID_PROVIDER` and
   `BAD_HTTP_REQUEST` are credentials or deployment configuration.
   `RateLimited` is DingConnect throttling **or** a per-account-number fraud
   rule, and it does not say which; it is never retried in-process, only by
   dean.
3. Size the backlog with the query under `PaymentWalletEmpty`, narrowed to the
   provider's wait type (`payment:<provider>`).
4. **A fix outside the form pays everyone parked** on dean's next sweep
   (`0 */6 * * *`): credentials, a secret, the provider list. **A fix to the
   payment block does not**, for the reason given under `PaymentPinDrift` step 4:
   the re-drive rebuilds the payment from the form version the respondent
   started on. Bail those respondents into the corrected form
   (`documentation/bail-systems.md`).

### PaymentPinDrift
`increase(dinersclub_dingconnect_pin_drift_total[6h]) > 5` by reason, for
**30m** — **warning**.

A DingConnect payment declares what the respondent should **receive** and pins
the SKU/SendValue that delivers it. DingConnect's commission rates move, so a
pin that was right when the survey was written drifts until it delivers
something else — and dinersclub refuses the payment rather than silently paying
the wrong incentive (`planning/dingconnect-amount-resolution.md`).

**Refusing is correct. Being invisible was not.** `PIN_DRIFT`,
`AMOUNT_CURRENCY_MISMATCH` and `NO_PIN_FOR_OPERATOR` are classified
`precondition`, so the failure is withheld: the respondent is told nothing,
stays parked, and no state records the code. Nothing self-heals: until
the researcher re-declares the pin, **every** respondent reaching that payment
point fails. On 2026-09-10 this was 51 refused payments over 48h on vprod — the
single largest DingConnect failure mode — with no alert watching it.

1. The dinersclub log line carries everything you need: the SKU, what it now
   delivers, and the window the survey declared. E.g. *"pinned SkuCode
   BO_NV_TopUp at SendValue 2.75 now delivers 27.33 BOB, outside the declared
   window 11-17 BOB; a commission rate has moved"*.
2. Find the affected form. A withheld failure writes nothing to `md`, so look
   for the form whose respondents are parked on a DingConnect payment:
   ```sql
   SELECT current_form, count(*), max(updated)
   FROM states
   WHERE current_state = 'WAIT_EXTERNAL_EVENT'
     AND state_json->'wait'->'value'->>'type' = 'payment:dingconnect'
   GROUP BY 1 ORDER BY 3 DESC;
   ```
   This counts everyone waiting on DingConnect, not only drift; the drift
   lines tie a form to it: `{container="dinersclub"} | json | error_tag="PIN_DRIFT"`
   gives each drifted payment's `user_id`, `payment_id` and `reason`.
3. **This is the researcher's to fix, not ours.** The pin has to be re-declared
   against the current catalogue. `reason="out_of_window"` means the SendValue
   still resolves but delivers outside the declared tolerance;
   `reason="sku_missing"` means the pinned SKU is gone entirely. Widening the
   declared tolerance is the wrong fix — it buys quiet by accepting an incentive
   nobody chose. The structural answer is `on_drift: "resolve"`, which is
   **accepted as config but not implemented** (`dinersclub/dingconnect.go:330`
   rejects it); if this alert becomes routine, implementing it is the work.
4. **Respondents already refused are not recovered by re-declaring the pin.**
   They are still parked and dean re-drives them every 6h, but the re-drive
   rebuilds the payment from the form version the respondent started on
   (`replybot/lib/typewheels/transition.js` resolves the form at
   `md.startTime`; `MAKE_PAYMENT` in `machine.js` reads the payment block from
   it), which carries the same stale pin. The corrected pin is a new version
   that only new respondents get. That is by design, and the recovery is a
   bail (`documentation/bail-systems.md`): once the pin is re-declared, move
   the parked respondents into the corrected form, where they enter on the
   current version. Count them first to size the bail. On WhatsApp a bail's
   first message to anyone outside the 24-hour window must be an approved
   template (`documentation/whatsapp-templates.md`).

### DinersClubProcessingFaults
`increase(dinersclub_processing_faults_total[30m]) > 10` by stage, for **15m** —
**warning**.

Faults in dinersclub itself — a malformed Kafka message (`stage="parse"`), a
database that will not answer (`stage="user"`), a botserver refusing results
(`stage="send"`) — as opposed to payments being declined.

**This metric replaces a pod restart.** Every one of these used to call
`log.Fatalf`, which meant the signal was "dinersclub is crash-looping" and a
single poison message was an unbounded loop making zero progress (2026-08-17).
`checkError` now commits the batch and carries on, which is correct — nothing
was sent, so respondents stay parked and dean re-drives — but the cost is that
**dinersclub can be failing every single message while looking perfectly healthy
to Kubernetes.** Nothing else notices.

1. Read the logs; the stage label says where to look.
2. `stage="parse"` on its own is usually one bad message and is self-limiting —
   the batch commits past it. Sustained parse faults mean an upstream producer
   changed shape.
3. `stage="user"` or `stage="send"` at volume is a dependency being down
   (CockroachDB, hermes), not a dinersclub bug. Check those first.
4. Payments are not lost while this fires: respondents stay in the wait and dean
   re-drives. It becomes urgent when it is still firing near dean's 14-day
   horizon.

### DinersClubMetricsMissing
`absent(dinersclub_up{namespace="vprod"}) == 1` for **30m** — **critical**.

**Prometheus is no longer scraping dinersclub.** It pages, and the reasoning is
the entire design of this section: every alert above reads this endpoint, and
the failures they watch write nothing anywhere else. While this is firing, an
empty wallet can drain dean's whole 14-day window with nothing at all to show
for it. A missing signal that guards a silent failure has to be treated as the
failure.

It keys on `dinersclub_up` rather than on the payment counter for a specific
reason: **a Prometheus `CounterVec` with no observations exports no series at
all**, so a healthy dinersclub that has simply had no payments to make publishes
no `dinersclub_payment_results_total`. At this platform's traffic that is an
ordinary hour, and `absent()` on the payment counter would page for quiet.
`dinersclub_up` is unconditional.

1. Is the pod running? `kubectl -n vprod get pods -l app.kubernetes.io/name=dinersclub`
2. Is the Service there? `kubectl -n vprod get svc gbv-dinersclub-metrics`
3. Is the ServiceMonitor there, and is Prometheus using it?
   `kubectl -n vprod get servicemonitor gbv-dinersclub`, then check the target in
   Prometheus (§7 for how to reach it as an agent).
4. **Check whether someone set `dinersclub.metrics.enabled: false`** in
   `devops/values/<env>.yaml`. That is a supported switch and it silently
   disables every alert in this section — which is why it is called out in the
   values file itself.
5. If `dinersclub_up` exists but only for `vstag`, this alert is doing its job:
   the namespace scope is what stops a staging pod from standing in for the
   production one.

---

## 13. Recruitment arrival health — runbooks

Full background: `documentation/recruitment-arrival-health.md`. In short — every
other alert in this document measures what happens to a conversation once it
exists. These two measure whether it started in the right place, which nothing
here could see before.

### Why an arrival alert needs a gate

"People landed on the fallback form" is not a fault on its own. Anyone who
messages a page organically has no ref, so `md.form` falls through and they land
on form `305` by design — measured ~1,771 arrivals/24h on prod 2026-08-18. Both
alerts below therefore key on something that makes the arrival *unambiguously*
wrong, not on the raw count.

### RecruitmentAdArrivalsInFallback

**Signal:** `sum by (survey, platform) (survey_arrivals{window="1h", shortcode="305", ad_id="present"}) >= 2` for 30m

Someone clicked an ad and was routed into the fallback survey instead of the study
that paid for them. They are answering another researcher's questions and will
reach `END` looking like a completion, so nothing downstream will flag them. This
is the VIR-19 shape.

**Healthy value is zero.** The threshold is 2/30m only so a single hand-edited
WhatsApp prefill cannot page.

1. **Which study owns the ads on that platform right now?** The `platform` label
   tells you the channel; the `survey` label is the *fallback's* survey, not the
   study at fault, so this needs vlab's side: which studies have ACTIVE ad sets
   with that `destination_type`.
2. **Read a raw arrival.** Find recent fallback arrivals carrying an ad id:
   ```sql
   SELECT userid, pageid, platform, current_form, ad_id, form_start_time
   FROM states
   WHERE current_form = '305'
     AND ad_id IS NOT NULL
     AND form_start_time > now() - INTERVAL '2 hours'
   ORDER BY form_start_time DESC;
   ```
   Then pull the raw webhook for one of those userids from `messages` and look at
   what the referral actually carried.
3. **The three usual causes**, in order of likelihood:
   - the creative's routing token is missing or malformed for that channel;
   - the ad set's `destination_type` opens a channel whose creative carries no
     token — classically a multi-destination ad whose second arm was never
     configured;
   - the shortcode in the ref does not exist as a survey (check `surveys`).
4. **Escalate to vlab.** Every cause above is fixed by republishing the ad, not by
   anything in fly. Fly is reporting correctly; the ad is wrong.

**Coverage caveat — do not read silence as health.** This only sees arrivals
carrying an ad id: effectively all WhatsApp CTWA arrivals, but only ~31% of
Messenger ad entrants (2,475 of 7,983 measured over 30 days to 2026-08-18),
because Meta sends the referral webhook for only that share. A quiet alert does
not prove there is no misroute on Messenger.

### RecruitmentRefDecodeErrors

**Signal:** `sum by (form) (survey_error_states{error_tag="REF_DECODE"}) >= 3` for 30m

Respondents arrived with an encoded recruitment ref (`r.<base64url>`) that would
not decode. Because that ref is the only carrier of the survey shortcode, replybot
cannot tell which survey they wanted, so it puts them in an ERROR state rather
than guessing — guessing would mean the fallback survey and the failure above.

**Healthy value is zero.** vlab mints these refs.

1. **Check whether it is one study or many.** The `form` label here is the
   *fallback* or `(none)`, since decoding is what failed — so group by page
   instead:
   ```sql
   SELECT pageid, platform, count(*)
   FROM states
   WHERE error_tag = 'REF_DECODE'
     AND to_timestamp((state_json->'error'->>'ts')::FLOAT8 / 1000)
         > now() - INTERVAL '2 hours'
   GROUP BY 1, 2;
   ```
   One page → one study's ads. Many pages → a bad encoder deploy in vlab.
2. **Get the ref that failed.** The raw webhook in `messages` for one of those
   userids carries the token. Decode it by hand to see how far it gets:
   `node -e "console.log(require('./replybot/lib/typewheels/utils').decodeRecruitmentRef('<token>'))"`
   The thrown message names which check failed — alphabet, canonical length,
   version, shortcode length, or empty shortcode.
3. **Messenger vs WhatsApp matters.** On Messenger the ref is untamperable, so any
   failure there is *ours* — a broken encoder or a truncated creative, and urgent.
   On WhatsApp the ref sits in the respondent's compose box and can be edited
   before sending, so a low single-digit background is expected and benign.
4. **v1 thresholds, no measured background.** No study used the encoded format
   when this shipped. If it fires steadily at a low number on WhatsApp only, that
   is probably the hand-edit floor — recalibrate rather than chase it.

## 14. Loki storage capacity — runbooks

Rules: `devops/alerts/templates/loki-storage-capacity.yaml`. Both watch the one
Loki volume, `storage-loki-0` in `monitoring` (50Gi).

Loki is the only store of workload logs, and a full volume stops ingestion with
no error anyone sees. Unlike MinIO, Loki can be recovered by cutting retention:
the compactor deletes everything older than `retention_period`
(`devops/loki.yaml`, 60 days).

### LokiPVCSpaceLow
### LokiPVCSpaceCritical
`LokiPVCSpaceLow` (< 20% free, 30m, **warning**) and `LokiPVCSpaceCritical`
(< 10% free, 10m, **critical**).

1. Find what grew. In Grafana, `sum by (container) (bytes_over_time({namespace=~"vprod|vstag"}[1h]))`
   shows the heaviest writers. Fly services write about one line per unit of work
   (`documentation/logging.md`); a container far above its usual volume is the
   cause, and the fix is in its log calls.
2. Buy room **in the repo**: lower `loki.config.limits_config.retention_period`
   in `devops/loki.yaml`, or raise `loki.persistence.size`, then apply with the
   `helm upgrade loki …` in `devops/LOGGING.md`. The compactor applies a shorter
   retention within one compaction cycle plus `retention_delete_delay` (2h).
3. Set retention back once the source is fixed.
