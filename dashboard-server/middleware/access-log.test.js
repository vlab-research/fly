const { expect } = require('chai')
const request = require('supertest')
const express = require('express')
const { createLogger } = require('../lib/log')
const { accessLog } = require('./access-log')

function app() {
  const lines = []
  const log = createLogger({ destination: { write: s => lines.push(JSON.parse(s)) } })
  const a = express()
  a.use(accessLog(log))
  a.use('/health', (req, res) => res.status(200).send('hola'))
  a.post('/api/v1/things', (req, res) => res.status(201).json({}))
  return { a, lines }
}

describe('accessLog', () => {
  it('logs method, path without query, status and duration', async () => {
    const { a, lines } = app()
    await request(a)
      .post('/api/v1/things?token=secret&email=a@b.org')
      .set('Authorization', 'Bearer abc')
      .send({ password: 'hunter2' })
    expect(lines).to.have.length(1)
    expect(lines[0]).to.include({ msg: 'request', method: 'POST', path: '/api/v1/things', status: 201 })
    expect(lines[0].duration_ms).to.be.a('number')
    const raw = JSON.stringify(lines[0])
    ;['secret', 'a@b.org', 'abc', 'hunter2'].forEach(s => expect(raw).to.not.include(s))
  })

  it('skips /health', async () => {
    const { a, lines } = app()
    await request(a).get('/health').expect(200)
    expect(lines).to.have.length(0)
  })
})
