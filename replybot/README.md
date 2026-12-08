# Replybot

Make sure you have a folder called keys at the root of this project, with a single file: "key.json" -- which is the google application credentials keys.

Also make sure you have the .env file at the root of the project. This is currently the SAME for both botserver and replybot, so symlink one to the other!

## Setup local kubernetes

Make sure you install the following on your machine:

* [Virtual Box](https://www.virtualbox.org/wiki/Downloads)
* [kubectl](https://kubernetes.io/docs/tasks/tools/install-kubectl/)
* [minikube](https://kubernetes.io/docs/tasks/tools/install-minikube/)
* [helm](https://docs.helm.sh/using_helm/#installing-helm)

Now setup minikube and kubectl:

``` shell
minikube start
kubectl use-context minikube
```

Now, initialize helm in you minikube cluster and install Kafka using helm:

``` shell
helm --kube-context minikube init
helm repo add bitnami https://charts.bitnami.com/bitnami
helm --kube-context minikube install --name spinaltap --values kafka-values-dev.yaml bitnami/kafka
```

Run this in the shell you will be using

``` shell
eval $(minikube docker-env)
```

To reload or start an app (both botserver and replybot), inside the folder run:

NOTE: You will receive warnings the first time due to the fact that the script tries to delete the deployment, which will error if the deployment does not exist. That's ok.

``` shell
./dev.sh
```

You should now see the pods running at:

``` shell
kubectl get po
```

And you can get logs for an individual pod via:

``` shell
kubectl logs [POD_NAME]
```

Or, handily, you can setup the following script (as kube-logs.sh, for example) and alias it to something useful on your computer:

``` shell
NAME=$1
NUM=$2
kubectl logs $(kubectl get pods -l "app=${NAME}" -o jsonpath="{.items[${NUM}].metadata.name}")
```

Which you can then run:

``` shell
alias kubelog=kube-logs.sh
kubelog gbv-replybot 1
```

## What actually runs

**`lib/index.js` is the only entrypoint** — it is what `package.json`'s `start` runs, and it
is the whole of production replybot. `lib/responses/` is not a second consumer; it holds two
things that are still live:

| File | Status |
|---|---|
| `lib/responses/responser.js` | `responseVals` only — the pure response-row builder, imported by `typewheels/transition.js` on the live path |
| `lib/responses/pgstream.js` | keyset-paginated `messages` reader, used by `debugger.js` |
| `lib/responses/debugger.js` | local CLI: replays one participant's archived log through the real machine and prints each transition. Useful precisely for reproducing cross-conversation state bugs |

**Deleted in §7.1** (`stateman.js`, `scratchbot.js`, `batch.js`, and the `Responser` class):
all four called `machine.transition(state, userId, rawEvent)` with **three** arguments
against a **two**-argument method, so they threw a `TypeError` on their first event and
cannot have worked since that signature changed. Nothing deployed ran them — scribble is the
real writer of both `states` and `responses`, and the `scratchbot` subchart is `false` in
every environment. Their only remaining effect was the persistent belief that `stateman`
writes the `states` table.

Left behind deliberately, needs a follow-up outside replybot's own tree: the 2021-era
scratch manifests that still name the deleted entrypoints —
`replybot/kube-scratch/{stateman,scratch-deployment,batchscratch}.yaml`,
`replybot/kube-scratch-dev/{stateman,scratch-deployment,batchscratch}.yaml`, and
`replybot/scratch/chart/` (whose only purpose was to run `scratchbot.js`) — plus the
`scratchbot` dependency in `devops/vlab/Chart.yaml` and its `scratchbot: false` line in
`devops/values/{production,staging}.yaml` and `devops/values/integrations/fly.yaml`. None is
applied by anything in `devops/`, and none can start now that the JS is gone.
`kube-scratch-dev/debugger.yaml` stays — `debugger.js` stays.

## Logging

replybot writes **one JSON object per line** to stdout through `lib/log.js` (pino, pinned).
The standard it follows, and why, is `planning/logging-normalization.md` §3.

```json
{"level":"info","ts":"2026-12-08T19:22:57.996Z","service":"replybot","user_id":"200000000000002","account_id":"100000000000001","platform":"messenger","source":"messenger","event_kind":"TEXT","event_ts":1796126397000,"state_from":"QOUT","state_to":"RESPONDING","action":"RESPOND","shortcode":"exampleform","question":"q2","published":true,"command_ids":["474aec6b5b971634"],"response_count":1,"duration_ms":66,"msg":"event processed"}
```

| Field | Meaning |
|---|---|
| `ts`, `level`, `service`, `msg` | every line. `level` is `debug`/`info`/`warn`/`error`; `msg` is a constant per kind of line |
| `tag` | the greppable tag on an anomaly line, unchanged from before (`EVENT_PLATFORM_GUESSED`, `EVENT_ACCOUNT_MISSING`, `CONVERSATION_TUPLE_MISSING`, `HISTORY_LIMIT`, `MISSING_CONVERSATION_ON_REPORT`, `FIRST_PARTY_URL_INCOMPLETE`), so `\|= "TAG"` still matches |
| `err`, `stack` | on errors: the message's first line (at most 300 chars), and the stack frames as one string |

**One `event processed` line per event**, built by the pure `summarize()` in
`lib/log-summary.js` from an allow-list: `user_id`, `account_id`, `platform`, `source`,
`event_kind` (`categorizeEvent`), `event_ts`, `event_id` (only a producer's own id),
`state_from`/`state_to`, `action`, `shortcode`, `question`, `wait` (its type),
`published`, `command_ids`, `response_count`, `payment` (the provider, or `true`),
`error_tag`/`error_code`/`err`, `duration_ms`. It is `warn` when the event produced an
error (the report's own, or a new one on the state; an error carried over from the
previous state is not repeated) and `info` otherwise. `action` comes from the report `Machine.run`
returns; `publishedReport()` removes it before the report is posted as `machine_report`,
because the exporter copies that value whole into researchers' exports. It is written after the
publishes succeed. If anything throws, the event gets one `error` line,
`event processing failed`, with `user_id`, `account_id`, `platform`, `event_ts`, `err`
and `stack` instead.

`platform` and `account_id` are the envelope's. When the envelope lacks one, the
summary falls back to what the machine used (`report.platform`, `report.page`), so a
guessed platform shows as the guess; the `EVENT_PLATFORM_GUESSED` line says it was one.

**`LOG_LEVEL`** (default `info`) gates the output. `debug` adds two step-trace lines per
event (`state loaded`, `machine ran`) with ids, the action and counts. An unknown level
fails at startup.

**Never logged, at any level:** state, report or event payloads, `md`, `qa`, response
rows, payment details, message text, webhook bodies. The rule is ids, kinds, counts and
error codes only. Two mechanisms enforce it:

- `summarize()` copies allow-listed **scalar** fields only, so a payload in an
  allow-listed slot is dropped rather than printed.
- pino's `redact` removes the keys `md`, `qa`, `state_json`, `newState`, `responses`,
  `payment.details`, `text`, `body` and `message` from every line. Its `*` matches one
  level and `**` does nothing, so the keys are listed at each depth down to four levels
  below the top (`REDACT_DEPTH` in `log.js`). Do not name a log field after one of these
  keys: it will vanish (which is why the count is `response_count`).

`user_id` is logged raw; for WhatsApp it is the participant's phone number
(`planning/logging-normalization.md` §7 decision 1).

**To see one event's payload**, read it from the database, not the logs: the summary's
`(user_id, event_ts)` is the key into `chatroach.messages` (`userid`, `timestamp`). The
state it produced is in `states`, and an error's full context is on its `machine_report`
event.

```sql
-- event_ts is epoch ms; messages.timestamp is a TIMESTAMPTZ
SELECT content FROM chatroach.messages
WHERE userid = '<user_id>'
  AND timestamp BETWEEN to_timestamp(<event_ts> / 1000.0) - INTERVAL '1 second'
                    AND to_timestamp(<event_ts> / 1000.0) + INTERVAL '1 second';
```

**Queries** (Grafana Explore, or the `query_range` recipe in `devops/LOGGING.md`). Put a
`|=` line filter before `| json`; it is much cheaper.

```logql
{namespace="vprod",container="replybot"} |= "<user_id>" | json                 # one participant
{namespace="vprod",container="replybot"} | json | level="warn" | error_tag="FB"  # errors by tag
sum(count_over_time({namespace="vprod",container="replybot"} |= "HISTORY_LIMIT" [1h]))
```

`kubectl logs ... | grep` still works on the JSON lines, but reads only the pods it is
pointed at; LogQL covers all of them.

`lib/responses/debugger.js` still prints whole states with `console.log`. It is a local
CLI that replays one participant from the database and never runs in the cluster.

## Event Normalization (UniversalEvent)

All events entering the replybot are normalized by `lib/event-normalizer.js`
into a `UniversalEvent` (`{ event_id, user_id, timestamp, source, event_type,
payload, raw }`) before the state machine sees them. The machine
(`lib/typewheels/machine.js`) switches only on `event_type` and reads typed
`payload` objects — it never touches raw Messenger fields.

The `lib/chat-log/publisher.js` module publishes chat log entries to a Kafka topic for every visible message in a conversation (both bot echoes and user messages). This feeds the `chat_log` database table via a downstream scribble sink.

## Outbound command publishing and the producer's Kafka config

`lib/index.js`'s `processor()` is the whole outbound side, and it does more work than the
name `publishCommands` suggests. For every event that produces a report, the sequence is
fully serial and fully awaited, **in this order**:

```
publishReport (HTTP POST to hermes /synthetic)   -- index.js:102
  → publishState (Kafka produce, state topic)    -- index.js:105
  → stateStore.updateState (Redis SETEX)         -- index.js:106
  → publishResponses (Kafka produce)             -- index.js:109, conditional
  → publishPayment (Kafka produce)                -- index.js:112, conditional
  → publishCommands (Kafka produce, commands topic) -- index.js:115
```

`publishCommands` runs **last**, not first — every send-message/handoff command sits
behind a hermes round trip, a Redis write, and up to two other Kafka produce calls before
its own produce call is even reached.

**`issued_at`** (`lib/typewheels/transition.js:79`/`:92`, inside `buildCommands`) is
stamped *after* the state machine has already computed the response (`getForm`, `act`,
`responseVals` all run first in `actionsResponses`), so replybot's own decision-making
time is not part of `ts - issued_at` as measured downstream. Everything in the chain above
is, though.

**`lib/producer.js`** configures the shared `node-rdkafka` producer used by every
`produce()` call (state/response/payment/commands topics alike). `node-rdkafka` is an
**indirect** dependency — pulled in via `@vlab-research/botspine`, not listed directly in
`package.json` — and wraps librdkafka (bundled version pinned by the `node-rdkafka` release,
currently 2.3.0), not kafkajs, so its config keys are librdkafka's native names.

The one setting worth knowing before touching this file: **`queue.buffering.max.ms` is
explicitly set to `1000`** — librdkafka's alias for `linger.ms`, overridden here to 200×
the library default (5ms). At low message rates a message can sit in the local producer
queue for close to the full second before librdkafka flushes it to the broker, because
nothing in this codebase calls `.flush()` or wires up a delivery-report callback to force
or observe an earlier send — batching is entirely implicit, governed by this config. This
is a measured, deliberate contributor to the outbound command latency floor; see
`planning/latency-floor-producer.md` for the full investigation (producer-side half of a
two-sided measurement of `message-worker`'s command-processing latency, alongside
`documentation/message-worker-deployment.md` and `planning/message-worker-command-lag.md`).

### Where a payment comes from (`act()` in `machine.js`)

`report.payment` — what `publishPayment` sends to `VLAB_PAYMENT_TOPIC` — is set by
`act()`, in exactly two ways:

| `act()` branch | produced by | payment |
|---|---|---|
| `RESPOND`, `SWITCH_FORM` | a user answer; a stitch echo or blank start | extracted from `metadata.payment` of any rendered message, via `withPayment()` |
| `MAKE_PAYMENT` | dean `repeat_payment` | rebuilt from the payment field with `getPayment()`, no message sent |
| `RESPOND_AGAIN`, `RESPOND_AND_RESET` | a dean `redo`; (no producer — dead) | none — the message is re-sent without its payment |

**Invariant: a message rendered for the first time that carries `metadata.payment` has
its payment published in the same report.** Both first-render branches return through
`withPayment()` so that neither can skip it. The send echo, not the payment, is what
opens the `payment:*` wait, so a dropped payment looks like a perfectly healthy
`WAIT_EXTERNAL_EVENT` state and is recovered only by dean's `Payments` sweep (2h grace,
then six-hourly). Before VIR-46, `SWITCH_FORM` skipped extraction: a stitch into a form
whose first field is a payment never requested it.

Consequences worth knowing:

- **A `redo` does not re-publish the payment**, even when the message it re-sends is a
  payment message. The original `RESPOND` already published it (payments are produced
  before commands in `processor()`), and it may already have succeeded. A second publish
  reuses the provider's idempotency key (Reloadly's `customIdentifier`), so the provider
  rejects it as a duplicate, and that failure Result is written into `md` — routing a
  paid respondent to the form's failure branch. A payment that genuinely never went out
  (e.g. the original report failed before `publishPayment`) is left to dean's `Payments`
  sweep, which re-runs it with `MAKE_PAYMENT`.
- **The "acknowledged statement first" form shape** (`pay_N_ready`, then the send) is
  no longer required for a stitched-into payment form to pay. It remains the house
  pattern because the payment retry loop needs a question to wait on.

Notes on specific shapes:

- **Payload parsing** — Messenger delivers `quick_reply`, `postback`, and
  `optin` payloads as JSON strings; the normalizer parses them to objects
  (`parsePayload`), falling back to the raw string when not valid JSON.
- **Button taps carry their question's ref** — every choice button is sent
  with a `{value, ref}` payload: Messenger quick replies and postbacks, and
  WhatsApp button, list-row and template-button ids. The normalizer puts the
  `ref` in `payload.source_message_id`. Buttons stay tappable after their
  question is answered (always, on WhatsApp), so the machine's `QUICK_REPLY`
  and `POSTBACK` cases check the ref with `validateRef`
  (`generic-validator.js`). A tap from another question returns `_repeat`
  carrying that failed `validation`: `response: null`, so nothing goes into qa
  or `responses`, and `_response` re-asks the current question. Because the
  machine has no form, the failed validation names its Messages key
  (`block.multipleChoice.hint`) and `invalidMessage` resolves it against the
  form's own Messages. A tap with no ref (a bare WhatsApp id from
  an older send, a Messenger utility-template postback) is not checked.
- **Optin** — normalized to `event_type: 'optin'` with
  `payload: { type: 'optin', optin_type: <messenger optin.type, e.g.
  'one_time_notif_req'>, token: <one_time_notif_token>, payload: <parsed
  notify-field ref object> }`. The machine's OPTIN case checks
  `payload.optin_type`, stores the token in `state.tokens`, and answers the
  pending `notify` field (the validator matches `payload.payload.ref` against
  the field ref). After a timeout fulfils a notify wait, the stored token is
  attached to the outgoing message and message-worker sends it with
  `recipient: { one_time_notif_token }` instead of the user id.
- **Handover** — Messenger `pass_thread_control` is normalized to
  `event_type: 'handover'` with `payload: { type: 'handover',
  previous_owner_app_id, new_owner_app_id, metadata }`. The machine's
  `HANDOVER_EVENT` case reads `payload.new_owner_app_id`, and the wait/timeout
  logic (`lib/typewheels/waiting.js`) reads the handover value off the
  normalized `payload` — it consumes normalized events **only**. (The legacy
  raw-`pass_thread_control` fallback in `_normalizeEvent` was removed: every
  event is normalized on ingest by `statestore.js`, and `machine.js` stores the
  normalized event in `externalEvents`, so a raw handover never reaches
  `waiting.js`.)

## Entering a conversation

A referral is not the only way in. A **real platform event** arriving on a `START` state
blank-starts a survey on `FALLBACK_FORM` via `_blankStart`, which stamps the `md` the rest of
the pipeline depends on: `startTime` (needed by `getForm` to resolve the form version),
`form`, `pageid` and `seed`.

`TEXT` and `MEDIA` always did this. `QUICK_REPLY`, `POSTBACK` and external events
(`_handleExternalEvent`) did not — they fell through to `RESPOND`, so `apply()` computed
`md: { ...undefined, ...undefined }` = `{}`. That husk is truthy, so it passed the
`!newState.md` guard in `transition.js` and then threw inside `getForm` on the missing
`startTime`. 277 production states were trapped that way, mostly users whose first event
was a quick_reply or a "Get Started" postback. All five paths then shared the same
`state.state === 'START'` check.

### A SYNTHETIC event may not blank-start

Sharing that check across all five was one path too many. `_handleExternalEvent` has two
callers and they are not equivalent:

| Caller | `source.type` | At `START` | Why |
|---|---|---|---|
| `HANDOVER_EVENT` | `messenger` | **blank-starts** | A Messenger thread-control passback is genuine first contact: on an ad click it lands ~1.5 s *before* the quick_reply carrying the referral, which then switches the participant onto the referred form. See `documentation/referral-form-resolution.md` §6b and the handover-race test in `machine.test.js`. |
| `EXTERNAL_EVENT` | `synthetic` | **`_noop()`** | A dean `timeout`, a dinersclub payment result, a linksniffer click and a moviehouse video event exist *only because a conversation already exists*, so none of them can be a first contact. |

`START` is a reachable state of a live conversation, not a contradiction. `apply`'s `RESET`
returns `{ ..._initialState(), pointer }`, so a `?ref=form.reset` referral leaves the
conversation in `START` with a `pointer` — and that pointer truncates the replay
(`chatbase.get()`'s `message_pointer <= m.timestamp`), so even a whole, correctly-scoped log
replays as `START` afterwards. 1,623 production `states` rows are in `START`, 461 of them
with a pointer. `USER_BLOCKED` and `RESTORE_STATE` set the pointer too. An empty replay —
a genuinely new conversation, an archive lag, or an event naming an account the conversation
does not live on — gets there as well.

In every one of those cases the event is either stale or uninterpretable, and in none of them
is entering a survey the right answer. `FALLBACK_FORM` is production `305`; shortcodes are
user-scoped (`formcentral/db.go:82` resolves by the account owner's `userid`), so this never
crosses an account — but it does put the participant on the *wrong survey inside their own
account*, where they finish in one message and look like a completion.

So `_handleExternalEvent` returns `_noop()` when `_isSynthetic(nxt)`. `apply`'s default branch
returns `state` unchanged, and `transition.js` returns `publish: false`, so no message is sent
and no form is entered. The unchanged state is still published and cached, exactly as any
other `_noop()` — there is no separate refusal path.

**Nothing is logged.** There is no greppable tag for this, so the rate is not measurable from
pod logs; it was considered and deliberately left out rather than adding a bespoke action to
carry a reason string.

An `ERROR` state with a new retryable tag was considered and rejected: it clobbers the
`states` row, a new tag is not in `DEAN_ERROR_TAGS`, and even inside the tag set the redo
re-reads the same cached corrupt state and re-fails. See the `FIELD_NOT_FOUND` comment at
`devops/values/production.yaml:170-183`.

An exodus `BAILOUT` at `START` is **not** refused: it names its own form, so it never resolves
through `FALLBACK_FORM`, and exodus has no re-sweep.

Note all of this covers users who arrive without a conversation. A user who *had* one and lost
their `md` — `block_user` drops it — is damaged rather than new, and is not blank-started:
that would append the fallback form and silently reassign a real participant mid-survey.
See `planning/blocked-user-durability-handoff.md`.

### A FORM-LESS entry may not re-enter a live conversation

The five paths above guard on `state.state === 'START'`. `REFERRAL` did not, and that was the
last unguarded way into `FALLBACK_FORM`. It blank-started at **any** state, deliberately: a
referral naming a form is *supposed* to be able to switch a live participant onto it. That rule
is right for a ref that names a form and catastrophic for an entry that names none, because
`_blankStart` then pushes `FALLBACK_FORM` onto a live conversation's stack and replaces `md`
wholesale.

Two shapes name no form and both reach the `REFERRAL` case:

| Shape | Where it comes from |
|---|---|
| Messenger's bare `get_started` postback | normalized to `conversation_started` with `referral: undefined` (`event-normalizer.js`) |
| a referral whose `ref` yields no `form` pair | `clickToMessengerAds`, `homescreenpwa`, a referral object with no `ref` at all, a WhatsApp CTWA referral with no resolvable `ref` |

**Production, measured 2026-08-17.** 3,732 `states` rows have `FALLBACK_FORM` appended to an
existing stack, continuously from **2020-06** at 10–90/month. Replaying 561 of their real
`chatroach.messages` logs through `exec`/`apply` puts them, at the moment of the append, in
`END` 50% / `QOUT` 22% / `RESPONDING` 14% / `WAIT_EXTERNAL_EVENT` 7% / `BLOCKED` 6% / `ERROR` 1%
— 44% mid-survey, **none** at `START`. 96% were appended by a bare `get_started`.

So `exec`'s `REFERRAL` case now ends:

```js
if (!_refNamesForm(nxt) && state.forms.length) return _noop()
return _blankStart(nxt)
```

- **The discriminator is the REF, not the resolved form.** `getForm(nxt) === FALLBACK_FORM`
  looks equivalent and is wrong: a ref may name the fallback shortcode explicitly, and three
  live production rows entered on `?ref=form.305.country.iraq`. `_refNamesForm` re-uses
  `_group` from `utils.js` so it cannot disagree with `getMetadata`.
- **The state test is `state.forms.length`, not the `START` name.** They agree on every row
  measured, and `forms.length` is safer where they diverge — a `machine_report` error before
  entry leaves `ERROR` with an empty stack, and refusing entry there would strand someone who
  has no conversation at all.
- **`_noop()`, like every other refusal in `exec`.** It returns `newState` unchanged, which
  `lib/index.js` publishes and `scribble/state.go` UPSERTs back over the live conversation's
  own `states` row — byte-identical content, only `updated` moves, and nothing reads `updated`
  for correctness (dean's `Timeouts()`/`Payments()` key off `current_state` and
  `calculated_timeout_date`). Avoiding that write was the only thing a bespoke refusal action
  bought, and it was not worth the vocabulary.
- **Nothing is logged**, so the rate of this refusal is not measurable from pod logs.

**Entry still works, and that is the constraint that shaped the guard.** 162,148 `states` rows
are `FALLBACK_FORM` conversations with a length-1 stack; a replayed 452-row sample shows plain
`text` 42%, **bare `get_started` 35%**, `media` 18%, form-less referral 3%, `quick_reply` 2%,
handover 1%. `get_started` is not the sole organic entry signal but it is roughly a third of
them (~57,000 conversations), and 158 of 159 had no referral anywhere in their log — so it must
not be demoted in the normalizer. All 450 replayed entries happened on the first event the
machine acted on, i.e. with `forms: []`, which is why this guard cannot touch them.

**Named behavioural change:** a participant at `END` who taps Get Started again now receives
nothing, where they used to be entered on a live survey in the account and have their answers
misattributed to it. That is half the
affected population. The documented restart mechanism is `REPLYBOT_RESET_SHORTCODE` via an
explicit `form.reset` ref, and every other post-`END` interaction already declines to start a
new survey. A re-engagement affordance is now a deliberate gap rather than an accident.

Full account, including the detector query and the two accepted costs (a `QOUT` participant is
not re-sent their question; a WhatsApp CTWA arrival with no resolvable ref loses its message):
`documentation/referral-form-resolution.md`, "A form-less entry event may not re-enter a live
conversation".

## Transient state fields — error episodes and retries

`apply()` in `lib/typewheels/machine.js` enforces an invariant: **transient
fields exist only in the states that own them.** Left lying around they show a
healthy participant as broken in the Monitor tab's `state_json` viewer and in
the `error_tag`/`fb_error_code` computed columns that StatesList filters on.

| Field | Lives in |
|---|---|
| `error` | `ERROR`, `BLOCKED` |
| `retries` | `RESPONDING`, `ERROR`, `BLOCKED` |
| `errorOnset` | `RESPONDING` (only while a retry is in flight) |

`wait` and `waitStart` are not transient in this sense; see the next section.

### A wait's start lasts until the wait is fulfilled

`waitStart` is what dean times a wait from (`waitStart + duration`), and
replybot accepts only a timeout whose value equals `waitStart`. The rule is:

- An echo that enters a wait sets `waitStart: state.waitStart || nxt.timestamp`.
- `waitStart` (with `wait`) is cleared in exactly one place: when the wait is
  fulfilled (`stateUpdate: { wait: null, waitStart: null }` in `machine.js`).
- Nothing else touches it. Participant messages never change it, and nor do
  `RESPOND`, `RESPOND_AGAIN`, `WAIT_RESPONSE`, `END`, `ERROR` or `BLOCKED`.

So a participant who writes during a wait (text, media, quick reply, postback)
gets the `responseMessage` and the wait question again, and the echo of that
re-send re-enters the same wait with the same start. A dean retry after
`ERROR`/`BLOCKED` resumes it the same way. dean only reads `wait`/`waitStart`
on `WAIT_EXTERNAL_EVENT` rows, so the values left on other states are inert.
A timeout that arrives while the participant is briefly `RESPONDING` is only
recorded; dean fires again for the same `waitStart` (up to its retry cap) once
they are back in `WAIT_EXTERNAL_EVENT`.

The consequence: a wait left without being fulfilled (for example, by a valid
answer to a question that also carries a wait) leaves its `waitStart` behind,
and the next wait in the same form starts from it. A new form (`SWITCH_FORM`,
`RESET`) starts from a fresh state.

### An error is an episode, not an event

`state.error.ts` is the **onset** of an error episode, not the timestamp of the
most recent failure, so the current-error population can be aged by when a
user actually broke rather than by `updated`, which Dean re-warms on every
retry. `states` has no column for it; queries read
`to_timestamp((state_json->'error'->>'ts')::FLOAT8 / 1000)`. See
`documentation/error-events.md` §2.

An episode ends on **recovery**, not on **retry attempt**. That distinction is
what `errorOnset` exists for:

- A Dean retry (`REDO` → `RESPOND_AGAIN`) blips the user through `RESPONDING`.
  The `error` is dropped there — a `RESPONDING` state must never carry one —
  but the onset is parked on `state.errorOnset`: a bare epoch-ms number, no
  `tag`/`code`, so it is invisible to the error computed columns. It has the
  same lifetime as `retries`, the other piece of retry bookkeeping that
  `RESPONDING` legitimately keeps.
- **Retry re-fails** → `exec` reads the onset back (`episodeOnset`) and stamps
  the new, thinner error with the *original* `ts`. Same episode; content updates
  to the latest failure, onset does not move.
- **Retry succeeds** → whichever transition proves it (`WAIT_RESPONSE`,
  `HANDOFF`, `WAIT_EXTERNAL_EVENT`, `END`, or the user answering via `RESPOND`)
  clears `errorOnset` along with the other transient fields. The next failure is
  a new episode with a fresh onset.

Every transition reachable from `RESPONDING` either consumes `errorOnset` (into
`error.ts` on `ERROR`/`BLOCKED`) or clears it, so it cannot leak.

## Logic jump operators (`form.js` `getCondition`)

A form's `logic` entries are evaluated by `getCondition` in
`lib/typewheels/form.js`. Every operand (the participant's answer, a constant,
a choice label, a hidden/metadata value) starts life as a string, so the
operators fall into two families that treat it differently:

| Family | Operators | Operands |
|---|---|---|
| typed comparison | `is`, `equal`, `is_not`, `not_equal`, `greater_than`, `lower_than`, `greater_equal_than`, `lower_equal_than`, `and`, `or` | passed through `castValue`: `parseNumber` first (unicode numerals, decimals), then `yaml.safeLoad` (booleans, strings) |
| substring | `contains`, `not_contains` | **raw text**, coerced with `String()`; a missing answer contains nothing |

The substring family deliberately skips `castValue`. Casting turns a
`short_text` answer of `"1"` into the number `1`, which has no `.includes`, and
`"1.0"` into `1`, which changes what the text contains. This crashed a
production survey (`lacbo1es`, 2026-09-05) whose `sorry_click_ad` free-text
field had `contains`-jumps guarding it: a participant typed `1`, the jump threw
`a.includes is not a function`, and the conversation sat in `ERROR` under the
`STATE_ACTIONS` tag until the fix shipped. Dean retries that tag, so
conversations stuck this way recover on their own after a deploy.

## Phone numbers (`lib/phone.js`)

`lib/phone.js` is the only place this service parses a phone number. It wraps
`libphonenumber-js` (a declared dependency) and exports three functions:

| Function | Used by |
|---|---|
| `isValidPhone(value, country)` | `lib/generic-validator.js` → `validatePhone`, the `phone_number` question's validator |
| `normalizePhone(value, country)` | `lib/typewheels/form.js` → `transforms.e164`, the `\|e164` interpolation transform |
| `parsePhone(value, country)` | the other two; exported for callers that need the parsed object |

Both call sites read the country the same way — `md.validate.country`, else
`properties.default_country_code`, else none — from the same promoted field, and
that is load-bearing. The validator decides whether the conversation advances;
the transform decides what `account_number` a payment carries. If the transform
were stricter than the validator, a respondent would be told they were paid
against a string the provider cannot dial.

**The transform reads the country off the referenced field, not the current
one.** `{{field:pay_1_phone|e164}}` is interpolated while rendering some *other*
question (usually the payment `wait`), so `_fieldCountry` in `form.js` resolves
`pay_1_phone` with `addCustomType(getField(...))` — the same Description-merged
field `machine.js` hands the validator — and reads its country. `getField`
throws when the form is absent from `ctx` or the ref does not resolve;
`_fieldCountry` catches that and returns `undefined`, so the transform still
runs — without a country it handles international numbers and leaves anything
else untouched. A `hidden:` value never has a country, by construction.

`normalizePhone` returns `null` when nothing resolves, and the transform falls
back to the raw value (`normalizePhone(v, country) || v`), so an unparseable
answer reaches the provider verbatim and is rejected there rather than being
sent as an empty `account_number`.

Country codes are accepted in either case: `parsePhone` uppercases the code
before handing it to `libphonenumber-js`, which only knows `AR`, not `ar`.

Argentina is the one country where the normalized output is not plain E.164 —
`_forProvider` strips the carrier-select `9` because that is the shape
DingConnect accepts. The reasoning, the authoring rules for payment configs, and
the cross-component flow are in `documentation/phone-numbers.md`.

Tests: `lib/generic-validator.test.js` (`describe('validatePhone')`) and
`lib/typewheels/form.test.js` (`describe('e164 transform country resolution')`),
both written against real respondent input.

## Repeats (`_gatherResponses`)

Every re-send of a question — follow-up nudge, failed validation, repeat
referral — funnels through `_gatherResponses` in `lib/typewheels/machine.js`,
which fires on `metadata.repeat`. It emits the nudge/error line first and then
the question re-rendered by `repeatField` (the normal translator, stamped
`metadata.isRepeat`).

The one exception is a `utility_message` field, where the nudge is dropped and
only the template is re-sent: the nudge is free-form text and would be rejected
out-of-window with `(#10)`, blocking exactly the users a utility message exists
to reach, and approved template copy cannot carry the nudge anyway. See
`documentation/utility-messages.md` § "Repeats and follow-ups".

## Conversation state cache (`StateStore`)

`lib/typewheels/statestore.js` caches derived state in Redis. **A conversation is
`(platform, account_id, user_id)`, and the cache is keyed on all three:**

```js
// the ONLY place the key shape is written
makeKey(platform, account, user)  //=> `state:${platform}:${account}:${user}`
```

```js
// lib/index.js, per event
const conv = conversationFromRawEvent(event)   // { platform, account } — either may be null
const state = await stateStore.getState(conv, userId, event)
...
await stateStore.updateState(conv, userId, report.newState)
```

**The account and platform come from the event, never from `md.pageid` /
`md.platform`.** Those two fields are precisely what bleeds between conversations, so
recovering the key from them would re-create the bug the key exists to prevent.
`conversationFromRawEvent` (`lib/typewheels/utils.js`) reads the normalized top-level
`account_id` / `platform` the envelope carries (`documentation/event-envelope.md` — note
`chat-events` has **two live producers**, hermes *and* message-worker, each responsible for
stamping its own events) and **nothing else** — no per-shape extraction
(`recipient.id` / `phone_number_id` / `page`), no `md`. It is pure and total: it never
throws, for any input. It deliberately does not adopt `parseEvent`'s error contract — a
corrupt event is `machine.run`'s problem.

### The three-case contract

**The extractor reports what the event carried and decides nothing.** Each component comes
back as a non-empty string or `null`, independently; `null` is returned for the whole
conversation only when the event named *neither*. The two consumers then gate **differently**,
because they need different things:

| Event carries | `conversationFromRawEvent` | Cache (`isNamed`) | Replay (`conv.account`) |
|---|---|---|---|
| platform + account | `{ platform, account }` | keyed, read + write | account-scoped |
| **account, no platform** | `{ platform: null, account }` | **bypassed** | **account-scoped** |
| no account | `{ platform, account: null }`, or `null` | bypassed | unscoped, loud |

**The middle row is the point of the design.** The **cache key**
`state:{platform}:{account}:{user}` cannot be built without a platform, so `isNamed` requires
the full triple. But the **replay** is `db.get({ userid, account }, limit)` — it takes no
platform at all. An event that carried an account and no platform can therefore still get a
correctly scoped replay, and must: refusing to scope it discards information the event
actually gave us.

That is not a rounding error. An unscoped replay reads
`ORDER BY timestamp ASC LIMIT STATE_STORE_LIMIT` — the **oldest** events, across every
account the participant has ever messaged — so for a heavy two-account participant the window
can be consumed entirely by the *other* conversation and never reach this one's recent
events. It does not merely interleave; it **silently truncates**, and the conversation
resolves to `FALLBACK_FORM`.

So the strictness lives in `isNamed`, not in the extractor. A gate of "return null unless
both components are present" reads as the natural simplification and is the bug: it shipped,
it made `statestore.js`'s `(conv && conv.account) || null` unreachable dead code, and both
unit suites stayed green because B10-9b handed the store a partial conversation *directly*
while nothing asserted the extractor could emit one. Only an integration run caught it.
`utils.test.js` `describe('conversationFromRawEvent')` now pins all three rows at the
extractor; `statestore.test.js` B10-9a/b/c pins them at the store.

**When the account is missing:** the cache is neither read nor written. State is computed
from the durable event log and `getState` logs one line tagged `CONVERSATION_TUPLE_MISSING`,
carrying which component was absent and whether the fallback replay was `account-scoped` or
`unscoped`. Exactly one line per event: `updateState` stays silent because `getState` already
spoke, which is what makes the tag usable as a canary. Never key a conversation under a name we
cannot verify, and never poison the cache with a partially-scoped write.

**This is NOT "the same work a cache miss already does", and the plan's claim that it was is
corrected in `planning/conversation-identity.md` §7.1.** A cache miss happens to an
*established* conversation, so the archive has had a day to catch up. The degraded path happens
to whatever arrives, including the second event of a brand-new conversation — and replybot and
scribble consume `chat-events` **in parallel**, so for a new conversation scribble is behind by
construction. A short or empty replay reconstructs as `START`, which used to blank-start
`FALLBACK_FORM`; see "A SYNTHETIC event may not blank-start" above. Two further
differences: an empty replay is also reachable with a perfectly current archive if the event
named the wrong account, and this path has **no memoization at all** (the write is refused too),
so it re-scans up to `STATE_STORE_LIMIT` rows on *every* event rather than once per TTL.

**`moviehouse` is a seventh synthetic poster** — a browser, so it is invisible to the
`BOTSERVER_URL` grep that enumerates the other six. It POSTs to hermes' public ingress for every
video event and a heartbeat every 30 s, and sends `account_id` and `platform` (assuming
`messenger` when the URL has none), so its events do not take this path. hermes' gate
(`SYNTHETIC_REQUIRE_CONVERSATION`, on since 2026-12-03) rejects any synthetic event that
lacks either.

**A component counts only if it is a non-empty string.** An empty string is a poisoned cache
key rather than a name — the same rule hermes applies when stamping
(`documentation/event-envelope.md`) and message-worker's producer guard applies when
publishing.

`lib/index.js` parses the event twice — once for `conv`, once inside `machine.run`. That is
deliberate: it preserves `machine.run`'s `CORRUPTED_MESSAGE` contract, and a `JSON.parse` is
cheap next to the Redis round trip it guards.

Why any of this matters: keyed on the user alone (`state:${user}`), a participant who
messaged two of a researcher's accounts shared **one** state blob. An entry on account A
would be handed to a live conversation on account B, which then answered a form-A field
against form B, raised `FIELD_NOT_FOUND`, and sat in `ERROR` permanently — `FIELD_NOT_FOUND`
is not in `DEAN_ERROR_TAGS`, so nothing retried it, and every touch refreshed the 24h TTL.
Reproduced live 2026-08-16; see `planning/conversation-identity.md` §1.1. Recovery for an
already-stuck participant is `devops/clear-state-cache.sh`, which matches
`state:*:*:<userid>` and must agree with `makeKey`.

`_getEvents` replays the **conversation's** log, not the participant's:
`db.get({ userid, account }, LIMIT)`, with the account threaded in from the same event
envelope the cache key comes from. See the next section for that contract and for what
happens when the account is unknown.

### The pointer, and the history cap (`HISTORY_LIMIT`)

State is `fold(log)`. Redis is an optimisation with a 24h idle TTL; on a miss the state is
rebuilt from `messages`, truncated at `states.message_pointer`. The pointer is set in
exactly **two** places, both in `exec()` (`lib/typewheels/machine.js`), and both are sound
because the state after the pointer is derivable from the event alone:

- the tester reset (`REFERRAL` carrying `REPLYBOT_RESET_SHORTCODE`) → `START`
- `RESTORE_STATE` → the snapshot the event carries

**A block is a plain transition and sets no pointer.** `BLOCK_USER` returns a RESET to
`USER_BLOCKED` carrying `forms` and `md`, with no `START` guard: blocking a `START` user is a
real block. The refold rebuilds it from the log like any other state — the block lands on
the real live state and every event after it no-ops. It used to set the pointer, and that is
what made blocks evaporate: a refold from the pointer starts at `START`, where a block could
not re-establish itself, so the participant came back as a husk with no `md` (or, worse,
blank-started `FALLBACK_FORM`). Blocked users have short logs — a few thousand events at
most on vprod, 2026-09-05 — so the pointer bought nothing measurable. See
`planning/block-without-pointer-plan.md` and `documentation/states-debugging.md`.

What the pointer was standing in for — an unbounded log — has its own honest mechanism:

- `STATE_STORE_LIMIT` (`devops/values/<env>.yaml`, **10000** in staging and production) is
  how many archived events we will fold. Unset is unlimited: `+undefined` is `NaN`, and
  `chatbase.get` applies its SQL limit under `if (limit)`, so an unset value skips both the
  limit and the cap check.
- With a limit `N`, `_getEvents` asks `chatbase.get` for `N + 1` rows. **The cap fires when
  strictly more than `N` come back**, i.e. all `N + 1`. Exactly `N` archived events folds
  normally. The check runs on the raw rows, before the current event is appended, and the
  count is already pointer-truncated because the pointer filter is inside the same query — a
  restored or reset user's history starts at their pointer, which is the escape hatch.
- Only **account-scoped** replays are capped. The unscoped no-account fallback reads across
  every account the participant ever messaged, so its row count is not this conversation's
  history; it keeps the old behaviour (fold the oldest `N` rows) and is documented as
  degraded above.
- On overflow `_getEvents` does not fold. `getState` returns the **capped state**:

  ```js
  { state: 'USER_BLOCKED', qa: [], forms: [],
    error: { tag: 'HISTORY_LIMIT', message: 'history exceeds 10000 events', ts: <event ts> } }
  ```

  `USER_BLOCKED` because the machine already no-ops everything in it and dean already skips
  it, so there are no new guard sites and no new dean query. No `md`, which is safe because
  every event a blocked conversation can receive no-ops before `actionsResponses`, the only
  place that dereferences `md` — including `WATERMARK`, which gained a `USER_BLOCKED` guard
  for exactly this reason (`transition.test.js` pins it). The tag surfaces through the stored
  column `states.error_tag`, so capped conversations are distinguishable from ordinary
  blocked ones in SQL.
- `index.js` publishes and caches the capped state like any other, so the `N + 1` read
  happens **once per Redis miss**, not once per event. It is a returned state rather than a
  thrown error because the processor's catch only logs: nothing would be persisted, and the
  next event would repeat the oversized read.
- Exactly one greppable line per overflow, tagged `HISTORY_LIMIT`, carrying the conversation
  tuple and `N`. Same discipline as `CONVERSATION_TUPLE_MISSING`.

A capped conversation stays quiet until a human `restore_state`s or resets it, which sets a
pointer and cuts the history off. `documentation/states-debugging.md` § "`HISTORY_LIMIT`" has
the queries.

## Archived event log client (`lib/chatbase`)

`lib/chatbase/chatbase.js` is the Postgres/CockroachDB client `StateStore` replays from
on a cache miss. It is **vendored**, not a dependency.

### Why it lives here

It used to be the `@vlab-research/chatbase-postgres` npm package, loaded through a
`CHATBASE_BACKEND` environment variable naming the module to `require`. Both halves of
that arrangement were absorbed away, for reasons that are worth writing down because
"make it a package again" is a tempting and wrong instinct:

- **The indirection had exactly one implementation, for its entire life.** No second
  `chatbase-*` backend was ever written. `CHATBASE_BACKEND` was a plugin point with one
  plugin, and every deployment set it to the same string. It is now a direct `require`.
- **Both consumers were in this repo, on different versions.** replybot ran `^0.2.0`;
  `facebot/testrunner` pinned `0.0.3`. The integration suite was therefore asserting
  against a client four versions older than the one production ran — a skew that could
  only ever hide bugs, never surface them.
- **The publish step blocked integration testing.** The harness builds replybot from its
  Dockerfile with `npm ci`, so no change to the client could be tested until it was on
  the registry. Worse, `npm` semantics made the fix look like a no-op: a caret on a `0.x`
  version pins the *minor*, so `^0.1.0` never resolves `0.2.0` and publishing alone
  silently changes nothing.

Vendored, the code replybot's tests run is the code its image ships (`COPY . /usr/src/app`),
which is the property the split never had.

### The read contract

```js
await chatbase.get({ userid, account }, limit)   // NOT get(userid, limit)
```

**A conversation is `(platform, account_id, user_id)`, so the first argument is an
object.** Reading by user id alone interleaves every account that participant has ever
talked to — that is the bug this shape exists to prevent.

- **A bare string throws** `ChatbaseValidationError`. It does not fall back to the old
  user-keyed read. That is deliberate: the failure mode of this whole class of bug is
  *silence*, so an un-updated caller must break at its first call rather than quietly
  keep interleaving two researchers' conversations.
- **A missing `account` key also throws.** `{ userid, account: null }` means "the account
  is genuinely unknown, read across all of them" and is allowed; omitting the key means
  the caller forgot, and those are not the same thing.
- **`account: null` is the degraded path**, not a default. `StateStore.getState` passes it
  only when the event envelope carried no account, where replaying the whole user's log is
  the right answer for lack of a better one.

The scoped query filters `messages` on `(m.account_id = $2 OR m.account_id IS NULL)` and
filters the `states` subquery to that one account's `message_pointer`. The `IS NULL`
branch is **migration scaffolding**: rows predating `devops/migrations/26-messages-account.sql`
carry no account until `devops/backfill` reaches them, and excluding
them would make every un-backfilled conversation replay as empty. `chatbase.js` carries the
removal gate for that branch inline.

### Testing it

`lib/chatbase/chatbase.test.js` is **the only replybot test file that needs an external
service** — it tests SQL, so it cannot be mocked, and it came in with the client. It wants
a CockroachDB with the full migration set on port **5433** (`make -C devops test-db`;
override with `CHATBASE_TEST_PORT`). `.github/workflows/replybot-test.yml` starts one for
exactly this file. Against an older schema the scoped tests fail with `42703` (undefined
column), which names the missing migration rather than silently returning nothing.

## Platform Tracking (md.platform)

The conversation's platform (`'messenger'` | `'whatsapp'`) is persisted in
`state.md.platform` at conversation start (`lib/typewheels/utils.js
getMetadata`, via `eventPlatform`). It rides along in the state the replybot
publishes to `VLAB_STATE_TOPIC`, so it lands in the `states` table's
`state_json` — where the computed column `states.platform`
(`devops/migrations/21-states-platform.sql`) exposes it — and in
`responses.metadata` (which is `state.md`).

The platform is also threaded as a first-class column on `responses`.
`transition.js`'s `actionsResponses` receives `platform` (derived from the
event by `transition()`) and passes it to `responseVals` in
`lib/responses/responser.js`, which includes it in the response payload.
Scribble writes it to the nullable `responses.platform` column (migration 26).
It is stored there because `credentials` cascades on user delete, which would
otherwise strip the platform binding from history — see
`planning/conversation-identity.md` §3.1.

It is persisted for **observability and downstream consumers**, not for routing.
`md.platform` and `md.pageid` are **never read back** to decide where a message goes.

Why it matters: synthetic re-entry events (dean timeouts, follow-ups,
repeat-payments) have `source.type: 'synthetic'`, not a real platform.
Outbound `SendMessageCommand`s must carry the conversation's actual platform
or message-worker rejects/misroutes them. `transition.js` resolves both routing
components **from the event only**:

```js
const page     = parsedEvent.source.account_id   // no md.pageid fallback
const platform = eventPlatform(parsedEvent)      // no md.platform fallback
```

`eventPlatform` (`lib/typewheels/utils.js`) reads `source.type` for real platform events
and `source.platform` for synthetic ones (`parseSyntheticEvent` surfaces the payload's
top-level `"platform"`, which every poster now sends — §7.3.1). It never returns
`'synthetic'`.

**Both `md` fallbacks were removed in §7.1** and both were the same defect as the
user-keyed state cache, one layer down:

- `state.md.platform` (was `transition.js:37`) — the platform recovery.
- `state.md.pageid` (was `transition.js:28`) — **worse in consequence, and missing from the
  original root-cause inventory.** `page` is what `getForm(pageid, shortcode, startTime)`
  and every outbound command are built from, so a conversation served a cached state from
  another account routed its *outbound messages* to the other researcher's page. Recorded
  here so the finding is not lost again; see `planning/conversation-identity-test-plan.md`
  §0.9-3.

Two greppable tags replace the silent guesses:

| Tag | Means | Where |
|---|---|---|
| `EVENT_ACCOUNT_MISSING` | the event carried no `account_id`; `getForm` is about to be called with `undefined` | `transition.js` |
| `EVENT_PLATFORM_GUESSED` | the event carried no platform; `'messenger'` was assumed | `utils.js eventPlatform` |

**Removing the `md.platform` fallback raises the cost of a *wrong* platform on the event,
and linksniffer is the one producer that can send one.** `documentation/event-envelope.md`
("linksniffer sends the triple, but assumes the platform on legacy links") documents that a
webview link with hand-authored params carries no platform, so linksniffer assumes
`messenger` and logs `[LINKSNIFFER_PLATFORM_ASSUMED]`. On a WhatsApp survey that assumption
is wrong. Before §7.1 the wrong value was harmless, because `transition.js` preferred
`state.md.platform` over the event. Now:

- the cache key is `state:messenger:<whatsapp_account>:<user>` — a conversation that does not
  exist, so every such event costs a full replay; **and**
- the outbound commands carry `platform: 'messenger'` for a WhatsApp account, so
  message-worker misroutes or rejects them.

Note that `EVENT_PLATFORM_GUESSED` does **not** fire here: the platform is present, it is
just wrong. The instrument is linksniffer's own `[LINKSNIFFER_PLATFORM_ASSUMED]` counter.
`documentation/event-envelope.md` documents that WhatsApp surveys must use first-party field
types (`link_tracking` and `moviehouse`), which always stamp the platform explicitly.

`EVENT_PLATFORM_GUESSED` is **transitional**. `eventPlatform`'s old comment justified the
silent `'messenger'` default as "exact for all conversations predating WhatsApp support",
which was true when written and is false now: a WhatsApp conversation whose event lost its
platform gets guessed as Messenger and its commands rejected. It stays a guess only until
the last synthetic posters land (linksniffer is being fixed in parallel and will send
`platform=messenger` explicitly as a temporary, measured assumption). Sequence for
finishing the job: grep the tag; when it reads zero for 24h, set `STRICT_EVENT_PLATFORM=1`
(staging first — it makes `eventPlatform` **throw** instead of guessing), then delete the
fallback and the flag.

### Replybot as a synthetic poster

`lib/index.js` `publishReport` POSTs a `machine_report` to hermes' `/synthetic` endpoint on
**every** report, which makes replybot one of the two highest-volume synthetic producers in
the system.

```jsonc
{
  "user":       "<report.user>",
  "account_id": "<account>",
  "platform":   "messenger" | "whatsapp",
  "event":      { "type": "machine_report", "value": { /* the report */ } }
}
```

All three are **required** by the event envelope contract
(`documentation/event-envelope.md`); the request carries `X-Vlab-Poster: replybot`.

**Where `account_id` and `platform` come from, and why in that order.** The
**normalized envelope on the raw inbound event wins** — hermes stamps top-level
`account_id` and `platform` on every event, and the envelope is the single source of
conversation identity precisely because `md.pageid` / `md.platform` are the fields that
bleed between accounts. Only if the envelope lacks them does `publishReport` fall back to
`report.page` / `report.platform`, which `transition()` derives (and which *do* consult
`state.md`). That fallback is a transitional bridge for events produced before hermes
started stamping, not the intended path.

`transition()` has always computed the platform and dropped it on the floor; it is now
carried on the report alongside `page`.

**Why the envelope has to come first, concretely.** A `CORRUPTED_MESSAGE` report — thrown
by `parseEvent` on an unknown `source` or missing fields — has neither `page` nor `platform`,
because it never reached the state machine. Today that report still resolves downstream via
the `state.md.pageid` fallback. Reading the envelope off the raw event is what keeps that
path working once the fallback goes away, and a corrupted-message report is exactly the one
that must not be lost: it is what drives the conversation into `ERROR`.

When either component is missing, `publishReport` logs
`MISSING_CONVERSATION_ON_REPORT` and still POSTs — during the rollout the gate is off, and
swallowing the report would lose the error. Once the gate is on, hermes rejects it loudly,
which is the intended design.

Invariant: `md.platform` never holds `'synthetic'` — `eventPlatform`
whitelists real platforms only. Payment events published to
`VLAB_PAYMENT_TOPIC` also carry a top-level `platform` field. It is now passed into
`actionsResponses(..., platform)` from `transition()` — i.e. derived from the event, the
same rule as `page` — and threaded through the `act()` ctx into `_wrapPayment`
(`machine.js`). It used to be read from `newState.md.platform` with a `'messenger'`
fallback.

Note: `synthetic_conversation_started` is NOT currently categorized as a
REFERRAL by `machine.js categorizeEvent` (it falls through to UNKNOWN/no-op),
so conversations cannot currently start from a synthetic event; the
platform-hint handling in `getMetadata` is nonetheless in place should that
path be wired up. Pre-normalized UniversalEvents injected through
`/synthetic` (parseEvent passes objects with an `event_type` straight
through) DO start conversations and carry their own `source.type`.

## First-party URL Types: `link_tracking` and `moviehouse`

Replybot owns the complete URL end-to-end for two field types that researchers write. The researcher supplies only content — a destination URL or a Vimeo video ID — and chooses the type; replybot stamps the conversation identity (participant, account, platform) and hosts both services. This replaces the prior approach of researchers hand-authoring webview URLs with query parameters, which distributed four failure modes across surveys.

### The field types

**`link_tracking`:** Send a link as a button, record the click, optionally wait.

```yaml
type: link_tracking
url: "https://asiapacific.unwomen.org/en/countries/india"
buttonText: Visit UN Women
keepMoving: true
```

Destinations work with `tel:`, `mailto:`, and `sms:` the same way; all are tracked identically. Pair with `wait` to hold the conversation until the participant clicks:

```yaml
type: link_tracking
url: "https://example.com/resource"
buttonText: Read more
responseMessage: Click the button to continue
wait:
  op: or
  vars:
    - type: external
      value:
        type: linksniffer:click
    - type: timeout
      value: 1 day
```

**`moviehouse`:** Play a Vimeo video with events for play, pause, seek, finish, and a 30-second heartbeat.

```yaml
type: moviehouse
videoId: "164118668"
buttonText: Watch the video
wait:
  type: external
  value:
    type: moviehouse:play
```

Quote the video ID — unquoted, YAML reads it as a number, which can silently truncate leading zeros.

Both types default `extensions: false` (researcher can override) because Messenger defaults `messenger_extensions` to true, requiring domain whitelisting or the button fails to open. They emit `metadata.type === 'webview'` on the wire as the transport discriminator.

### Configuration: public hostnames from env vars

The base addresses come from config, read exactly like every other service address (BOTSERVER_URL, FORMCENTRAL_URL):

```javascript
const LINKSNIFFER_URL = process.env.LINKSNIFFER_URL   // e.g. "https://links.vlab.digital"
const MOVIEHOUSE_URL = process.env.MOVIEHOUSE_URL     // e.g. "https://virtuallab-videos.netlify.app"
```

These are set in the `replybot.env` block of `devops/values/production.yaml` and `devops/values/staging.yaml`, and they are **public hostnames** — a participant's phone browser opens them. They are not cluster-internal service names.

If either env var is unset or blank, the error is thrown at the point of use, not at startup. A startup refusal would take down all of replybot for a gap affecting one field type and would break every dev/test environment. The thrown error carries **no tag**, so `transition.js` routes it to the untagged `STATE_ACTIONS` catch-all, which downstream reads as "platform fault" (correct — a missing env var is ops, not study config) and which is listed in `DEAN_ERROR_TAGS` in production.yaml, so dean retries it automatically once the config is fixed.

### Canonical conversation-identity params

Because replybot owns both ends, there is **ONE canonical set of query param names**, read by both linksniffer and moviehouse:

```javascript
const IDENTITY_PARAMS = {
  user: 'vlab_user',          // participant id
  account: 'vlab_account',    // account id
  platform: 'vlab_platform'   // 'messenger' | 'whatsapp'
}
const VIDEO_PARAM = 'vlab_video'  // moviehouse only; the Vimeo video id
```

The `vlab_` prefix is deliberate: it makes collision structurally impossible rather than merely unlikely. Unprefixed names like `id` used to mean "the participant" on linksniffer and "the Vimeo video" on moviehouse — the exact collision that forced two param schemes. Nothing else in the system and nothing on a destination site is called `vlab_*`.

**linksniffer's destination params are content, not identity**, so they keep their names:
- `url` — the destination with the protocol stripped
- `p` — the protocol (`https`, `http`, `tel`, `mailto`, `sms`)

### Legacy fallbacks are load-bearing

URLs delivered to participants before a deploy get clicked after deploy (Messenger's 24-hour window). linksniffer reads the canonical `vlab_*` names first, then falls back to legacy names:

```javascript
vlab_user → id
vlab_account → account_id → pageid
vlab_platform → platform
```

An empty canonical param does not shadow a legacy one — `firstNonEmpty` skips empties because an empty-string identity would become a poisoned cache key downstream.

### Translator functions (pure)

`lib/generic-translator.js` exports:

- **`identityParams(ctx)`** — Extracts the conversation triple as query params from context. Returns `{ params, missing }` with missing component names. Logs nothing by itself; the caller decides whether to warn.
- **`splitDestination(destination)`** — Parses a `tel:`, `mailto:`, `sms:`, or `https:` destination into `{ url, protocol }`.
- **`buildServiceUrl(base, params)`** — Constructs `base?param1=val1&param2=val2`.
- **`buildLinkTrackingUrl(base, destination, ctx)`** — Full pipeline: splits destination, stamps identity, builds final URL.
- **`buildMoviehouseUrl(base, videoId, ctx)`** — Full pipeline: stamps identity, builds final URL with `videoId`.

The impure shell is **`serviceBase(envVar, fieldType, ref)`** — reads the env var, validates it has a scheme, throws with tags `[MISSING_SERVICE_URL]` or `[INVALID_SERVICE_URL]` if not, returns the base.

All identity extraction and URL building is pure. The log line for incomplete identity (missing participant, account, or platform) is a `warn` with **`tag: "FIRST_PARTY_URL_INCOMPLETE"`** and the fields `field_type`, `ref` and `missing` (the component names) — it never throws.

### Unchanged: validator and machine.js wiring

`replybot/lib/generic-validator.js` has `link_tracking` and `moviehouse` entries mapped to `validateStatement` — these are **not optional**. The field type promotion in `addCustomType` (form.js) promotes them exactly like webview, and `machine.js:1119` calls `validator()` with the promoted type.

Semantics of `keepMoving` / `wait` / `responseMessage` are preserved EXACTLY: the translator spreads `...md` into the message metadata first, and `machine.js` reads those by name off the metadata (`md.keepMoving`, `md.wait`), never by field type.

### Raw webviews are untouched

A hand-authored `webview` field is sent exactly as the researcher wrote it — no host matching, no decoration, byte-identical output, even when it points at one of our own hosts:

```json
{
  "type": "webview",
  "url": "https://asiapacific.unwomen.org/en/countries/india",
  "buttonText": "Visit UN Women",
  "extensions": false,
  "keepMoving": true
}
```

To get tracking on a link to our own host, the researcher changes the field's `type` to `link_tracking` or `moviehouse`.

### Production hostnames

- `links.vlab.digital` → 302 redirect, working. This is the production linksniffer host and matches `linksniffer.ingress.hosts[0].host`.
- `staging.links.vlab.digital` → 200 (staging linksniffer).
- `virtuallab-videos.netlify.app` → 200 (production moviehouse). `staging--virtuallab-videos.netlify.app` → 200 (staging).
- `gbvlinks.nandan.cloud` → dead. TLS fails (no Ingress claims the hostname, nginx serves the ingress controller's self-signed certificate); carries 193 stored fields.
- `virtuallab-videos.netlify.com` → dead. 404 (`.netlify.com` alias, retired); carries 490 stored fields.

## WhatsApp Entry Points

WhatsApp conversations are initiated via three distinct paths, all reaching the same referral-based survey start logic in `machine.js`:

### Entry Point 1: Click-to-WhatsApp (CTWA) Referral Object

Production path for ad-driven conversions. User clicks a Click-to-WhatsApp ad or promotional link that includes a referral object.

**Flow:**
1. User clicks a CTWA ad (configured on Meta's Ad Manager, or a direct click-to-WhatsApp link with referral data)
2. User's first inbound message arrives at Hermes (`POST /whatsapp`, `handlers.rs:handle_whatsapp()`) with `messages[].referral: { source, source_id, ctwa_clid, headline, body, ... }`
3. Hermes stamps with `source: "whatsapp"` and `phone_number_id` (`event.rs:stamp_whatsapp_event()`), publishes raw event to Kafka unchanged
4. Replybot's event-normalizer (`categorizeWhatsAppEvent`) recognizes `data.referral`
5. If the referral has no usable `ref`, `_refFromText(data)` derives one from the ad's autofill text on `text.body`; the rest of the referral object is preserved unmutated
6. Returns `event_type: 'conversation_started'`, `payload.referral: data.referral`
7. `getMetadata()` (`typewheels/utils.js`) extracts the form shortcode and all sibling `key.value` pairs from `payload.referral.ref` via `_group()`
8. Machine's REFERRAL case resolves survey by shortcode via formcentral
9. Survey starts with no-retake enforcement

**Referral object structure (from a real production webhook, 2026-08-16):**
```javascript
{
  // NOTE: no `ref`. Every field here is Meta-assigned; the form shortcode
  // arrives separately, on the autofill message's text.body.
  "source_url": "https://fb.me/9nJxtZGUu",
  "source_id": "120254866237980150",    // ad id when source_type is "ad";
                                        // a POST id when it is not
  "source_type": "ad",                  // "ad" | "post" | ...
  "headline": "Virtual Lab survey",
  "body": "ad body text",
  "media_type": "image",
  "image_url": "https://scontent-....fbcdn.net/...",
  "ctwa_clid": "AfiIcrJAS9Ee...",       // click tracking ID (Conversions API)
  "welcome_message": { "text": "..." }
}
```

Earlier revisions of this README showed `"source": "ads"` here. That spelling
appears in no production payload, hermes type, or test fixture in this repo — it
looks like a transcription of *Messenger's* referral `source` field (`"ADS"`,
`"SHORTLINK"`). The real WhatsApp key is `source_type`, value `"ad"`.

**What is and is not mapped into `state.md`:**

- **Form + targeting metadata**: `form`, plus arbitrary `key.value` pairs. Since
  `v0.0.217` these ride in on the ad's **autofill message** (`text.body`), not on
  the referral, giving CTWA the same targeting transport as
  `m.me?ref=form.ABC.key.value`. The older claim that WhatsApp had "no mechanism
  to pass targeted metadata" is retired — the real constraint is that the token
  is authored per ad *creative* rather than per click.
- **`ad_id`**: from `source_id`, but **only when `source_type` says the arrival
  came from an ad**. On an organic reshare of a page post, `source_id` is a post
  id; capturing it would write post ids into the ad_id field, where they can
  never match vlab's `(network, ad_id)` mapping. See
  `documentation/referral-form-resolution.md` § "Ad identity (`md.ad_id`)".
- **`vt`**: the attribution join token, present only for a study using the
  **encoded ref** (`r.<base64url>`). `getMetadata` decodes it locally into
  `md.form` + `md.vt`; a ref that will not decode throws `RefDecodeError` rather
  than falling through to the fallback survey. `vt` is fly-owned — deleted
  unconditionally before the decode branch, so a dotted ref cannot inject a join
  key. This is what vlab actually attributes on now; `ad_id` reaches only ~31% of
  Messenger ad entrants and is kept for monitoring. See
  `documentation/referral-form-resolution.md` § "The encoded ref".
- **Not mapped**: `ctwa_clid`, `headline`, `body`, `media_type`, `source_url`,
  `image_url`, `welcome_message` are preserved on the raw event but do not reach
  state metadata. (`ctwa_clid` in particular is deliberately deferred.)

**Key:** The referral object is a Meta-level webhook field; it comes ONLY from CTWA ads or explicit Meta referral links, not from plain wa.me links or manual user typing.

### Entry Point 2: Bare-Text Reference Token

Fallback path for testing and direct wa.me links. Any plain text message matching a specific pattern triggers survey entry.

**Pattern:** Message body (trimmed) must exactly match `WHATSAPP_ENTRY_REF`
(`lib/event-normalizer.js`), case-insensitive. Each token is unreserved
characters or a percent escape, and the `form` pair may appear anywhere on an
even token boundary:

```js
/^(?:start\s+)?((?:(?:[A-Za-z0-9_-]|%[0-9A-Fa-f]{2})+\.(?:[A-Za-z0-9_-]|%[0-9A-Fa-f]{2})+\.)*)form\.((?:[A-Za-z0-9_-]|%[0-9A-Fa-f]{2})+)((?:\.(?:[A-Za-z0-9_-]|%[0-9A-Fa-f]{2})+)*)$/i
```

Capture groups are leading `key.value` pairs / shortcode / trailing tokens.
`_refFromText()` reassembles them and is the **single shared helper** for both
WhatsApp text entry paths — this bare-text one and the CTWA autofill recovery in
Entry Point 1 — so the two cannot drift apart. An encoded recruitment ref
(`r.<base64url>`) is matched first, by the disjoint `WHATSAPP_ENTRY_REF_ENCODED`.

- Valid: `form.flysmoke`, `FORM.FLYSMOKE`, `start form.myform`, ` form.flysmoke ` (surrounding whitespace is trimmed before matching)
- Valid with metadata (since v0.0.217): `form.flysmoke.creative.3b.gender.men` → `md` gets `creative`/`gender`, matching `m.me?ref=` on Messenger
- Valid with the form pair **anywhere** in the list (since v0.0.219): `creative.3b.gender.men.form.flysmoke` resolves identically
- Invalid: `tell me form.flysmoke` (extra text—no match), `form.` (no shortcode)
- Invalid: `creative.form.ABC` — see the even-boundary rule below

Only the literal `form` token is lowercased, wherever it sits in the list; the
shortcode and all metadata tokens keep the case as typed. An odd token count
(`form.ABC.creative`) matches deliberately — `_group` leaves the dangling key
`undefined` rather than throwing, so the survey still starts.

**Order-independence and the even-boundary rule (v0.0.219).** The `form` pair no
longer has to come first, which is what `_group` always implied and what
Messenger's production refs have always looked like
(`creative.3b.gender.men.form.hpvintrotriple`). It must, however, *begin on an
even token boundary*: `_group` pairs tokens two at a time, so a `form` token
landing in a value slot resolves to no form at all (`creative.form.ABC` groups
to `{ creative: 'form', ABC: undefined }`). The leading `(?:key\.value\.)*`
group enforces that, and such a message is deliberately left as `user_text`
rather than synthesized into a referral that could only resolve to
`FALLBACK_FORM`.

Before v0.0.219 the pattern was anchored on a leading `form.`, which silently
dropped every form-last ref to `FALLBACK_FORM` — a live survey owned by another
researcher, so the misroute looked like a completion. Reproduced live on
2026-08-16 against `replybot-v0.0.218`; see
`documentation/referral-form-resolution.md` § "CTWA autofill order-independence".

**Percent-encoded values are supported.** Targeting values with spaces travel
encoded — `form.ABC.creative.Static%20English%20-%20Girls` →
`creative: 'Static English - Girls'`. This matters most on CTWA, where there is
no advertiser-settable `ref` and the autofill text is the only carrier.

The gate accepts only well-formed escapes (`%[0-9A-Fa-f]{2}`), never a bare `%`:
`%zz`, a trailing `%`, or a truncated `%2` would make `decodeURIComponent`
throw, `getMetadata` would swallow it (`catch (e) { md = {} }`), and the user
would silently land on `FALLBACK_FORM`.

Well-formed hex is necessary but not sufficient — `%FF`, `%C3`, `%80` are valid
octets that still throw, because they are not valid UTF-8. `getMetadata` decodes
**per token** (`_decodeToken`) and keeps an undecodable token raw, so one bad
value can no longer discard the whole `md` (including `form`) and cost the user
their survey.

**Encoding caveats for link and ad authors:**
- Raw `&` and `#` inside a `wa.me?text=` value silently truncate the prefilled
  message. Percent-encode them (`%26`, `%23`).
- Python's `quote()` never encodes `.`, `-`, `_` or `~`. A `.` in a value
  **corrupts the pair structure** (it reads as a separator), and `~` is not in
  the gate's alphabet so the match fails outright. Encode or strip both.

**Flow:**
1. User sends plain text via wa.me link (e.g., `https://wa.me/1023456789?text=form.flysmoke`), manual SMS-like typing, or smoke testing
2. Inbound message arrives with `messages[].text.body = "form.flysmoke"` and NO `referral` field
3. Hermes stamps and publishes raw event to Kafka
4. Replybot's event-normalizer (`categorizeWhatsAppEvent` → `_refFromText`) tests the text against `WHATSAPP_ENTRY_REF` when no referral is present
5. On match, **synthesizes** `event_type: 'conversation_started'`, `payload.referral: { ref: "<whole matched ref>" }`
6. `getMetadata()` extracts the form shortcode and metadata pairs from the synthesized referral
7. Machine's REFERRAL case processes identically to CTWA referral path
8. Survey starts with no-retake enforcement

**Why strict full-match:** Prevents mid-survey user replies from accidentally
re-triggering a survey entry. An existing user answering a question must not be
interrupted if their answer happens to mention "form.myform". The pattern is
anchored `^…$` with no `m` flag, and every token is `[A-Za-z0-9_-]+` separated by
literal dots — so **no whitespace can appear anywhere inside the token list**
(the only whitespace admitted is the optional leading `start `). Any surrounding
prose forces a space into a position where only a token character or `.` is
legal, and the match fails. This holds for form-last refs too:
`I already did creative.x.form.abc yesterday` stays `user_text`.

**Shortcode extraction and case:**
- The pattern's three groups are leading pairs / shortcode / trailing tokens; `_refFromText` re-emits them with the literal `form` token lowercased
- The shortcode and every metadata token are preserved exactly as typed
- `FORM.MyForm` → ref becomes `form.MyForm`
- `Creative.X.FORM.MyForm` → ref becomes `Creative.X.form.MyForm`
- The whole ref body is returned; key/value parsing belongs to `getMetadata()`/`_group()` and is not duplicated in the normalizer

**e2e-tested paths** — `lib/event-normalizer.test.js`, describes "bare-text form
ref entry (wa.me links, smoke tests)", "Messenger-parity metadata", "form pair in
any position (order-independent)", "mid-survey free text never re-triggers
entry", "CTWA referral without a ref", and the end-to-end "WhatsApp entry text →
md.form":
- `form.<shortcode>` typed manually or via wa.me?text= prefill
- `start form.<shortcode>` (user explicitly says "start")
- Form pair leading, trailing, and mid-list, including the live CTWA case `ctwaprobe.alpha.creative.Ad1H.form.probetest`
- Case-insensitive regex but case-preserving shortcode (user types FORM.MYFORM or Form.MyForm)
- Whitespace tolerance (leading/trailing spaces stripped before matching)
- Underscore and hyphen in shortcode allowed
- Rejects mid-text refs, form-first and form-last
- Rejects bare `form.` without shortcode, and `creative.form.ABC` (odd token boundary)

The end-to-end describe is the one that matters most: it drives **raw**
hermes-shaped webhooks through `parseEvent` into `getMetadata` and asserts the
resolved `md.form`, rather than only asserting that the regex matched.
(`lib/typewheels/events.test.js` is a fixtures module of already-normalized
events, so it cannot exercise normalization.)

### Entry Point 3: Pre-Normalized UniversalEvent (/synthetic)

Staging and testing path. No Meta webhook required; inject a fully-formed UniversalEvent directly.

**Flow:**
1. POST a pre-normalized UniversalEvent JSON to `POST /synthetic` (`hermes/src/handlers.rs:handle_synthetic()`)
2. Event includes `source.type: 'whatsapp'`, `event_type: 'conversation_started'`, `payload.referral.ref: "form.<SHORTCODE>"`
3. Hermes publishes to Kafka as-is (no re-parsing needed; `parseEvent` recognizes pre-formed events with `event_type` field)
4. Replybot consumes and routes to REFERRAL handler
5. Machine calls `getForm` with WhatsApp account_id and shortcode
6. Survey starts

**Example payload:**
```json
{
  "event_id": "evt_test_001",
  "user_id": "27123456789",
  "timestamp": 1721678400000,
  "source": { "type": "whatsapp", "account_id": "1023456789" },
  "event_type": "conversation_started",
  "payload": {
    "type": "conversation_started",
    "trigger": "referral",
    "referral": { "ref": "form.testform" }
  },
  "raw": {}
}
```

**Use case:** Repeatable testing without Meta webhook setup or CTWA ad configuration.

### Non-Entry: Plain Text Not Matching Reference Pattern

A WhatsApp user sending plain text that does NOT match the form ref pattern (e.g., "hi", "help", "how do I join") with no referral object:
- Normalizes as `event_type: 'user_text'` (`categorizeWhatsAppEvent`, text branch)
- Machine's TEXT handler finds no active conversation and ignores the message (no-op)
- User receives no bot reply

This is intentional: WhatsApp is a customer-service platform, not a broadcast tool. Users must explicitly request a survey via an entry point (CTWA ad, form-ref link, or /synthetic), not stumble into one via casual text. Unlike Messenger (which has a "Get Started" button offering opt-in), WhatsApp conversations are always user-initiated and require explicit entry.

### Metadata Extraction (`getMetadata` in `typewheels/utils.js`)

All three entry paths converge on the same `getMetadata(event)` function:
- Only `event_type: 'conversation_started'` events extract metadata
- Parses the `referral.ref` string by splitting on `.` and grouping pairs via `_group()`
- `_group()` is **order-independent** — it pairs tokens two at a time from index 0, so the `form` pair can sit anywhere in the list as long as it starts on an even boundary
- **Messenger example:** `creative.x.gender.men.form.ABC` → `{ creative: "x", gender: "men", form: "ABC" }`
- **WhatsApp CTWA example:** ref recovered from the ad's autofill text — `ctwaprobe.alpha.creative.Ad1H.form.probetest` → `{ ctwaprobe: "alpha", creative: "Ad1H", form: "probetest" }` (the Meta-assigned referral fields are still not mapped)
- **WhatsApp bare-text example:** synthesized as `{ ref: "creative.x.form.ABC123" }` → `{ creative: "x", form: "ABC123" }`

**Platform tracking:** `md.platform = eventPlatform(event)` persists `'messenger'` or `'whatsapp'` with the conversation state, so synthetic re-entry events (dean timeouts, follow-ups) recover the correct platform.

### Testing

`npm test` runs the full mocha suite via the quoted glob `'lib/**/*.test.js'`
(mocha expands it; unquoted, the shell would skip top-level `lib/*.test.js`
files like `event-normalizer.test.js` and `generic-translator.test.js`).
Test fixtures for UniversalEvents live in `lib/typewheels/events.test.js` and
must mirror the normalizer's real output shapes.

(The former chat-log publisher — `lib/chat-log/publisher.js` and
`VLAB_CHAT_LOG_TOPIC` — was removed with the platform abstraction; see
`documentation/chat-message-logging.md`.)
