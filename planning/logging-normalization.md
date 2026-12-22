# Logging normalization across Fly

**Status:** approved plan, 2026-12-01. Decisions are in
[§7](#7-decisions-2026-12-01). Step 0's retention is live; steps 1–8 are not
started.

**Why now:** since 2026-12-01 Cloud Logging no longer ingests `k8s_container`
logs (`infra/envs/prod/logging.tf`), which leaves Loki as the only store of
workload logs. Today Loki is
hard to search, mostly because of replybot, and it holds participant phone
numbers.

Read first: `devops/LOGGING.md` (on `docs/logging-and-doc-corrections`, not yet
on `main`), `devops/loki.yaml`, `planning/gcp-cost-reduction.md` § A (on
`docs/gcp-cost-review`), `documentation/event-envelope.md`.

---

## 1. Findings

All numbers are from Loki, `vprod`, for the 24 h ending **2026-12-01 12:00 UTC**,
unless a row says otherwise. "Raw bytes" means Loki's `bytes_over_time`, which
counts line text only. A Cloud Logging entry adds about 600 B of metadata per
line, which is why replybot is 74% of the raw bytes here but 86% of the Cloud
Logging bill. **The bill grows with the number of lines, not with bytes.**

### 1.1 Volume by container

| Container | Lines/day | Raw bytes/day | B/line | What the lines are |
|---|---:|---:|---:|---|
| `replybot` (8 pods) | **38,048,685** | **1.62 GB** | 43 | `EVENT:`/`STATE:`/`REPORT:` dumps, about 116 lines for each event |
| `message-worker` (3) | 1,394,714 | 224 MB | 161 | 91% are plain-text `[MESSENGER-CLIENT]` `fmt.Printf` traces |
| `db` (CockroachDB) | 1,003,936 | 267 MB | 266 | pebble `sstable deleted` at INFO |
| `exodus` (executor + API) | 359,698 | 40 MB | 112 | 166,506 `Bail X not ready to execute` lines, each paired with a `Processing bail:` line |
| `dashboard` | 37,765 | 1.7 MB | 45 | morgan `GET /health 200` |
| `scribble` (4 deploys) | 25,063 | 1.5 MB | 60 | `Consumed N messages as batch from Kafka` |
| `dinersclub` | 575 | 43 KB | 74 | the same spine line, plus payment warnings |
| `dean` (5 cronjobs) | under 300 | — | — | `Dean successfully sent N new events`, one per run |
| `hermes`, `formcentral`, `media-proxy`, `gbv-facebot` | **0** | 0 | — | silent. Pods are 36 days old; hermes's last line is from 2026-11-10 |

replybot is **93% of all vprod lines**. `vstag/db` writes another ~40,000 lines
an hour. In the hour sampled at 17:00 UTC, Loki's own `monitoring/loki` came
second (59 MiB/h), but that hour was inflated by this investigation's queries
(Loki logs every query) and by a Loki restart. Over 24 h Loki wrote 20 MB.

### 1.2 replybot: what the dumps are

`lib/index.js:83-95` calls `console.log` on the raw event string, the state
object and the report object for every event. Node's `util.inspect` prints the
two objects across many lines and cuts anything deeper than depth 2 to
`[Object]` or `[Array]`.

| Measure | Value |
|---|---|
| Events/day (`EVENT:` lines) | 327,312 (`STATE:` 327,312, `REPORT:` 327,310) |
| Lines per event | ~116 |
| Raw bytes per event | ~4.9 KB |
| One pod-minute sample (`6jhvg`, 12:00 UTC) | 4,026 lines for 42 events: REPORT 2,099 lines, STATE 1,885, EVENT 42. Bytes split about evenly, since `EVENT` is one long JSON line |
| Lines/day holding a payout phone number (`e_payment_*_number:`) | **143,854** |

The dumps cost the most and are also the least useful:

- **One event is spread across ~116 Loki entries, so no query can return it
  whole.** Concurrent spines interleave other events' `EVENT:` lines inside a
  `STATE:` dump.
- **The user id is not in the `STATE:` lines.** Searching for an active user's
  id over one hour matched **1 line**: their `REPORT` header. Their state
  appears only in lines that carry no id.
- **The dumps lose data.** Outbound messages print as `message: [Object]`, and
  `externalEvents[].source` and `payload` print as `[Object]`.
- **They duplicate durable records.** The raw event is in `chatroach.messages`.
  The state goes to `states` through scribble, and errors go to
  `machine_report` events. The logs add nothing that the database does not
  already hold better.
- **They hold PII.** `qa` contains free-text answers, including typed phone
  numbers. `md` contains payout phone numbers, `custom_identifier` and hidden
  fields. For WhatsApp, `user_id` itself is the participant's phone number
  (`documentation/event-envelope.md`).

`lib/responses/debugger.js:71-76` has similar dumps, but it is a local CLI that
replays one participant from the database (README, "Code map"). It never runs
in the cluster, so it adds no volume and can stay as it is.

Other replybot output follows a pattern worth keeping: greppable tags, such as
`EVENT_PLATFORM_GUESSED`, `EVENT_ACCOUNT_MISSING`, `HISTORY_LIMIT`, the
`TUPLE_MISSING` tag, `MISSING_CONVERSATION_ON_REPORT` and
`[FIRST_PARTY_URL_INCOMPLETE]`, written as `console.warn(TAG, msg,
JSON.stringify(details))`. All of them logged 0 lines in the window. The
`catch` in `index.js:115-120` (`Error from ReplyBot`) also logged 0 lines.
When it fires, it writes `util.inspect(event, depth 8)` and a stack across
several lines.

### 1.3 Per-service inventory

| Service | Lang | Library / format | Levels | Context fields today | Multi-line? | Notes |
|---|---|---|---|---|---|---|
| replybot | Node 22 | `console.*`, plain text and `util.inspect` | log/warn/error only | none as fields. `user`/`page`/`platform` appear in the REPORT dump | **yes**, every event | 24 call sites in `lib/` |
| message-worker | Go | zap `NewProduction()` JSON **plus** 23 `fmt.Printf` in `messenger_client.go` | info/warn/error, debug unused | `event_id`, `event_type`, `partition`, `offset`, `command_id`, `user_id`, `platform_account_id`, `topic`, `key` | no, but mixed formats | `ts` is an epoch float. zap's production config **samples** (after 100 identical messages per second it keeps every 100th). `command processed successfully` logs the whole command `value`, message text included. `Marshaled request` (158,342/day) logs every outbound body |
| media-proxy | Go | zap JSON | info/error | `key` | no | silent in prod |
| dean | Go | stdlib `log`, plain text | none | none | no | 3 call sites. Logs **nothing per user**, so "what did Dean send to X" cannot be answered from logs |
| scribble | Go | stdlib `log` | none | none | no | `log.Fatalf` on write errors (README) |
| dinersclub | Go | stdlib `log` | none | `user %s` inside messages | **yes** | `http_provider.go:154-156` logs `httputil.DumpRequestOut(req, true)` on every HTTP-provider payout: headers and body **after secret interpolation**, so secrets end up in Loki (`dinersclub/README.md`, b8299ab9). 0 such lines in this window because no HTTP-provider payouts ran |
| exodus | Go | stdlib `log`, plain text. The API's echo access log is JSON | none ("Warning:" prefix) | `user=`, `account_id=`, `platform=` inside messages (`sender.go`) | no | logs every bail on every one-minute tick |
| linksniffer | Go | stdlib `log` | none | `[LINKSNIFFER_*] id= account= platform=` key=value | no | good tag discipline |
| formcentral | Go | stdlib `log` | none | none | no | `log.Fatal` only |
| hermes | Rust | `tracing-subscriber` fmt, **ANSI colour codes on**, plain text | yes | `key` on delivery failure. Tags `[ERR]`, `[DROP]`, `[NO_USER]`, `[NO_CONVERSATION*]`, `[INCOMPLETE_CONVERSATION]`, `[STANDBY]` | no | `[DROP]`/`[STANDBY]`/`[NO_CONVERSATION_*]` print the whole webhook body (WhatsApp sender number and profile name) |
| dashboard-server | Node | morgan `tiny` and `console.error(err)` | none | none | **yes** (error stacks) | 47 `console.error` call sites. `/health` is most of its output |
| exporter | Python | stdlib `logging.basicConfig(INFO)` → `INFO:exporter:msg` | yes | `export_id` and `survey` inside f-strings | yes, on tracebacks | |
| botserver, facebot, moviehouse | Node | `console.*` | — | — | — | botserver runs nowhere (envelope doc). moviehouse logs to the browser console only, not the cluster |
| CockroachDB | — | crdb log format | yes | — | no | about 1M INFO lines/day of storage-engine chatter |

### 1.4 Loki today

| Item | Value |
|---|---|
| Version | `loki-stack` 2.6.5 → Loki and promtail **2.4.2**, boltdb-shipper, schema v11, single binary |
| Labels | `namespace`, `container`, `pod`, `app`, `job`, `stream`, **plus `component`, `node_name`, `filename`**, and `topic`/`partition`/`group` on `job="kafka"`. LOGGING.md lists only the first six |
| Promtail pipeline | `cri: {}` only. No JSON parsing, no multiline handling, no drops |
| Disk | 20.3 GB used of 48.9 GB after 61 days (since the 2026-10-01 reinstall), so **~0.33 GB/day** compressed, from about 2.6 GB/day of raw lines (~8× compression) |
| Retention | **Changed today.** Helm revision 2 (17:23 UTC 2026-12-01) sets `retention_period: 2160h` (90 days) with the compactor. The values come from the **uncommitted** `devops/loki.yaml` in `../fly-gcp-cost-review`. Until then no retention was set |
| `max_entries_limit_per_query` | 5000. One replybot pod writes ~4,000 lines a minute, so **one request returns about one pod-minute** of replybot |
| Query speed | A one-hour substring search for a user id over `vprod/replybot` took 6.4 s. **Two 24 h regex queries over vprod timed out** (no answer after 280 s) |

### 1.5 Gaps between docs and code or live state

| Doc says | Reality |
|---|---|
| LOGGING.md: Loki has "no retention" | true until 17:23 UTC today. Now 90 days, set from an uncommitted file |
| `gcp-cost-reduction.md` quick win 3: "Retention is 720h (30 days)" | never true. The 2022 values and the 2026-10 reinstall set no retention |
| LOGGING.md label list | omits `component`, `node_name`, `filename` |
| LOGGING.md: "`replybot`, `dean` and `dinersclub` belong to Fly" | `container="dashboard"` is **both** Fly's `gbv-dashboard` and vlab's `vlab-dashboard`. Tell them apart with `app` |
| Task brief: "`debugger.js` has similar dumps" | it does, but it is a local CLI and adds no production volume |
| `planning/platform-guess-expiry.md` gates G1, G2 and G5 | rely on `kubectl logs ... \| grep` over the replybot dumps (`"source":"synthetic"` inside the `EVENT:` line, `User without metadata` and `token not found` inside the `REPORT` dump). **Removing the dumps breaks these gates.** They must be rewritten as LogQL over the new summary line (§5 step 1) |
| hermes README: "greppable log tags" | true, but the lines have ANSI escapes around level and target, and none have appeared since 2026-11-10 |

---

## 2. What people search for

Inferred from `documentation/`, `planning/` runbooks, LOGGING.md, the
`triage-linear-tickets` command and the incident docs. The triage command uses
CockroachDB, not logs. Participant forensics start from `states`/`messages`,
and logs answer **"what did the process do, and why"**.

| # | Search | Examples in the docs | Today |
|---|---|---|---|
| S1 | **One tag across a service, counted over a window** | `HISTORY_LIMIT`, `EVENT_PLATFORM_GUESSED`, `[INCOMPLETE_CONVERSATION]`, `[LINKSNIFFER_PLATFORM_ASSUMED]`, `CHAT_EVENTS_ENVELOPE_MISSING`, scribble `42P10`, `MAXPOLL ... leaving group` | works for single-line tags, but slow because replybot's volume is scanned |
| S2 | **An error string as an incident gate**, counted across all pods | `token not found for platform account`, `User without metadata` (platform-guess-expiry G2/G5) | works only because the string sits inside a dump. The doc warns that `kubectl logs deploy/` reads 1 of 8 pods |
| S3 | **Events from one producer for one account and platform** | G1: synthetic events with `account_id=…` and `platform=messenger` | grep over the raw `EVENT:` JSON |
| S4 | **Everything about one participant** (user id, maybe account) over hours or days | `states-debugging.md` "check Dean logs for that userid", `responding-state-log-evidence.md` | effectively impossible. State lines carry no id, Dean logs no ids, and 24 h queries time out |
| S5 | **One outbound message end to end**: replybot command → message-worker send → Meta response | `states-debugging.md` "which component actually sent the message … is unknown" | `command_id` exists in both services but replybot prints it only inside the dump |
| S6 | **A Meta/provider error by code** | LOGGING.md `\|= "\"code\": 17"`, message-worker `(#551)` bodies, dinersclub `PIN DRIFT` | works on plain substrings |
| S7 | **Why a cron/bail did or did not run** | exodus "Ready to execute", "Failed executions leave no event … only in the executor job logs" | works, but buried in 166k "not ready" lines a day |
| S8 | **Everything at error level, platform-wide, for the last N hours** | `study-error-alerting.md` "check replybot/hermes logs for exceptions" | no level exists to select on |

---

## 3. The Fly logging standard

### 3.1 Shape

**One JSON object per line on stdout, newline-terminated.** No ANSI colour, no
multi-line text. A stack trace is one string field with `\n` escaped inside the
JSON.

```json
{"ts":"2026-12-01T12:00:00.031Z","level":"info","service":"replybot","msg":"event processed",
 "user_id":"<user_id>","account_id":"<account_id>","platform":"messenger","source":"messenger",
 "event_kind":"TEXT","event_ts":1796126397000,"state_from":"QOUT","state_to":"RESPONDING",
 "action":"RESPOND","shortcode":"mentalitybl_2arm","question":"thank_you_end_mentality",
 "command_ids":["474aec6b5b971634"],"published":true,"duration_ms":66}
```

(This is wrapped here for reading. In the logs it is one line.)

### 3.2 Common fields

The names follow the wire contract (`documentation/event-envelope.md`): the
conversation is `(platform, account_id, user_id)`. Legacy names are mapped
**when the log line is written**: `pageid`, `page` and `platform_account_id`
become `account_id`, and `userid` and `user` become `user_id`.

| Field | Type | Required | Meaning |
|---|---|---|---|
| `ts` | RFC 3339 UTC string, ms or finer | yes | when the line was written |
| `level` | `debug` \| `info` \| `warn` \| `error` | yes | lowercase, these four only (zap's `warn` spelling; Python `WARNING` maps to `warn`) |
| `service` | string | yes | `replybot`, `message-worker`, … (survives if logs ever leave Loki) |
| `msg` | string | yes | **a constant** describing the kind of line (`"event processed"`, `"send failed"`), never interpolated, so it can be counted with `msg="…"` |
| `tag` | string | when anomalous | the greppable tag, unchanged from today (`EVENT_PLATFORM_GUESSED`, `LINKSNIFFER_PLATFORM_ASSUMED`, `INCOMPLETE_CONVERSATION`). Without brackets; the bracket form stays searchable as text |
| `user_id` | string | when known | envelope `user_id` (Kafka key) |
| `account_id` | string | when known | envelope `account_id` |
| `platform` | `messenger` \| `whatsapp` | when known | never `synthetic` |
| `source` | `messenger` \| `whatsapp` \| `synthetic` | for events | envelope `source` |
| `event_kind` | string | for events | the machine's category (`TEXT`, `ECHO`, `SYNTHETIC`, …) or the synthetic `event_type` |
| `event_ts` | int, epoch ms | for events | the event's own `timestamp`. Together with `user_id` it is the join key into `chatroach.messages` |
| `event_id` | string | when present | synthetic `evt_…` ids |
| `command_id` / `command_ids` | string / array | for outbound | **the end-to-end key from replybot to message-worker** (S5) |
| `topic`, `partition`, `offset` | string, int, int | Kafka consumers | where the input came from |
| `shortcode` | string | when known | current form (`newState.forms` last) |
| `error_tag` | string | on error | same vocabulary as `states.error_tag` / `machine_report` |
| `error_code` | string/int | on error | Meta or provider code (`551`, `PIN_DRIFT`) |
| `err` | string | on error | error message, one line |
| `stack` | string | on `error` only | one field, `\n`-escaped |
| `duration_ms` | int | units of work | |
| `poster` | string | hermes, synthetic | `X-Vlab-Poster` |

Service-specific fields are allowed in `snake_case` (`bail_id`,
`export_id`, `provider`, `asset_id`). Add one to the common table only when a
second service needs it.

### 3.3 Level policy

| Level | Use for | Production |
|---|---|---|
| `error` | a human must look: work was dropped or failed without a retry path, an unhandled exception, a corrupt input that was skipped | on |
| `warn` | an anomaly that was handled: a tagged guess or fallback, a send rejected by Meta and reported, a retry | on |
| `info` | **one line per unit of work** (event processed, command sent, bail tick summary, cron run, export finished), plus lifecycle (start, ready, shutdown, config summary without secrets) | on |
| `debug` | payloads and step-by-step traces: full state, report, event, HTTP request and response bodies | **off**. Enabled by `LOG_LEVEL=debug` in a values file, one service and namespace at a time |

Budget rule: **info grows with the number of events, never faster.** No service
writes more than about one info line per unit of work. Per-step chatter
(`Got token`, `Executing HTTP POST request...`) is debug. A health-check
success is not logged at all.

"Fail fast and loud" (CLAUDE.md) still holds. A fatal config error is an
`error` line followed by a non-zero exit. It is never a `warn`.

### 3.4 Never log

| Never | Seen today in |
|---|---|
| Secrets: tokens, API keys, `Authorization` headers, interpolated provider requests | dinersclub `DumpRequestOut` |
| Free-text answers and `qa` | replybot `STATE:` |
| Payment details: phone numbers, `custom_identifier`, amounts tied to a person | replybot `md.e_payment_*` (143,854 lines/day) |
| Message bodies, outbound or inbound (piped answers make question text personal) | message-worker `Marshaled request`, `command processed successfully` `value`, replybot `EVENT:` `message.text` |
| Raw webhook bodies (WhatsApp sender number and profile name) | hermes `[DROP]`/`[STANDBY]`/`[NO_CONVERSATION_*]` |
| `md` contents (hidden fields: `{{hidden:phone}}`) | replybot `STATE:` |

These may appear at `debug`, which is off in production. Even at debug,
secrets are always redacted (pino `redact` paths, a `slog` `ReplaceAttr`, a
Python filter).

**`user_id` is the exception: it is logged raw for now** (§7 decision 1). It is
the key every search uses (S2–S5), and for WhatsApp it *is* a phone number. It
is logged raw because Loki is no more widely readable than
CockroachDB, which holds the same ids, and to treat Loki as a PII store: 90-day
retention, Grafana behind oauth2-proxy, no export. The alternative is the
export's keyed pseudonym (`documentation/export-pii-masking.md` on
`feature/export-pii-mask`). It would make every search from a ticket's user id
need a hashing step; adopting it is a separate ticket.

### 3.5 replybot: logging an event without the volume

The info line is the example in §3.1, built by a **pure** function:

```
summarize(rawEvent, state, report, durationMs) -> object   // lib/log-summary.js, unit-tested
```

| Summary field | From |
|---|---|
| `user_id`, `account_id`, `platform` | `conv` (already computed at `index.js:89`) and the Kafka key |
| `source`, `event_kind`, `event_ts`, `event_id` | parsed event. `event_kind` from `categorizeEvent` (`machine.js:196`) |
| `state_from` / `state_to` | `state.state` / `report.newState?.state` |
| `action` | `report.newState?.previousOutput?.action` |
| `shortcode`, `question`, `wait` | `newState.forms.at(-1)`, `newState.question`, `newState.wait?.type` |
| `published`, `command_ids`, `responses`, `payment` | report flags and counts, **never the payloads** |
| `error_tag`, `error_code`, `err` | `report.error` or `newState.error` (`thinError`: tag/code/message) |

When `error_tag` is set, the level is `warn`. The `catch` path logs `error`
with `err`, `stack` and the identifying fields, **not** the event body: the
body is in `chatroach.messages` under `(user_id, event_ts)`. `LOG_LEVEL=debug`
also writes `state`, `report` and `event` as JSON fields of one debug line
(`JSON.stringify`, not `util.inspect`, so nothing is truncated).

Expected effect: **38.0M → ~0.33M lines/day (−99%)** and **1.62 GB → ~0.13 GB
raw/day** (about 400 B per summary line). The Cloud Logging question goes away
too, and Loki's compressed growth should drop from ~0.33 to under ~0.1 GB/day
once message-worker is also done.

---

## 4. Loki and promtail

### 4.1 Labels

Keep the current labels. Add **one: `level`**, extracted from JSON lines. It
has 4 values over the existing streams, so the cardinality increase is at most
4×, on far fewer lines. It makes S8 (`{level="error"}`) a stream selection
instead of a scan.

**Never labels** (parse at query time with `| json`): `user_id`, `account_id`,
`event_kind`, `tag`, `error_tag`, `shortcode`, `command_id`. They are unbounded
or high-cardinality, and Loki performance degrades with stream count.

### 4.2 Promtail pipeline (proposal for `devops/loki.yaml`)

The loki-stack chart takes `promtail.config.snippets.pipelineStages`. Promtail
2.4.2 supports `json`, `labels`, `match`, `drop` and `multiline`.

```yaml
promtail:
  config:
    snippets:
      pipelineStages:
        - cri: {}
        # JSON lines only; anything else passes through untouched.
        - match:
            selector: '{namespace=~"vprod|vstag"}'
            stages:
              - json:
                  expressions:
                    level: level
              - labels:
                  level:
        # Bridge until each source is fixed (§5); remove per service.
        - match:
            selector: '{container=~"dashboard|conf-dashboard"}'
            stages:
              - drop:
                  expression: 'GET /health'
```

- **Timestamps:** keep the CRI timestamp. Do not add a `timestamp` stage.
  Parsing app `ts` would let a skewed clock trip `reject_old_samples` and buys
  nothing.
- **Multiline:** fix it in the source, not in promtail. A `multiline` stage
  buffers every stream it matches and adds a delay, and on replybot today it
  would merge interleaved dumps wrongly anyway. Use one only for containers we
  do not own that print tracebacks (vlab's Python `adopt-*` jobs, which
  LOGGING.md calls out), scoped with `match` and
  `firstline: '^\d{4}-\d{2}-\d{2}|^\{'`. That is a separate decision for the
  vlab side, in the next sprint (§7 decision 5).
- **Verify a pipeline change before applying:** `helm template` plus
  `kubectl apply --dry-run=server` (`gcp-cost-reduction.md` explains why
  `helm template` alone is not enough). Apply with the `helm upgrade` from
  LOGGING.md.

### 4.3 Retention and disk

Retention is **60 days** (`devops/loki.yaml`, Loki helm revision 3,
2026-12-03). It was 90 days from 2026-12-01, sized on ~0.33 GB/day, but the week
to 2026-12-03 measured **~0.68 GB/day** (`kubelet_volume_stats_used_bytes`
18.2 → 22.9 GB). At that rate 90 days is ~61 GB, more than the volume, and the
disk would have filled around early February. Sizing:

| Scenario | Compressed GB/day | 60 days | 90 days |
|---|---:|---:|---:|
| Today | ~0.68 | ~41 GB | ~61 GB (does not fit) |
| After replybot (step 1) | ~0.25 (estimate) | ~15 GB | ~23 GB |
| After steps 1–4 | ~0.16 (estimate; CockroachDB becomes the largest source) | ~10 GB | ~15 GB |

The estimates assume compression stays at ~8×. JSON with repeated keys usually
compresses better than that. **Recommendation:** keep 50 Gi and 60 days. After
step 4, measure again and decide whether to lengthen retention (60 days is the
decision for now, §7 decision 2) rather
than shrink the disk. Add an alert on `kubelet_volume_stats_available_bytes`
for `storage-loki-0`, in the same shape as the MinIO one in
`devops/alerts/templates/media-storage-capacity.yaml`. A full Loki disk stops
ingestion, and that loss is silent.

`max_entries_limit_per_query` can stay at 5000 once replybot writes one line
per event. 5000 lines then covers ~15 minutes of the whole fleet instead of one
pod-minute.

### 4.4 Queries for the top searches

Shown for after the change. Run them with LOGGING.md's `curl` recipe
(`query_range`, one day at a time), or in Grafana Explore.

```logql
# S1  one tag, counted per hour across services
sum by (container) (count_over_time({namespace="vprod"} |= "EVENT_PLATFORM_GUESSED" [1h]))

# S2  incident gate: an error string across all replybot pods (replaces platform-guess-expiry G2/G5)
sum(count_over_time({namespace="vprod",container="replybot"} | json | err=~"token not found for platform account.*" [1h]))

# S3  synthetic events stamped messenger for a WhatsApp account (replaces G1)
{namespace="vprod",container="replybot"} | json
  | source="synthetic" and account_id="<account_id>" and platform="messenger"

# S4  everything about one participant, every Fly service, one day
{namespace="vprod"} |= "<user_id>" | json
  | line_format "{{.container}} {{.level}} {{.msg}} {{.state_from}}->{{.state_to}} {{.action}} {{.error_tag}} {{.err}}"

# S5  one outbound message end to end
{namespace="vprod",container=~"replybot|message-worker"} |= "474aec6b5b971634"

# S6  Meta errors by code, per hour
sum by (error_code) (count_over_time({namespace="vprod",container="message-worker"} | json | msg="send failed" [1h]))

# S7  why did a bail not fire
{namespace="vprod",container="exodus"} | json | bail_name="lac-sweep-2" | level!="debug"

# S8  every error in Fly, last 6 h
{namespace="vprod",level="error"}
```

Put `|= "<literal>"` before `| json`. A line filter on the raw text is much
cheaper than parsing every line.

---

## 5. Rollout

Each step is one PR and one deploy. Ship it to `vstag` first, then `vprod`
through `devops/values/<env>.yaml` (IaC rule). The steps are ordered by bytes
removed per unit of risk. **Before step 1, record the baselines** (the §1.1
table and the S1–S8 queries) in this doc.

| # | Service | Change | Verify | Effort |
|---|---|---|---|---|
| 0 | Loki | Commit the 90-day retention from `docs/gcp-cost-review`. Add the Loki disk alert. Fix LOGGING.md (§8) | `helm get values loki` matches the file. The alert appears in Prometheus rules | XS |
| 1 | **replybot** | Add `lib/log.js`: pino with a `LOG_LEVEL` gate and `redact` for secrets (§7 decision 3). Add the pure `summarize()` and its unit tests. Replace `index.js:83-95` with one info line and the debug dumps. Convert the existing tagged `console.warn`s and the `catch` block to JSON. **Rewrite the platform-guess-expiry gates G1/G2/G5 as LogQL in the same PR** | vstag via the smoke-echo / testrunner flow (vstag replybot was idle in the hour sampled, so synthetic traffic is needed). In vprod: `count_over_time` lines per event ≈ 1. S2–S4 return results. `bytes_over_time` drops ≥ 90%. No `[Object]` in any line | S (1–2 days) |
| 2 | **message-worker** | Move the 23 `fmt.Printf` in `messenger_client.go` to `logger.Debug` with fields. Log `command_id`/`user_id`/`account_id`/`platform`/`type` instead of the full `value` on success. Log `error_code` + `err` for a Meta rejection at `warn`, without the body. Use an encoder config with `ts` as ISO 8601. Turn sampling off (§7 decision 4). Rename the log field `platform_account_id` → `account_id` (the wire field stays) | no `[MESSENGER-CLIENT]` lines. One info line per command. S5 joins replybot to message-worker on `command_id` | S |
| 3 | **dinersclub** | Delete the `DumpRequestOut` log (secrets). Move to slog JSON (step 5 recipe) | a staging HTTP-provider payout logs no headers or body | XS |
| 4 | **exodus** | A tick summary at info (bails seen, ready, users bailed, errors). `not ready` at debug. Move to slog JSON. Stop echo logging `/health` | lines/day drop ~90%. S7 still answers "why not" at debug, and the failure reason (bail-systems "Failed executions leave no event") stays at `error` | S |
| 5 | **Go stdlib services**: dean, scribble, linksniffer, formcentral | Add one `logging.go` (~25 lines) per service: `slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, opts)))` with `ReplaceAttr` renaming `time`→`ts`, lowercasing `level` and adding `service`. That alone turns every existing `log.Printf` into JSON at info. Then convert the tagged lines to fields (`tag`, `account_id`, …), and in dean add one info line per emitted event (`user_id`, `account_id`, `platform`, `event_type`) so S4 covers Dean | `{container="dean"} \| json` parses every line | XS each, S for dean |
| 6 | **hermes** | Enable `tracing-subscriber`'s `json` feature, `.json().with_ansi(false)`. Turn the `[DROP]`/`[STANDBY]` body dumps into fields (`object`, `field`, `account_id`) with the body only at debug | no `\x1b[` in any hermes line. Tags still match | XS |
| 7 | **dashboard-server**, **exporter** | dashboard-server: the replybot `log.js`, and a JSON morgan format that skips `/health`. exporter: a stdlib `logging.Formatter` subclass writing JSON with `exc_info` into `stack` | no multi-line output. The `/health` drop stage removed from promtail | S |
| 8 | **promtail** | Add the `json` + `labels: level` stage (§4.2) once steps 1–2 are live, so the label is meaningful | `{level="error"}` returns lines. Stream count (`/loki/api/v1/series`) grows by less than 4× | XS |
| 9 | CockroachDB (next sprint, §7 decision 5) | A crdb log config that keeps the `STORAGE` channel at WARNING on stderr | `db` lines/day drop | S, coordinate with the CockroachDB work |

**Shared helpers.** The Go services build from per-service Docker contexts, so
a shared Go module would need either a published module or a change to every
build context. A 25-line `logging.go` copied per service is cheaper, and slog
is in every service's Go version (1.23–1.26). Node gets one `log.js`, copied
into replybot and dashboard-server, Python one formatter, Rust one builder
call. A shared package can wait until a copy drifts.

**Breakage to watch for.** Greps that match today's text. Search for them
before each step:

- `"Non 200 response from Botserver: %v"`: dinersclub and message-worker
  READMEs say tests and greps depend on it. Keep it as `err` text.
- The hermes tags, linksniffer tags and replybot tags listed in docs: keep the
  tag text in the `tag` field so `|= "TAG"` still matches.
- `devops/find-error.sh` (`kubectl logs | grep`): still works on JSON.

---

## 6. What this does not change

- **Metrics stay the alerting source.** Logs are for explaining, not counting.
  If a tag's count needs an alert, the fix is a Prometheus counter (dinersclub
  already does this), not a Loki ruler.
