const { expect } = require('chai')
const { summarize, summaryLevel, eventIdentity, parseRaw } = require('./log-summary')
const { createLogger } = require('./log')

// Strings that describe the participant. None may reach a log line.
const PRIVATE = {
  mdPhone: '+2348099988877',
  customId: 'CUST-778899',
  hiddenPhone: '08031234567',
  qaAnswer: 'Amina Bello lives at 12 Kano Road',
  qaPhone: '08055566677',
  inboundText: 'my other number is 07011122233',
  outboundText: 'Thanks Amina, we are sending your airtime',
  operator: 'MTN Nigeria',
  amount: '7350',
}

const USER = '7012345678901234'
const PAGE = '935593143497601'
const TS = 1796126397000

const md = {
  form: 'paysurvey',
  startTime: TS - 60000,
  pageid: PAGE,
  seed: 99,
  e_payment_reloadly_number: PRIVATE.mdPhone,
  custom_identifier: PRIVATE.customId,
  phone: PRIVATE.hiddenPhone,
}

const state = {
  state: 'QOUT',
  question: 'phone_q',
  forms: ['paysurvey'],
  md,
  qa: [['name_q', PRIVATE.qaAnswer]],
  previousOutput: { action: 'RESPOND', question: 'name_q', response: PRIVATE.qaAnswer },
}

const rawText = JSON.stringify({
  source: 'messenger',
  account_id: PAGE,
  platform: 'messenger',
  timestamp: TS,
  sender: { id: USER },
  recipient: { id: PAGE },
  message: { mid: 'm_1', text: PRIVATE.inboundText },
})

const newState = {
  ...state,
  state: 'RESPONDING',
  question: 'pay_q',
  qa: [...state.qa, ['phone_q', PRIVATE.qaPhone]],
  previousOutput: { action: 'RESPOND', question: 'phone_q', response: PRIVATE.qaPhone },
}

const report = {
  publish: true,
  timestamp: TS,
  user: USER,
  page: PAGE,
  platform: 'messenger',
  action: 'RESPOND',
  newState,
  responses: { response: PRIVATE.qaPhone, question_text: 'Your phone?', metadata: md },
  payment: {
    provider: 'reloadly',
    details: { number: PRIVATE.mdPhone, operator: PRIVATE.operator, amount: PRIVATE.amount },
    userid: USER,
    pageid: PAGE,
  },
  commands: [
    { type: 'send_message', command_id: '474aec6b5b971634', user_id: USER, message: { text: PRIVATE.outboundText } },
    { type: 'send_message', command_id: '8f1c2a7b9d0e3f45', user_id: USER, message: { text: PRIVATE.outboundText } },
  ],
}

function expectNoPrivate(text) {
  Object.keys(PRIVATE).forEach(k => expect(text, k).to.not.include(PRIVATE[k]))
}

function logged(summary) {
  const lines = []
  const logger = createLogger({ level: 'debug', destination: { write: s => lines.push(s) } })
  logger[summaryLevel(summary)](summary, 'event processed')
  expect(lines).to.have.length(1)
  return lines[0]
}

