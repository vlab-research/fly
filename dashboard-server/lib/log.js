const pino = require('pino')

const SERVICE = 'dashboard'

// Keys that hold participant data or message payloads. They are removed from
// every line at every level, so a call site that passes one by mistake cannot
// leak it. See dashboard-server/README.md, "Logging".
const NEVER_LOG = ['md', 'qa', 'state_json', 'newState', 'responses', 'text', 'body', 'message']

// The redactor's `*` matches exactly one level and has no recursive form (`**`
// is silently ignored), so every depth must be listed.
const REDACT_DEPTH = 4

function redactPaths(keys, depth) {
  const prefixes = Array.from({ length: depth + 1 }, (_, i) => '*.'.repeat(i))
  const paths = keys.concat(['payment.details'])
  return [].concat(...prefixes.map(p => paths.map(k => p + k)))
}

const ERR_MAX = 300

// One line, bounded. Several thrown messages embed a serialized object after the
// first line; the first line is the part that names the failure.
function oneLine(message) {
  const first = String(message === undefined || message === null ? '' : message).split('\n')[0]
  return first.length > ERR_MAX ? `${first.slice(0, ERR_MAX)}…` : first
}

// The frames, prefixed by the error's name and first message line, so the
// stack never carries a multi-line message.
function thinStack(e) {
  if (!e || typeof e.stack !== 'string') return undefined
  const frames = e.stack.split('\n').filter(l => /^\s+at /.test(l))
  return [`${e.name || 'Error'}: ${oneLine(e.message)}`, ...frames].join('\n')
}

// `log.error({ err }, 'msg')` is the call shape. pino runs `formatters.log`
// before serializers, so the Error instance is still intact here and can
// contribute `stack`; the `err` serializer then reduces it to one line.
function errMessage(v) {
  if (v instanceof Error) return oneLine(v.message)
  if (v && typeof v === 'object') return oneLine(v.message)
  return oneLine(v)
}

function withStack(obj) {
  if (obj && obj.err instanceof Error && obj.stack === undefined) {
    return { ...obj, stack: thinStack(obj.err) }
  }
  return obj
}

// Provider (Facebook, 360dialog) error bodies can echo request details, so only
// the code, type and first message line are kept. `message` itself is a
// never-log key, hence the prefixed name.
function providerErrFields(e) {
  if (!e || typeof e !== 'object') return { provider_error: oneLine(e) }
  return {
    provider_code: e.code,
    provider_type: e.type,
    provider_error: oneLine(e.message),
  }
}

function createLogger({ level = process.env.LOG_LEVEL || 'info', destination } = {}) {
  const options = {
    level,
    messageKey: 'msg',
    base: { service: SERVICE },
    timestamp: () => `,"ts":"${new Date().toISOString()}"`,
    formatters: { level: label => ({ level: label }), log: withStack },
    serializers: { err: errMessage },
    redact: { paths: redactPaths(NEVER_LOG, REDACT_DEPTH), remove: true },
  }
  return destination ? pino(options, destination) : pino(options)
}

const log = createLogger()

module.exports = { log, createLogger, oneLine, thinStack, providerErrFields, NEVER_LOG, REDACT_DEPTH }
