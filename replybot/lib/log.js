const pino = require('pino')

const SERVICE = 'replybot'

// Keys that hold participant data or message payloads. They are removed from
// every line at every level, so a call site that passes one by mistake cannot
// leak it. See documentation in replybot/README.md, "Logging".
const NEVER_LOG = ['md', 'qa', 'state_json', 'newState', 'responses', 'text', 'body', 'message']

// The redactor's `*` matches exactly one level and has no recursive form (`**`
// is silently ignored), so every depth must be listed. Four levels below the
// top covers any structured field a call site builds; payload objects are never
// passed in the first place.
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

// A stack without the multi-line message at its head: the frames, prefixed by
// the error's name and first message line.
function thinStack(e) {
  if (!e || typeof e.stack !== 'string') return undefined
  const frames = e.stack.split('\n').filter(l => /^\s+at /.test(l))
  return [`${e.name || 'Error'}: ${oneLine(e.message)}`, ...frames].join('\n')
}

function errFields(e) {
  if (e instanceof Error) return { err: oneLine(e.message), stack: thinStack(e) }
  return { err: oneLine(e) }
}

function createLogger({ level = process.env.LOG_LEVEL || 'info', destination } = {}) {
  const options = {
    level,
    messageKey: 'msg',
    base: { service: SERVICE },
    timestamp: () => `,"ts":"${new Date().toISOString()}"`,
    formatters: { level: label => ({ level: label }) },
    serializers: { err: v => (v instanceof Error ? oneLine(v.message) : v) },
    redact: { paths: redactPaths(NEVER_LOG, REDACT_DEPTH), remove: true },
  }
  return destination ? pino(options, destination) : pino(options)
}

const log = createLogger()

module.exports = { log, createLogger, errFields, oneLine, thinStack, NEVER_LOG, REDACT_DEPTH }
