# logging — the shared Go logger for Fly services

`github.com/vlab-research/fly/logging` is the one way a Fly Go service writes
logs. It wraps the standard library's `log/slog` and has no dependencies. The
standard it implements — line shape, common fields, level policy, what is never
logged — is `planning/logging-normalization.md` §3.

## What a line looks like

One JSON object per line on stdout:

```json
{"ts":"2026-12-08T19:09:05.128Z","level":"warn","msg":"payment failure withheld","service":"dinersclub","user_id":"<user_id>","provider":"reloadly","error_code":"INSUFFICIENT_BALANCE"}
```

- `ts`: RFC 3339, UTC, milliseconds.
- `level`: `debug`, `info`, `warn` or `error`, lowercase. A custom slog level
  folds into the nearest of these below it.
- `msg`: a constant naming the kind of line. Put values in fields, not in `msg`.
- `service`: on every line.

## API

```go
// In main, before anything logs. level is LOG_LEVEL; "" means info.
if err := logging.Init("dinersclub", os.Getenv("LOG_LEVEL")); err != nil {
    logging.Fatal("dinersclub cannot start", logging.Err(err))
}

slog.Info("payment succeeded", slog.String("user_id", id), slog.String("provider", p))
slog.Error("payment processing fault", logging.Err(err))
```

| Function | Does |
|---|---|
| `Init(service, level string) error` | Builds the logger on stdout and installs it with `slog.SetDefault`. An unknown level still installs it at `info` and returns an error, so the caller can log that error as JSON and exit. |
| `New(w io.Writer, service string, level slog.Leveler) *slog.Logger` | Same logger without installing it. Tests use it to capture lines. |
| `ParseLevel(s string) (slog.Level, error)` | `LOG_LEVEL` → slog level. Accepts `warning` for `warn`. |
| `Err(err error) slog.Attr` | The `err` field. A nil error adds nothing. |
| `Stack() slog.Attr` | The `stack` field: the current goroutine's stack as one string. For `error` lines. |
| `Fatal(msg string, args ...any)` | An `error` line, then exit 1. For faults the process cannot run past (bad config). |

**The stdlib `log` package is bridged.** `slog.SetDefault` points `log`'s
output at the handler, so an unconverted `log.Printf("...")` — in the service or
in a dependency such as `spine` — comes out as a JSON `info` line with the
formatted text as `msg`. That makes adoption a one-line change; converting the
call sites to fields can follow. `log.Fatal` still exits, but its line is
`info`: use `logging.Fatal` instead.

## The guard

The handler's `ReplaceAttr` enforces "never log" (§3.4) at every level,
including `debug`, so a mistaken call site cannot leak:

1. **Never-log keys are dropped**, at any depth, case-insensitively: `md`, `qa`,
   `state_json`, `newState`, `responses`, `text`, `body`, `message`,
   `payment.details` (and `details` inside a `payment` group), `phone`,
   `account_number`, `custom_identifier`, and secrets: `authorization`,
   `cookie`, `token`, `access_token`, `refresh_token`, `password`, `secret`,
   `api_key`, `apikey`. A group with one of these names loses all its contents,
   and an emptied group is not written.
2. **Whole structures are refused.** slog marshals a struct, map or
   `json.RawMessage` passed with `slog.Any` without showing its keys to
   `ReplaceAttr`, so the guard could not see a phone number inside one. Such a
   value is replaced with `"[omitted <type>: ...]"`. Scalars, errors (as their
   text), durations, times and slices of scalars (`command_ids`) pass.

What the guard cannot see is **text**: a value formatted into `msg` or into an
error string, including every bridged `log.Printf`. That is why the rule is
kept at the call site first — log ids, kinds, counts and error codes; never a
value a participant typed or that describes them — and why a service adopting
the module sweeps its existing `log` calls.

The keys are in `guard.go`. `logging_test.go` feeds a payment-and-state fixture
(a phone number, an amount, an operator, a free-text answer, a secret) through
every level and asserts none of it appears.

## Consuming it

| Where | How it resolves |
|---|---|
| Locally, tests and builds | the root `go.work` lists `./logging`, so every workspace module builds against this directory |
| Docker images | each service's build context is its own directory and has no `go.work`, so the module is fetched by its tag like any dependency. The tag must exist and the service's `go.sum` must have its entries |

A consumer's `go.mod` requires a tagged version:

```
require github.com/vlab-research/fly/logging v0.1.0
```

The module declares `go 1.23` (slog needs 1.21; 1.23 is the oldest Go any Fly
consumer builds with), so it never forces a consumer's toolchain up.

### Releasing

Tags are `logging/vX.Y.Z` (the module lives in a subdirectory, so Go expects
the directory as the tag prefix). They do not match the release workflow's
`<service>-vX.Y.Z` pattern and build no image.

1. Merge the change, then tag the merge commit:
   `git tag logging/v0.1.0 && git push origin logging/v0.1.0`.
2. In each consumer that moves to the new version, outside workspace mode:
   `cd dinersclub && GOWORK=off go get github.com/vlab-research/fly/logging@v0.1.0 && GOWORK=off go mod tidy`,
   and commit `go.mod` and `go.sum`.
3. Only then tag the consumer's image release.

Workspace mode still reads the `go.mod` of each required version, so while a
version is required but not yet tagged, the root `go.work` carries a
version-pinned `replace` to this directory. Remove it once the tag is
fetchable.
