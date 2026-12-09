# Logging rules for Fly services

Cross-service rules for what a Fly service writes to its logs, and the three
guards that keep personal data out of them. The full rationale, the per-service
inventory and the rollout are in `planning/logging-normalization.md`; the Go
logger is documented in `logging/README.md`.

## Line shape

One JSON object per line on stdout, no colour, no multi-line text. Required
keys: `ts` (RFC 3339 UTC), `level` (`debug`, `info`, `warn`, `error`),
`service`, `msg` (a constant, never interpolated). Identifiers go in fields:
`user_id`, `account_id`, `platform`, `event_ts`, `command_id`, `error_code`,
`err`. A stack trace is one string field.

Promtail turns `level` into a Loki label for `vprod` and `vstag`
(`devops/loki.yaml`), so `{namespace="vprod",level="error"}` selects every
error in Fly without scanning. Every other field is parsed at query time with
`| json`: ids are unbounded and would multiply Loki's streams.

## Never log

Log identifiers, kinds, counts and error codes. Never a value a participant
typed or that describes them, and never a secret:

- free-text answers and `qa`; `md` (hidden fields); `state_json` and `newState`;
  `responses`
- payment details: payout numbers, operators, amounts tied to a person,
  `custom_identifier`
- message bodies, inbound or outbound; raw webhook, request and response bodies
- whole Kafka messages or database rows, including inside an error string
- tokens, API keys, `Authorization` headers, an interpolated provider request

Payloads are not logged at any level, debug included. To look at one, read it
from the database by `(user_id, event_ts)`. `user_id` itself is logged raw.

## The three guards

1. **Wrappers.** Each language's logger drops the never-log keys at every level:
   the shared Go `logging` module (`ReplaceAttr`), pino `redact` in replybot's
   `lib/log.js`, and hermes's formatter, which never takes a body field. Each has
   a fixture test that feeds it a real payload and asserts the output is clean.
   A mistaken call site cannot leak through a wrapper, but only a call that goes
   through one is protected.
2. **CI lint** (`.github/workflows/log-lint.yml`, `devops/lint-logs.py`). It
   catches the call sites that bypass or defeat a wrapper. It runs on every pull
   request and push to main, and fails with `path:line: [rule] message`.
3. **Loki check** (`devops/loki-privacy-check.sh`). It queries the live logs for
   what the first two missed. Run it after each deploy.

### The lint rules

| Rule | Flags |
|---|---|
| `js-inspect` | `util.inspect(` anywhere in Node code |
| `js-console-in-replybot` | any `console.*` in `replybot/lib` (use `lib/log.js`) |
| `js-log-payload` | a log call (`console.*`, `log.*`, `logger.*`) whose argument is a bare `state`, `report`, `event`, `newState`, `body`, `md`, `qa` or `req.body`, a `.md`/`.qa`/`newState`/`state_json` property, directly or through `JSON.stringify`. Passing the object to a function (`summarize(event, state)`) is fine: the function decides what is logged |
| `go-http-dump` | `httputil.DumpRequest`, `DumpRequestOut`, `DumpResponse` |
| `go-kafka-value` | `string(x.Value)` in a log or error call |
| `go-verbose-verb` | `%+v` or `%#v` in a log, `fmt.Print*` or `fmt.Errorf` call |
| `go-fmt-print` | `fmt.Print*` in dinersclub and message-worker (use `slog`) |
| `rs-print` | `println!`, `eprintln!`, `dbg!` in `hermes/src` |
| `rs-debug-payload` | `{:#?}`, or `{:?}` / `?x` of a body, payload, value, json or webhook in a tracing macro. Names ending `_type`, `_kind`, `_len`, `_count`, `_size` are exempt |
| `py-print` | `print(` in `exporter/` |
| `py-log-row` | `%r`, `!r`, or a `row`, `record`, `payload`, `body`, `event`, `message(s)`, `data` interpolation in a log call in `exporter/` |

Test files, `node_modules`, and browser code (`dashboard-client`, `moviehouse`)
are not scanned. The lint is a line-based tripwire, not a parser: it joins a
log call's continuation lines and ignores words inside string literals, but it
cannot follow a payload through a variable. Keep call sites reading like
`slog.Info("sent", "user_id", id, "n", len(items))` and it stays out of the way.

Run it locally:

```bash
python3 -I devops/lint-logs.py            # whole repo
python3 -I devops/lint-logs.py --root DIR # another checkout
python3 -I devops/lint_logs_test.py       # the lint's own tests
```

### Adding an allow-list entry

Edit `devops/lint-logs.allow`. One entry per line:

```
<rule-id | *>  <path-glob>  <reason, required>
```

The reason is mandatory (the lint refuses to start without one) and should say
why the path can never hold participant data, for example "local CLI, never
runs in the cluster" or "test double, receives synthetic traffic only". The
glob uses `fnmatch` on the repo-relative path and `*` also matches `/`, so
prefer a file over a directory. An entry that no longer matches anything is
reported on stderr: delete it. A call site in a service is not an exception:
fix it to log ids and counts.

## Loki check

```bash
kubectl -n monitoring port-forward svc/loki 3100:3100
devops/loki-privacy-check.sh -n vprod -s 24h
```

Four checks, exit 0 when all are clean and 1 when any finds lines (2 on a usage
or connection error):

1. a 9-15 digit run in `msg`, `err` or `tag` of a JSON line (S9 in the plan;
   `user_id` and `account_id` are separate fields and are not examined)
2. a never-log key (`md`, `qa`, `body`, `text`, ...) present as a JSON key
3. a 9-15 digit run in the raw text of services that are not JSON yet, after
   blanking values of known id fields (`user=`, `id=`, `event_ts`, `offset`, ...)
4. leftovers of the old dumps: `EVENT:`/`STATE:`/`REPORT:` lines and `[Object]`

By default the report masks digit runs and prints only key names, so the check
does not copy personal data into a terminal or a ticket; `--reveal` prints the
lines. `--selftest` runs the digit filter against fixtures with no Loki.

What check 3 still gets wrong. False positives: an unnamed 9-15 digit number
(a byte count, an epoch outside a named field); add the field name to
`ID_FIELDS` in the script. False negatives: a number glued to letters
(`123456789ns`, hex ids), a phone number written with spaces or dashes, a
number under 9 digits, and a free-text answer that is not digits and not under
a never-log key. Pagination is by cursor up to 20 pages of 5000 lines; it warns
when it stops early, so narrow the window.

## Services swept

A sweep of every deployed Fly service for log call sites that write never-log
data found three, all fixed by logging ids and counts instead: exodus's dry-run
line (printed each bail's metadata), linksniffer's bad-URL line (printed the
URL), and smoke-echo (printed webhook bodies and the participant's reply text).
dean, scribble, formcentral, media-proxy, exporter and dashboard-server log
errors and counts only. `facebot` (a test double) and `botserver` (disabled)
still dump objects and are allow-listed.
