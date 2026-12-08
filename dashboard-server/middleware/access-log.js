const { log: defaultLog } = require('../lib/log')

// Liveness and readiness probes hit this every few seconds; a line per probe
// would be most of the service's output.
const SKIP = /^\/health(\/|$)/

// The query string is never logged: it can carry tokens and email addresses.
function pathOf(originalUrl) {
  return String(originalUrl || '').split('?')[0]
}

// One JSON line per request, written when the response finishes. Method, path,
// status and duration only; never bodies or headers.
function accessLog(log = defaultLog) {
  return (req, res, next) => {
    const path = pathOf(req.originalUrl || req.url)
    if (SKIP.test(path)) return next()

    const start = process.hrtime.bigint()
    res.on('finish', () => {
      const duration_ms = Number(process.hrtime.bigint() - start) / 1e6
      log.info(
        { method: req.method, path, status: res.statusCode, duration_ms: Math.round(duration_ms * 10) / 10 },
        'request',
      )
    })
    return next()
  }
}

module.exports = { accessLog, pathOf }
