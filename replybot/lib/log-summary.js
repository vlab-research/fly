// Pure builders for the fields replybot logs about an event. Every field is
// copied from an explicit allow-list and must be a scalar, so a state, report
// or event payload cannot reach a log line through here. See replybot/README.md,
// "Logging".

const { parseEvent } = require('./event-normalizer')
const { categorizeEvent } = require('./typewheels/machine')
const { conversationFromRawEvent } = require('./typewheels/utils')
const { oneLine } = require('./log')

const SCALAR_MAX = 200

function scalar(v) {
  if (typeof v === 'string') return v.length > SCALAR_MAX ? v.slice(0, SCALAR_MAX) : v
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'boolean') return v
  return undefined
}

function compact(fields) {
  return Object.keys(fields).reduce((acc, k) => {
    const v = fields[k]
    if (v === undefined || v === null) return acc
    if (Array.isArray(v) && v.length === 0) return acc
    return { ...acc, [k]: v }
  }, {})
}

function parseRaw(raw) {
  if (Buffer.isBuffer(raw)) return parseRaw(raw.toString())
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (e) {
    return null
  }
}

function normalize(parsed) {
  if (!parsed) return null
  try {
    return parseEvent(parsed)
  } catch (e) {
    return null
  }
}

// The conversation and the event's own timestamp: enough to find the event in
// chatroach.messages by (user_id, event_ts), and nothing from its body.
function eventIdentity(rawEvent, userId) {
  const parsed = parseRaw(rawEvent)
  const conv = conversationFromRawEvent(parsed) || {}
  return compact({
    user_id: scalar(userId),
    account_id: scalar(conv.account),
    platform: scalar(conv.platform),
    event_ts: parsed ? scalar(parsed.timestamp) : undefined,
  })
}

function eventFields(rawEvent) {
  const parsed = parseRaw(rawEvent)
  const event = normalize(parsed)
  if (!event) return {}
  return {
    source: scalar(event.source && event.source.type),
    event_kind: categorizeEvent(event),
    event_ts: scalar(parsed.timestamp),
    // The producer's own id only. parseEvent mints a fresh random id for raw
    // shapes, which would match nothing anywhere else.
    event_id: scalar(parsed.event_id),
  }
}

function sameError(a, b) {
  return !!b && a.tag === b.tag && a.code === b.code && a.message === b.message && a.ts === b.ts
}

// The error this event produced: the report's own, or one the transition put on
// the new state. An error carried over unchanged from the previous state is not
// this event's, so a participant sitting in ERROR does not repeat it on every
// event.
function eventError(state, report) {
  if (report.error) return report.error
  const next = report.newState && report.newState.error
  if (next && !sameError(next, state && state.error)) return next
  return null
}

function paymentKind(payment) {
  if (!payment) return undefined
  const provider = payment.provider
  return typeof provider === 'string' && /^[a-z_-]{1,32}$/i.test(provider) ? provider : true
}

function count(v) {
  if (!v) return 0
  return Array.isArray(v) ? v.length : 1
}

function summarize(rawEvent, state, report, durationMs) {
  const r = report || {}
  const newState = r.newState || {}
  const conv = conversationFromRawEvent(parseRaw(rawEvent)) || {}
  const error = eventError(state, r)
  const forms = Array.isArray(newState.forms) ? newState.forms : []
  const commands = Array.isArray(r.commands) ? r.commands : []

  return compact({
    user_id: scalar(r.user),
    account_id: scalar(conv.account || r.page),
    platform: scalar(conv.platform || r.platform),
    ...eventFields(rawEvent),
    state_from: scalar(state && state.state),
    state_to: scalar(newState.state),
    action: scalar(r.action),
    shortcode: scalar(forms[forms.length - 1]),
    question: scalar(newState.question),
    wait: scalar(newState.wait && newState.wait.type),
    published: !!r.publish,
    command_ids: commands.map(c => scalar(c && c.command_id)).filter(Boolean),
    response_count: count(r.responses),
    payment: paymentKind(r.payment),
    error_tag: error ? scalar(error.tag) : undefined,
    error_code: error ? scalar(error.code) : undefined,
    err: error && error.message !== undefined ? oneLine(error.message) : undefined,
    duration_ms: typeof durationMs === 'number' ? Math.round(durationMs) : undefined,
  })
}

function summaryLevel(summary) {
  return summary && summary.error_tag ? 'warn' : 'info'
}

module.exports = { summarize, summaryLevel, eventIdentity, parseRaw }