- **The database stays the record of a participant.** `states`, `messages` and
  `machine_report` are where a conversation is reconstructed. Logs point there
  through `(user_id, event_ts)`.

---

## 7. Decisions (2026-12-01)

1. **`user_id` stays raw for now.** Logs live in the project's encrypted GCP
   environment, and raw ids keep S2–S5 copy-paste simple. Moving to a keyed
   pseudonym (for WhatsApp the user id is the phone number) is tracked as its own
   Linear ticket and is not part of this rollout. Field names stay the same, so
   the switch changes values, not queries.
2. **Retention: 60 days.** Applied 2026-12-03 (`devops/loki.yaml`, Loki helm
   revision 3); 90 days (revision 2) would not fit the 50 Gi volume at ~0.68 GB/day.
3. **Node logger: pino.** Use its `redact` option for the §3.4 never-log fields,
   with `messageKey: 'msg'`, `timestamp` as ISO 8601 under `ts`, and `level` as
   the label string, so its lines match the Go and Python ones. One shared
   `lib/log.js` wraps it in replybot and dashboard-server.
4. **zap sampling in message-worker: off.** A send storm is when every line
   matters, and the volume is small after step 2.
5. **vlab and third-party containers are the next sprint**, after the Fly
   services (steps 0–8). Step 9 (CockroachDB) moves there too.
