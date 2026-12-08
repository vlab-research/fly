const { expect } = require('chai')
const { createLogger, providerErrFields, NEVER_LOG } = require('./log')

function capture(level = 'debug') {
  const lines = []
  const logger = createLogger({ level, destination: { write: s => lines.push(s) } })
  return { logger, lines, parsed: () => lines.map(l => JSON.parse(l)) }
}

describe('log', () => {
  it('writes one JSON line with ts, lowercase level, service and msg', () => {
    const { logger, lines, parsed } = capture()
    logger.warn({ path: '/x' }, 'something')
    expect(lines[0].trim().split('\n')).to.have.length(1)
    const [line] = parsed()
    expect(line.level).to.equal('warn')
    expect(line.service).to.equal('dashboard')
    expect(line.msg).to.equal('something')
    expect(line.ts).to.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(line).to.not.have.property('pid')
    expect(line).to.not.have.property('hostname')
  })

  it('drops debug at the info level', () => {
    const { logger, parsed } = capture('info')
    logger.debug('d')
    logger.info('i')
    expect(parsed().map(l => l.msg)).to.eql(['i'])
  })

  it('removes never-log keys at every depth', () => {
    const { logger, lines } = capture()
    const secret = 'person@example.org'
    logger.info({ a: { b: { c: { body: secret } } }, md: secret, text: secret, payment: { details: secret } }, 'x')
    NEVER_LOG.forEach(k => expect(lines[0]).to.not.include(`"${k}"`))
    expect(lines[0]).to.not.include(secret)
  })

  it('logs an Error as a one-line err plus a stack string', () => {
    const { logger, lines, parsed } = capture()
    const err = new Error('first line\nsecond line with detail')
    logger.error({ err }, 'request failed')
    expect(lines[0].trim().split('\n')).to.have.length(1)
    const [line] = parsed()
    expect(line.err).to.equal('first line')
    expect(line.stack).to.be.a('string').and.include('Error: first line')
    expect(line.stack).to.not.include('second line')
  })

  it('reduces provider errors to code, type and first message line', () => {
    const f = providerErrFields({ code: 190, type: 'OAuthException', message: 'bad\ntoken=abc', fbtrace_id: 't', error_data: { x: 1 } })
    expect(f).to.eql({ provider_code: 190, provider_type: 'OAuthException', provider_error: 'bad' })
  })
})
