# Logging normalization across Fly

**Status:** approved plan, 2026-12-01; reordered 2026-12-08 so that the
steps which keep participant personal data out of Loki come first. Tracked in
Linear as **VIR-149** (which absorbed VIR-129). Decisions are in
[§7](#7-decisions-2026-12-01). Retention (60 days) is live. Rollout (§5):
A1–A4, B, C and D **deployed** 2026-12-08/09. P **done** 2026-12-09: Loki holds nothing from vprod, vstag or the payment topic before 2026-12-08 20:34 UTC.

**Goals, in order:**

1. No participant personal data and no survey answers in any log line Loki
   stores (§3.4), with a test that keeps it that way (§3.6).
2. None left in Loki: purge or age out what is there (§5 step P).
3. One JSON line per unit of work, so Loki can be searched (§3.1–3.3).

**Why now:** since 2026-12-01 Cloud Logging no longer ingests `k8s_container`
logs (`infra/envs/prod/logging.tf`), which leaves Loki as the only store of
workload logs. Today Loki is
hard to search, mostly because of replybot, and it holds participant phone
numbers.

Read first: `devops/LOGGING.md` (on `docs/logging-and-doc-corrections`, not yet
on `main`), `devops/loki.yaml`, `planning/gcp-cost-reduction.md` § A,
`documentation/event-envelope.md`.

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
| Retention | 60 days with the compactor (§4.3). Until 2026-12-01 no retention was set |
| `max_entries_limit_per_query` | 5000. One replybot pod writes ~4,000 lines a minute, so **one request returns about one pod-minute** of replybot |
| Query speed | A one-hour substring search for a user id over `vprod/replybot` took 6.4 s. **Two 24 h regex queries over vprod timed out** (no answer after 280 s) |

### 1.5 Gaps between docs and code or live state

| Doc says | Reality |
|---|---|
| LOGGING.md: Loki has "no retention" | true until 2026-12-01. 90 days from then, 60 days since 2026-12-03 (§4.3) |
| `gcp-cost-reduction.md` quick win 3: "Retention is 720h (30 days)" | never true. The 2022 values and the 2026-10 reinstall set no retention |
| LOGGING.md label list | omits `component`, `node_name`, `filename` |
| LOGGING.md: "`replybot`, `dean` and `dinersclub` belong to Fly" | `container="dashboard"` is **both** Fly's `gbv-dashboard` and vlab's `vlab-dashboard`. Tell them apart with `app` |
| Task brief: "`debugger.js` has similar dumps" | it does, but it is a local CLI and adds no production volume |
| `planning/platform-guess-expiry.md` gates G1, G2 and G5 | rely on `kubectl logs ... \| grep` over the replybot dumps (`"source":"synthetic"` inside the `EVENT:` line, `User without metadata` and `token not found` inside the `REPORT` dump). **Removing the dumps breaks these gates.** They must be rewritten as LogQL over the new summary line (§5 step B). **Correction (step B):** G2 is a SQL query over `states` and does not read logs; the log-based gates are G1, **G4** and G5. Those three were rewritten |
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
| `debug` | step-by-step traces with ids, kinds and counts only. **Payloads are never written at any level, debug included** (§3.4); a payload is read from the database, joined by `user_id` and `event_ts` | **off**. Enabled by `LOG_LEVEL=debug` in a values file, one service and namespace at a time |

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
| Payment events: payout number, operator, amount | **promtail reads the `vlab-prod-payment` Kafka topic itself** (`devops/loki.yaml`, `job="kafka"`), so every payment event is stored in Loki verbatim. dinersclub `main.go:59` prints the whole Kafka message when it fails to parse. `dingconnect.go:408,469` print amounts next to the user id |
| Whole Kafka messages or database rows, in any error | dinersclub `main.go:59` (`string(m.Value)`) |

The rule behind the table: **log identifiers, kinds, counts and error codes;
never a value a participant typed or that describes them.** An id
(`user_id`, `event_id`, `command_id`, `payment_id`) plus a timestamp is
enough to find the record in the database, which is where it belongs.

None of these appear at `debug` either: payloads are never written at any
level. The wrappers still redact all of them at every level (pino `redact`
paths, the shared `logging` module's `slog` `ReplaceAttr`, a Python filter),
so a mistaken call site cannot leak.

**`user_id` is the exception: it is logged raw for now** (§7 decision 1). It is
the key every search uses (S2–S5), and for WhatsApp it *is* a phone number. It
is logged raw because Loki is no more widely readable than
CockroachDB, which holds the same ids, and to treat Loki as a PII store: 60-day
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
| `action` | `report.action`. `previousOutput` is set only on `RESPOND`, so it is stale for every other action; step B adds `action` to the report that `Machine.run` returns, and `publishReport` strips it (`publishedReport` in `transition.js`): the exporter copies the whole `machine_report` value into researchers' exports, so its shape must not change |
| `shortcode`, `question`, `wait` | `newState.forms.at(-1)`, `newState.question`, `newState.wait?.type` |
| `published`, `command_ids`, `response_count`, `payment` | report flags and counts, **never the payloads**. The count is `response_count`, not `responses`: `responses` is a never-log key and the redactor would remove it. `payment` is the provider name, or `true` |
| `error_tag`, `error_code`, `err` | `report.error` or `newState.error` (`thinError`: tag/code/message) |

When `error_tag` is set, the level is `warn`. The `catch` path logs `error`
with `err`, `stack` and the identifying fields, **not** the event body: the
body is in `chatroach.messages` under `(user_id, event_ts)`. `LOG_LEVEL=debug`
adds only a step trace (ids, kinds, counts, decisions taken) — never
`state`, `report` or `event` payloads.

Expected effect: **38.0M → ~0.33M lines/day (−99%)** and **1.62 GB → ~0.13 GB
raw/day** (about 400 B per summary line). The Cloud Logging question goes away
too, and Loki's compressed growth should drop from ~0.33 to under ~0.1 GB/day
once message-worker is also done.

---

### 3.6 Guard: a test that fails if personal data reaches a logger

Each language's logger wrapper is the one place lines are built, so the guard
lives there and in its tests:

| Language | Mechanism | Test |
|---|---|---|
| Node (replybot, dashboard-server) | `lib/log.js`: pino `redact` with `remove: true` for the never-log keys (`*.md`, `*.qa`, `*.state_json`, `*.newState`, `*.responses`, `*.payment.details`, `*.text`, `*.body`, `*.message`), and `summarize()` builds the info line from an allow-list of fields | feed `summarize()` and the logger a real state fixture with a phone number in `md`, a `qa` answer and payment details; assert none of those strings appear in the output |
| Go (dinersclub, message-worker, dean, exodus, …) | the shared `logging` module (`fly/logging`): a `slog` `ReplaceAttr` that drops the same keys at any level. PoC note: leaf attrs drop anywhere, including inside groups, but a group attr itself survives — so the lint must also ban dumping raw state/report groups wholesale | one fixture test in the module; consumers only call `Init` |
| Rust (hermes) | no body fields at any level: `object`, `field`, `account_id` only | assert lines for a dropped payload have no body at any level |
| All | a CI grep lint over Fly sources for patterns that dump whole objects into logs: `util.inspect(`, `DumpRequestOut`, `string(m.Value)` inside a log or error, `console.log(` of a state, `%+v` of an event | fails the build |

And one check against Loki itself after each deploy (S9 in §4.4): a regex
for a phone number over every Fly container, excluding the `user_id` field,
returns nothing.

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
| After replybot (step B) | ~0.25 (estimate) | ~15 GB | ~23 GB |
| After A–C and D1 | ~0.16 (estimate; CockroachDB becomes the largest source) | ~10 GB | ~15 GB |

The estimates assume compression stays at ~8×. JSON with repeated keys usually
compresses better than that. **Recommendation:** keep 50 Gi and 60 days. After
D1, measure again and decide whether to lengthen retention (60 days is the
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

# S9  privacy check (§3.6): a long digit run in the free-text fields, one day. Expect no lines.
#     user_id and account_id are left out on purpose: they are ids, logged raw (§7 decision 1).
{namespace="vprod",container=~"replybot|message-worker|dinersclub|hermes|dean|exodus"}
  | json | line_format "{{.msg}} {{.err}} {{.tag}}" |~ "[0-9]{9,15}"
```

Put `|= "<literal>"` before `| json`. A line filter on the raw text is much
cheaper than parsing every line.

---

## 5. Rollout

Each step is one PR and one deploy. Ship it to `vstag` first, then `vprod`
through `devops/values/<env>.yaml` (IaC rule). **Privacy steps come first**
(A–C, then P), ordered by how much personal data each keeps out of Loki per
unit of risk; the volume and searchability steps (D) follow. **Before the first step,
record the baselines** (the §1.1 table and the S1–S9 queries) in this doc.

### Privacy: stop personal data reaching Loki

| # | Service | Change | Verify | Effort |
|---|---|---|---|---|
| A1 | **promtail** | Remove `vlab-prod-payment` from the `kafka` scrape in `devops/loki.yaml` and `helm upgrade` Loki. Payment events are records, not logs: the database and dinersclub's own lines are where a payment is investigated. Check `gcp-cost-reduction.md` and the alert rules for any query on `topic="vlab-prod-payment"` first | no new lines in `{job="kafka",topic="vlab-prod-payment"}`. The `loki` consumer group disappears from the topic | XS |
| A2 | **dinersclub** | Delete the `DumpRequestOut` log (secrets and payout body). `main.go:59`: log topic, partition and offset of an unparseable message, not `string(m.Value)`. Result and error lines carry `user_id`, provider, `payment_id`, `error_code`, `recovery` only, never the number, operator or amount (`dingconnect.go:408,469`: log the sku and the size of the mismatch; `:378,385`: no raw provider message text). Creates the shared `logging` module (`fly/logging`, see Shared helpers) and adopts it: slog JSON via `slog.SetDefault` with the §3.6 guard; unconverted stdlib `log` calls bridge to JSON at info | a staging payout logs no headers, body, number or amount. Guard test passes | S. **Deployed 2026-12-08** (dinersclub v0.0.57, `logging/v0.1.0`; vstag rev 152, vprod rev 722). Verified in vstag with a `fake` payout and a malformed message: ids only, no number, operator or amount |
| A3 | **hermes** | Enable `tracing-subscriber`'s `json` feature, `.json().with_ansi(false)`. Turn the `[DROP]`/`[STANDBY]`/`[NO_CONVERSATION_*]` body dumps into fields (`object`, `field`, `account_id`), with no body at any level | no `\x1b[` and no webhook body in any hermes line. Tags still match | XS. **Deployed 2026-12-08** (hermes v0.0.10; vstag rev 151, vprod rev 721): JSON, flat, no ANSI; standard keys `ts`/`level`/`service`/`msg` via a small custom formatter; `tag` field plus bracket text in `message`; body dumps are `object`/`field`/`account_id`; guard test `hermes/tests/logging.rs`. Level env var is `RUST_LOG` |
| A4 | **message-worker** | Log `command_id`/`user_id`/`account_id`/`platform`/`type` instead of the full `value` on success. Move the 23 `fmt.Printf` in `messenger_client.go` (`Marshaled request` holds every outbound body) to the shared `logging` module at debug, without the body. Log `error_code` + `err` for a Meta rejection at `warn`, without the body. ISO 8601 `ts`. Turn sampling off (§7 decision 4). Rename the log field `platform_account_id` → `account_id` (the wire field stays). Migrate off zap to the shared module (2026-12-08 decision 8) | no `[MESSENGER-CLIENT]` lines and no message text. One info line per command. S5 joins replybot to message-worker on `command_id` | S. **Deployed 2026-12-08** (message-worker v0.1.35; vstag rev 153, vprod rev 723): slog via `logging/v0.1.0`, `HandleRecord` logs one info line per command, `errAttrs` reduces provider errors to `error_code`, the printf traces are debug lines without bodies or URLs, tests in `message-worker/logging_test.go`. burrow takes a `*zap.Logger`, so a small slog-backed zap adapter remains until burrow moves. |
| B | **replybot** | Add `lib/log.js`: pino with a `LOG_LEVEL` gate and `redact` (§3.6, §7 decision 3). Add the pure `summarize()` and its unit tests. Replace `index.js:83-95` with one info line; debug carries only a step trace without payloads. Convert the existing tagged `console.warn`s and the `catch` block to JSON. **Rewrite the platform-guess-expiry gates G1/G2/G5 as LogQL in the same PR** | vstag via the smoke-echo / testrunner flow (vstag replybot was idle in the hour sampled, so synthetic traffic is needed). In vprod: `count_over_time` lines per event ≈ 1. S2–S4 return results. `bytes_over_time` drops ≥ 90%. No `[Object]`, `md`, `qa` or message text in any line | S (1–2 days) |
| C | **all of the above** | The §3.6 guard: fixture tests in each wrapper, and the CI grep lint. Sweep every Fly service for the never-log keys (`newState`, `state_json`, `md`, `qa`, `payment.details`, `responses`, message text) at any log call site, not only the services above | the lint fails on a planted `console.log(state)`. S9 returns nothing over a day of vprod | S. **Built 2026-12-08, not deployed** (CI only, no image): `devops/lint-logs.py` + `devops/lint-logs.allow` + `.github/workflows/log-lint.yml` (fails on planted `console.log(state)` and `DumpRequestOut`; rules in `documentation/logging.md`); `devops/loki-privacy-check.sh` runs S9 plus never-log-key, raw-digit and dump-marker checks. Sweep fixes: exodus dry-run line (no metadata), linksniffer bad-URL line (no URL), smoke-echo (no webhook bodies or reply text). The lint is red on `main` until B (PR #297) merges, because replybot still has `console.*` and `util.inspect`. S9 over a day of vprod is run by a human after B, A4 and this are live |

**Step B as built (2026-12-08, not deployed).** `replybot/lib/log.js` (pino
10.4.0, pinned) and the pure `replybot/lib/log-summary.js`, both unit-tested;
details in `replybot/README.md` § Logging. Differences from the plan above:

- pino's redactor matches `*` at exactly one level and silently ignores `**`,
  so the never-log keys are listed at every depth from the top to four levels
  below it. Tests cover each key at each depth.
- `err` is the first line of the message, at most 300 characters, and `stack`
  keeps only the frames. Two thrown messages embedded a whole
  `util.inspect`ed state (`User without metadata`, `Machine did not produce
  output`); they no longer do. The `User without metadata: <user_id>` prefix
  that G2's SQL matches is unchanged, and the state is still on the report.
- `categorizeEvent` no longer logs: an unknown event is `event_kind="UNKNOWN"`
  on the summary line.
- The summary carries `err` only for an error this event produced, not one
  carried over from the previous state.

### Purge what is already there

| # | Change | Verify |
|---|---|---|
| P | After A–C are live in vprod, call the last deploy date **D**. Delete, for each affected stream, everything before D: `container` `replybot`, `message-worker`, `dinersclub`, `hermes` in `vprod` and `vstag`, and `{job="kafka",topic="vlab-prod-payment"}`. Use Loki's delete API (the compactor's delete requests; Loki here is 2.4.2, so confirm it is enabled and supported on a small time range first). If it is not available, shorten `retention_period` in `devops/loki.yaml` for one compaction cycle and set it back to 60 days. Without either, the data ages out at **D + 60 days**. **Never delete data needed as incident evidence without its owner's sign-off** | the same streams return nothing before D. S9 over the oldest remaining day returns nothing |

**Done 2026-12-09: exported, then deleted.** D is **2026-12-08 20:34 UTC** (vprod helm revision 725, the last A–C deploy). On 2026-12-08 the owner first chose to let the data age out; on 2026-12-09 they chose to delete it once a full copy was kept. In order:

1. Every Loki stream from 2026-12-01 00:00 to 2026-12-08 21:00 UTC was exported unredacted to private storage outside the cluster's GCP project, with each hour's line count checked against Loki and a SHA-256 per file. Where it is and how it was checked is in the incident record, not in this repo. Loki PVC snapshots are also kept.
2. `delete_request_cancel_period` was set to 10m in `devops/loki.yaml` (loki helm revision 6), so a delete request applies at the next compaction after 10 minutes instead of 24 hours.
3. Test: `{namespace="vstag",container="dashboard"}` for 2026-12-01 01:00–02:00. That hour went from 360 lines to 0; the hours either side kept 360, and vstag `exodus` in the same hour kept 960.
4. Delete requests through `POST /loki/api/admin/delete` (Loki 2.5.0 takes the selector as `match[]`, start and end in Unix seconds), start 2026-09-01, end D: `{namespace="vprod"}`, `{namespace="vstag"}`, `{job="kafka",topic="vlab-prod-payment"}`. Wider than the four containers above, because a scan of a pre-D hour found participant data in other containers' logs as well. Processed by 14:15 UTC; queries reflect a delete about 5 minutes later, when the queriers re-read the index. Chunk files are removed 2h after marking (`retention_delete_delay`).
5. Verified 14:22 UTC: all three selectors return 0 lines on 2026-10-11, on 2026-12-04 and in the hour before D. From D to D+1h, Loki's per-minute counts equal the export's exactly. `{namespace="ingress-nginx"}` on 2026-12-04 still holds 174,703 lines (not in scope).

The deletion does not change what services log from now on. One non-Fly job still writes participant identifiers and is tracked separately.

### Volume and searchability

| # | Service | Change | Verify | Effort |
|---|---|---|---|---|
| D1 | **exodus** | A tick summary at info (bails seen, ready, users bailed, errors). `not ready` at debug. Move to slog JSON. Stop echo logging `/health` | lines/day drop ~90%. S7 still answers "why not" at debug, and the failure reason (bail-systems "Failed executions leave no event") stays at `error` | | S. **Deployed 2026-12-09** (vstag rev 156, vprod rev 726) (PR on `nandan/vir-149-d-go`, one commit per service; tag `exodus-vX.Y.Z` to ship): `logging.Init("exodus", LOG_LEVEL)` in both modes. The executor writes one `bail tick` info line per run (`bails_seen`, `ready`, `users_bailed`, `errors`, `duration_ms`); per-bail traces are debug with `bail_id`, `bail_name`; a failed execution is `bail execution failed` at error. `bail run finished` stays at info because it fires only when a run actually sent. Sender lines are `bailout sent`/`failed`/`dry run` with `user_id`, `account_id`, `platform`. The API's echo access log is a JSON `http request` line and skips `/health`, `/ready*`, `/live*`. Dockerfile is Go 1.23, matching the module. Catalogue in `exodus/README.md` |
| D2 | **Go stdlib services**: dean, scribble, linksniffer, formcentral | Adopt the shared `logging` module: call `Init(service, level)` in `main` — `slog.SetDefault` turns every existing `log.Printf` into JSON at info (`ts` RFC 3339 UTC, lowercase `level`, `service` added, §3.6 keys dropped). Then convert the tagged lines to fields (`tag`, `account_id`, …), and in dean add one info line per emitted event (`user_id`, `account_id`, `platform`, `event_type`) so S4 covers Dean | `{container="dean"} \| json` parses every line | XS each, S for dean **Deployed 2026-12-09** (vstag rev 156, vprod rev 726) (same PR, one commit per service; tags `dean-v…`, `scribble-v…`, `linksniffer-v…`, `formcentral-v…`, `media-proxy-v…`): each `main` calls `logging.Init`. dean logs `event sent` per emitted event (`user_id`, `account_id`, `platform`, `event_type`) and `dean run finished` (`events_sent`). linksniffer's four `[LINKSNIFFER_*]` lines are warn/error lines with a bare `tag` plus `user_id`, `account_id` (the bracket form is gone; search the bare tag). scribble's `MESSAGES_ACCOUNT_MISSING` is an error line with `tag`, `topic`, `partition`, `offset`; spine's `Consumed N messages as batch` lines are bridged and unchanged. formcentral only gained the bridge and fatal-as-JSON, and a README. media-proxy moved off zap (decision 8). Each service README has a Logging section |
| D3 | **dashboard-server**, **exporter** | dashboard-server: the replybot `log.js`, and a JSON morgan format that skips `/health`. exporter: a stdlib `logging.Formatter` subclass writing JSON with `exc_info` into `stack` | no multi-line output. The `/health` drop stage removed from promtail | S. **Deployed 2026-12-09** (vstag rev 156, vprod rev 726): `dashboard-server/lib/log.js` (service `dashboard`, pino pinned at 10.4.0), `middleware/access-log.js` (replaces morgan, skips `/health`, no query string), all 47 `console.*` sites converted; the media fan-out no longer logs the researcher email, and Facebook/360dialog errors log only code, type and first message line. `exporter/exporter/log.py` `JsonFormatter` installed in `app()`, f-string calls converted to constant `msg` plus `extra=`. Once deployed, the promtail `/health` drop stage (§4.2) is unnecessary |
| D4 | **promtail**, **Loki** | Add the `json` + `labels: level` stage (§4.2) once B and A4 are live, so the label is meaningful. Add the Loki disk alert (§4.3). Apply §8 to LOGGING.md | `{level="error"}` returns lines. Stream count (`/loki/api/v1/series`) grows by less than 4×. The alert appears in Prometheus rules | XS **Deployed 2026-12-09**: `level` label (loki release), `LokiPVCSpace*` alerts (vlab-alerts). §8 waits for `devops/LOGGING.md` to reach main |
| D5 | CockroachDB (next sprint, §7 decision 5) | A crdb log config that keeps the `STORAGE` channel at WARNING on stderr | `db` lines/day drop | S, coordinate with the CockroachDB work |

Pseudonymizing `user_id` (VIR-130) comes after A–C, once every service logs
through one wrapper per language.

**Shared helpers.** One logger per language, one implementation. **Go: the
shared `logging` module**, a sibling module at `fly/logging` published with
tags (`logging/vX.Y.Z`) and consumed like `spine` — no Docker-context
changes. **`slog` (stdlib) is the single Go standard; zap is retired**
(2026-12-08 decision 8): the `SetDefault` bridge converts the existing
stdlib `log` sites for free (49 across dean/scribble/linksniffer/formcentral/
exodus/dinersclub), the §3.6 guard is one `ReplaceAttr`, and the module adds
no dependency at all. Node: `lib/log.js` (pino, with the same guard and the
same §3.1 shape) copied into replybot and dashboard-server. Python: one
`logging.Formatter` subclass. Rust: one builder call. A copied file remains
the fallback if the published module proves awkward, but is not the plan.

Build mechanics: `go.work` gains `./logging` so consumer tests run against
the local copy before any tag exists. A consumer's Docker build resolves the
module from its `logging/vX.Y.Z` tag the same way `spine` is consumed, so
the tag must be pushed before the first image build that requires it;
`go.sum` entries settle once the tag is fetchable.

**Breakage to watch for.** Greps that match today's text. Search for them
before each step:

- `"Non 200 response from Botserver: %v"`: dinersclub and message-worker
  READMEs say tests and greps depend on it. Keep it as `err` text.
- The hermes tags, linksniffer tags and replybot tags listed in docs: keep the
  tag text in the `tag` field so `|= "TAG"` still matches.
- dinersclub `PIN DRIFT`: `documentation/alerting.md` ties the
  `dinersclub_dingconnect_pin_drift_total` alert to the `PIN DRIFT` log line.
  A2 logs the drift as `PIN_DRIFT` (the `states.error_tag` vocabulary) in the
  line's `error_tag`; the counter is untouched. Update the alerting.md
  sentence when A2 lands.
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
   matters, and the volume is small after A4.
5. **vlab and third-party containers are the next sprint**, after the Fly
   services (A–D4). D5 (CockroachDB) moves there too.
6. **`level` becomes a Loki label** in D4, as proposed in §4.1.
7. **Messenger `(#551)` 400s are not a logging concern.** They are expected
   behaviour on the Messenger side; logging them once at `warn` with
   `error_code` (A4) is enough.

### 2026-12-08

8. **`slog` is the single Go logger; zap is retired.** Slog is stdlib, its
   `SetDefault` bridge turns the 49 existing stdlib `log` call sites in
   dean/scribble/linksniffer/formcentral/exodus/dinersclub into JSON info
   lines with zero call-site churn, and the §3.6 guard is one
   `ReplaceAttr`. message-worker (29 zap lines in `kafka.go`/`worker.go`
   plus the 23 `fmt.Printf` traces) migrates in A4 while its logging surface
   is being rewritten anyway; media-proxy (7 lines) moves in D2. Verified by
   PoC on the live toolchain: nested never-log keys drop at any depth,
   `ts` is forced to UTC/ms, levels lowercase, and a plain `log.Printf`
   emerges as a compliant JSON line.
9. **The shared Go wrapper is a published module** — `fly/logging`, a
   sibling module consumed like `spine` (tagged `logging/vX.Y.Z`), not a
   copied per-service file. Created in A2; adopted per service in A4/D2.
10. **No payloads at any log level, debug included.** Payloads (state,
    report, event bodies, webhook bodies, request/response bodies, raw
    third-party/provider message text) are never written to logs at any
    level; they live in the database, joined by `user_id` and `event_ts`.
    Debug carries step traces with ids, kinds and counts only. This
    replaces the earlier "payloads at debug, secrets redacted" policy.

---

## 8. Proposed addition to `devops/LOGGING.md`

Not applied. These durable facts should outlive the plan.

```markdown
## What each service writes

| Service | Format | Per unit of work | Notes |
|---|---|---|---|
| replybot | plain text; per event an `EVENT:` line and multi-line `STATE:`/`REPORT:` dumps (~116 lines/event) | ~116 lines | dumps truncate at depth 2 (`[Object]`); the user id is not on the state lines |
| message-worker | JSON (shared `logging` module), `LOG_LEVEL` | 1 info line per command | `command_id`, `user_id`, `account_id`, `platform`, `type`, `topic`, `partition`, `offset`, `duration_ms`, `error_code`, `err`. No `[MESSENGER-CLIENT]` lines, no message text at any level |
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
