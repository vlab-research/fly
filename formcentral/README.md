# formcentral

HTTP service that stores and serves survey translators and looks surveys up by
parameters (`GET /surveys`, `GET /translators/:surveyid`, `POST /translators`,
`GET /health`). It reads and writes the `surveys` and `translators` tables.

## Configuration

| Variable | Required | Purpose |
|---|---|---|
| `CHATBASE_DATABASE`, `CHATBASE_HOST`, `CHATBASE_PORT`, `CHATBASE_USER`, `CHATBASE_PASSWORD`, `CHATBASE_SSLMODE`, `CHATBASE_MAX_CONNECTIONS` | yes (password and sslmode optional) | database connection |
| `PORT` | yes | HTTP port |
| `LOG_LEVEL` | no (default `info`) | `debug`, `info`, `warn` or `error` |

## Logging

One JSON object per line on stdout through the shared
`github.com/vlab-research/fly/logging` module (`logging.Init("formcentral", LOG_LEVEL)`;
standard in `planning/logging-normalization.md` §3). The service logs only
lifecycle and fatal faults; request and response bodies (surveys, translators)
are never logged.

| `msg` | Level | Fields | Meaning |
|---|---|---|---|
| `formcentral listening` | info | `addr` | startup |
| `formcentral failed` | error | `err` | a fatal config or database fault; the process exits 1 |
| `formcentral stopped` | error | `err` | the HTTP server returned |
