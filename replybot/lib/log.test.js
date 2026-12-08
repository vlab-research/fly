const { expect } = require('chai')
const { createLogger, errFields, oneLine, thinStack, NEVER_LOG, REDACT_DEPTH } = require('./log')

function capture(level = 'debug') {
  const lines = []
  const logger = createLogger({ level, destination: { write: s => lines.push(s) } })
  return { logger, lines, parsed: () => lines.map(l => JSON.parse(l)) }
}

describe('log', () => {
  describe('line shape', () => {
    it('writes one JSON line with ts, a lowercase level label, service and msg', () => {
      const { logger, lines, parsed } = capture()
      logger.warn({ tag: 'HISTORY_LIMIT', user_id: 'u1' }, 'history exceeds cap')

      expect(lines).to.have.length(1)
      expect(lines[0].trim().split('\n')).to.have.length(1)

      const [line] = parsed()
      expect(line.level).to.equal('warn')
      expect(line.service).to.equal('replybot')
      expect(line.msg).to.equal('history exceeds cap')
      expect(line.tag).to.equal('HISTORY_LIMIT')
      expect(line.user_id).to.equal('u1')
      expect(line.ts).to.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
      expect(line).to.not.have.property('pid')
      expect(line).to.not.have.property('hostname')
      expect(line).to.not.have.property('time')
    })

    it('uses the four level names the standard allows', () => {
      const { logger, parsed } = capture()
      logger.debug('d')
      logger.info('i')
      logger.warn('w')
      logger.error('e')
      expect(parsed().map(l => l.level)).to.eql(['debug', 'info', 'warn', 'error'])
    })
  })

  describe('LOG_LEVEL gate', () => {
    it('drops debug at the default info level', () => {
      const { logger, parsed } = capture('info')
      logger.debug({ user_id: 'u1' }, 'state loaded')
      logger.info({ user_id: 'u1' }, 'event processed')
      expect(parsed().map(l => l.msg)).to.eql(['event processed'])
    })

    it('defaults to LOG_LEVEL from the environment', () => {
      const prev = process.env.LOG_LEVEL
      process.env.LOG_LEVEL = 'warn'
      try {
        const lines = []
        const logger = createLogger({ destination: { write: s => lines.push(s) } })
        logger.info('i')
        logger.warn('w')
        expect(lines).to.have.length(1)
      } finally {
        if (prev === undefined) delete process.env.LOG_LEVEL
        else process.env.LOG_LEVEL = prev
      }
    })

    it('fails loudly on an unknown level', () => {
      expect(() => createLogger({ level: 'warning', destination: { write: () => {} } })).to.throw()
    })
  })

  describe('never-log keys', () => {
    const PHONE = '+2348099988877'

    it('removes every never-log key at the top level', () => {
      const { logger, lines } = capture()
      const obj = NEVER_LOG.reduce((acc, k) => ({ ...acc, [k]: PHONE }), { user_id: 'u1' })
      logger.info(obj, 'x')
      const line = JSON.parse(lines[0])
      NEVER_LOG.forEach(k => expect(line, k).to.not.have.property(k))
      expect(line.user_id).to.equal('u1')
      expect(lines[0]).to.not.include(PHONE)
    })

    it(`removes them at every depth down to ${REDACT_DEPTH} levels below the top`, () => {
      const nest = (depth, leaf) => (depth === 0 ? leaf : { n: nest(depth - 1, leaf) })

      for (let depth = 1; depth <= REDACT_DEPTH; depth++) {
        for (const k of NEVER_LOG) {
          const { logger, lines } = capture()
          logger.info({ root: nest(depth - 1, { [k]: PHONE, keep: 'ok' }) }, 'x')
          expect(lines[0], `${k} at depth ${depth}`).to.not.include(PHONE)
          expect(lines[0]).to.include('"keep":"ok"')
        }
      }
    })

    it('removes them inside arrays', () => {
      const { logger, lines } = capture()
      logger.info({ items: [{ text: PHONE }, { md: { phone: PHONE } }] }, 'x')
      expect(lines[0]).to.not.include(PHONE)
    })

    it('removes payment.details but keeps the rest of the payment', () => {
      const { logger, lines } = capture()
      logger.info({
        payment: { provider: 'reloadly', details: { number: PHONE } },
        report: { payment: { provider: 'dingconnect', details: { number: PHONE } } },
      }, 'x')
      expect(lines[0]).to.not.include(PHONE)
      expect(lines[0]).to.include('reloadly')
      expect(lines[0]).to.include('dingconnect')
    })

    it('does not mutate the object it was given', () => {
      const { logger } = capture()
      const obj = { md: { phone: PHONE }, a: { qa: [['q', PHONE]] } }
      logger.info(obj, 'x')
      expect(obj.md.phone).to.equal(PHONE)
      expect(obj.a.qa[0][1]).to.equal(PHONE)
    })

    it('applies at debug too', () => {
      const { logger, lines } = capture('debug')
      logger.debug({ state: { md: { phone: PHONE }, qa: [['q', PHONE]] } }, 'x')
      expect(lines[0]).to.not.include(PHONE)
    })
  })

  describe('errors', () => {
    const multiLine = () => {
      const e = new Error('User without metadata: 123. State: {\n  md: { phone: "+2348099988877" }\n}')
      return e
    }

    it('oneLine keeps the first line and bounds its length', () => {
      expect(oneLine('a\nb')).to.equal('a')
      expect(oneLine('x'.repeat(1000)).length).to.be.at.most(301)
      expect(oneLine(undefined)).to.equal('')
      expect(oneLine({ toString: () => 'obj' })).to.equal('obj')
    })

    it('thinStack keeps the frames and only the first line of the message', () => {
      const stack = thinStack(multiLine())
      expect(stack).to.match(/^Error: User without metadata: 123\. State: \{\n/)
      expect(stack).to.include('    at ')
      expect(stack).to.not.include('2348099988877')
    })

    it('errFields gives err as one line and stack as one string field', () => {
      const f = errFields(multiLine())
      expect(f.err).to.equal('User without metadata: 123. State: {')
      expect(f.stack).to.be.a('string')
      expect(errFields('plain')).to.eql({ err: 'plain' })
    })

    it('an Error passed as err is written as its first message line', () => {
      const { logger, lines } = capture()
      logger.error({ err: multiLine() }, 'event processing failed')
      const line = JSON.parse(lines[0])
      expect(line.err).to.equal('User without metadata: 123. State: {')
      expect(lines[0]).to.not.include('2348099988877')
    })

    it('an error line is still a single line of output', () => {
      const { logger, lines } = capture()
      logger.error(errFields(multiLine()), 'event processing failed')
      expect(lines).to.have.length(1)
      expect(lines[0].trim().split('\n')).to.have.length(1)
    })
  })
})