describe('summarize', () => {
  it('builds the event line from ids, kinds and counts', () => {
    expect(summarize(rawText, state, report, 66.4)).to.eql({
      user_id: USER,
      account_id: PAGE,
      platform: 'messenger',
      source: 'messenger',
      event_kind: 'TEXT',
      event_ts: TS,
      state_from: 'QOUT',
      state_to: 'RESPONDING',
      action: 'RESPOND',
      shortcode: 'paysurvey',
      question: 'pay_q',
      published: true,
      command_ids: ['474aec6b5b971634', '8f1c2a7b9d0e3f45'],
      response_count: 1,
      payment: 'reloadly',
      duration_ms: 66,
    })
  })

  it('carries no md, qa, payment details or message text, in the object or the logged line', () => {
    const summary = summarize(rawText, state, report, 10)
    expectNoPrivate(JSON.stringify(summary))
    expectNoPrivate(logged(summary))
  })

  it('survives the logger whole: no summary field is a never-log key', () => {
    const summary = summarize(rawText, state, report, 10)
    const line = JSON.parse(logged(summary))
    Object.keys(summary).forEach(k => expect(line[k], k).to.eql(summary[k]))
  })

  it('logs at info when the event produced no error', () => {
    const line = JSON.parse(logged(summarize(rawText, state, report, 10)))
    expect(line.level).to.equal('info')
    expect(line.msg).to.equal('event processed')
    expect(line.service).to.equal('replybot')
  })

  it('omits fields it has no value for', () => {
    const s = summarize(rawText, state, { publish: false, user: USER, newState: state }, 1)
    expect(s).to.not.have.property('command_ids')
    expect(s).to.not.have.property('payment')
    expect(s).to.not.have.property('error_tag')
    expect(s.response_count).to.equal(0)
    expect(s.published).to.equal(false)
  })

  it('reports a payment of unknown provider as present, without its text', () => {
    const r = { ...report, payment: { provider: PRIVATE.operator, details: {} } }
    const s = summarize(rawText, state, r, 1)
    expect(s.payment).to.equal(true)
    expectNoPrivate(JSON.stringify(s))
  })

  it('logs only the type of a wait', () => {
    const waiting = { ...newState, state: 'WAIT_EXTERNAL_EVENT', wait: { type: 'timeout', value: PRIVATE.qaPhone } }
    const s = summarize(rawText, state, { ...report, newState: waiting }, 1)
    expect(s.wait).to.equal('timeout')
    expect(s.state_to).to.equal('WAIT_EXTERNAL_EVENT')
    expectNoPrivate(JSON.stringify(s))
  })

  it('keeps only scalar values, so a payload in an allow-listed slot is dropped', () => {
    const odd = { ...newState, question: { text: PRIVATE.qaAnswer }, forms: [{ md }] }
    const s = summarize(rawText, state, { ...report, newState: odd }, 1)
    expect(s).to.not.have.property('question')
    expect(s).to.not.have.property('shortcode')
    expectNoPrivate(JSON.stringify(s))
  })

  describe('synthetic events', () => {
    const timeout = JSON.stringify({
      source: 'synthetic',
      user: USER,
      page: PAGE,
      account_id: PAGE,
      platform: 'whatsapp',
      timestamp: TS,
      event: { type: 'timeout', value: TS - 1 },
    })

    it('takes the platform from the envelope and the source from the event', () => {
      const s = summarize(timeout, state, { ...report, platform: 'messenger' }, 1)
      expect(s.source).to.equal('synthetic')
      expect(s.platform).to.equal('whatsapp')
      expect(s.account_id).to.equal(PAGE)
      expect(s.event_kind).to.equal('EXTERNAL_EVENT')
    })

    it('falls back to the platform the machine used when the envelope has none', () => {
      const bare = JSON.stringify({ source: 'synthetic', user: USER, page: PAGE, timestamp: TS, event: { type: 'follow_up' } })
      const s = summarize(bare, state, { ...report, platform: 'messenger', page: PAGE }, 1)
      expect(s.platform).to.equal('messenger')
      expect(s.account_id).to.equal(PAGE)
      expect(s.event_kind).to.equal('FOLLOW_UP')
    })

    it("uses the producer's event_id and never a freshly minted one", () => {
      const echo = JSON.stringify({
        event_id: 'evt_1b2c', user_id: USER, timestamp: TS, account_id: '1203867182815254', platform: 'whatsapp',
        source: { type: 'whatsapp', account_id: '1203867182815254' },
        event_type: 'bot_message_sent', payload: { text: PRIVATE.outboundText },
      })
      const s = summarize(echo, state, report, 1)
      expect(s.event_id).to.equal('evt_1b2c')
      expect(s.event_kind).to.equal('ECHO')
      expectNoPrivate(JSON.stringify(s))

      expect(summarize(rawText, state, report, 1)).to.not.have.property('event_id')
    })
  })

  describe('errors', () => {
    it("takes the report's own error, one line, and logs at warn", () => {
      const r = {
        publish: true, user: USER, page: PAGE, platform: 'messenger', newState,
        error: { tag: 'STATE_ACTIONS', message: `User without metadata: ${USER}`, stack: 'Error: x\n    at y' },
      }
      const s = summarize(rawText, state, r, 5)
      expect(s.error_tag).to.equal('STATE_ACTIONS')
      expect(s.err).to.equal(`User without metadata: ${USER}`)
      expect(s).to.not.have.property('stack')
      expect(summaryLevel(s)).to.equal('warn')
      expect(JSON.parse(logged(s)).level).to.equal('warn')
    })

    it('takes an error the transition put on the new state', () => {
      const raw = JSON.stringify({
        source: 'synthetic', user: USER, page: PAGE, account_id: PAGE, platform: 'whatsapp', timestamp: TS,
        event: { type: 'machine_report', value: { error: { tag: 'FB', code: 131026, message: 'token not found for platform account' } } },
      })
      const blocked = { ...newState, state: 'BLOCKED', error: { tag: 'FB', code: 131026, message: 'token not found for platform account', ts: TS } }
      const s = summarize(raw, { ...state, state: 'RESPONDING' }, { publish: true, user: USER, newState: blocked }, 2)

      expect(s.event_kind).to.equal('MACHINE_REPORT')
      expect(s.state_to).to.equal('BLOCKED')
      expect(s.error_tag).to.equal('FB')
      expect(s.error_code).to.equal(131026)
      expect(s.err).to.equal('token not found for platform account')
      expect(summaryLevel(s)).to.equal('warn')
    })

    it('does not repeat an error carried over from the previous state', () => {
      const error = { tag: 'FB', code: 551, message: 'This person is not available right now.', ts: TS - 5 }
      const s = summarize(rawText, { ...state, state: 'BLOCKED', error }, { publish: false, user: USER, newState: { ...state, state: 'BLOCKED', error: { ...error } } }, 1)
      expect(s).to.not.have.property('error_tag')
      expect(s).to.not.have.property('err')
      expect(summaryLevel(s)).to.equal('info')
    })

    it('keeps only the first line of an error message that embeds a payload', () => {
      const r = { publish: false, user: USER, error: { tag: 'STATE_TRANSITION', message: `boom\nState: ${JSON.stringify(state)}`, state, event: rawText } }
      const s = summarize(rawText, state, r, 1)
      expect(s.err).to.equal('boom')
      expectNoPrivate(JSON.stringify(s))
      expectNoPrivate(logged(s))
    })
  })

  describe('a corrupt or missing event', () => {
    it('does not throw on unparseable JSON, and logs what it can', () => {
      const r = { publish: true, user: USER, error: { tag: 'CORRUPTED_MESSAGE', message: 'Unexpected token' } }
      let s
      expect(() => { s = summarize('{"source":"messenger", "message": {"text": "' + PRIVATE.inboundText, state, r, 1) }).to.not.throw()
      expect(s.user_id).to.equal(USER)
      expect(s.error_tag).to.equal('CORRUPTED_MESSAGE')
      expect(s).to.not.have.property('event_kind')
      expect(summaryLevel(s)).to.equal('warn')
      expectNoPrivate(JSON.stringify(s))
    })

    it('does not throw on any input shape', () => {
      const inputs = [undefined, null, 42, '', 'null', '"str"', '[]', Buffer.from(rawText), {}]
      inputs.forEach(raw => {
        expect(() => summarize(raw, undefined, undefined, undefined), String(raw)).to.not.throw()
        expect(() => summarize(raw, null, {}, 1), String(raw)).to.not.throw()
      })
    })

    it('reads a Buffer the same as a string', () => {
      expect(summarize(Buffer.from(rawText), state, report, 1)).to.eql(summarize(rawText, state, report, 1))
    })
  })
})

describe('summaryLevel', () => {
  it('is warn exactly when error_tag is set', () => {
    expect(summaryLevel({ error_tag: 'FB' })).to.equal('warn')
    expect(summaryLevel({})).to.equal('info')
    expect(summaryLevel(undefined)).to.equal('info')
  })
})

describe('eventIdentity', () => {
  it('names the conversation and the event timestamp, nothing from the body', () => {
    const id = eventIdentity(rawText, USER)
    expect(id).to.eql({ user_id: USER, account_id: PAGE, platform: 'messenger', event_ts: TS })
    expectNoPrivate(JSON.stringify(id))
  })

  it('falls back to the user id alone for a corrupt event', () => {
    expect(eventIdentity('{not json', USER)).to.eql({ user_id: USER })
    expect(eventIdentity(undefined, undefined)).to.eql({})
  })
})

describe('parseRaw', () => {
  it('returns an object or null, never throws', () => {
    expect(parseRaw('{"a":1}')).to.eql({ a: 1 })
    expect(parseRaw('nope')).to.equal(null)
    expect(parseRaw('1')).to.equal(null)
    expect(parseRaw(undefined)).to.equal(null)
  })
})