6. **`level` becomes a Loki label** in step 8, as proposed in §4.1.
7. **Messenger `(#551)` 400s are not a logging concern.** They are expected
   behaviour on the Messenger side; logging them once at `warn` with
   `error_code` (step 2) is enough.

---

## 8. Proposed addition to `devops/LOGGING.md`

Not applied. These durable facts should outlive the plan.

```markdown
## What each service writes

| Service | Format | Per unit of work | Notes |
|---|---|---|---|
| replybot | plain text; per event an `EVENT:` line and multi-line `STATE:`/`REPORT:` dumps (~116 lines/event) | ~116 lines | dumps truncate at depth 2 (`[Object]`); the user id is not on the state lines |
| message-worker | zap JSON **and** plain `[MESSENGER-CLIENT]` printf lines | ~10 lines per send | JSON fields: `event_id`, `command_id`, `user_id`, `platform_account_id`, `partition`, `offset` |
| exodus | plain `log` | 2 lines per bail per minute | |
| dean, scribble, dinersclub, linksniffer, formcentral | plain `log` | ≤ 1 per batch/run | dean logs no user ids |
| hermes | `tracing` text with ANSI colour codes | only anomalies | silent in normal operation |
| media-proxy, formcentral, facebot | — | — | silent in normal operation: no lines is not a broken scrape |

`container="dashboard"` is both Fly's `gbv-dashboard` and vlab's
`vlab-dashboard`; add `app=` to tell them apart.

The labels also include `component`, `node_name` and `filename`.

Retention is 60 days (`loki.config.limits_config.retention_period` in
`loki.yaml`), enforced by the compactor. One query returns at most 5000
lines (`max_entries_limit_per_query`).
```

Update this block as each rollout step lands. Replace a row with the JSON
shape once that service has moved.
