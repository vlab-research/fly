const Kafka = require('node-rdkafka')
const { log, errFields } = require('./log')

const producer = new Kafka.Producer({
  'metadata.broker.list': process.env.KAFKA_BROKERS,
  'retry.backoff.ms': 200,
  'message.send.max.retries': 10,
  'request.required.acks': 1,
  'socket.keepalive.enable': true,
  'queue.buffering.max.messages': 100000,
  // linger.ms. 1000 added ~1s to every command; 10 is headroom over the 5ms
  // default. Retry-ordering caveat: VIR-36.
  'queue.buffering.max.ms': 10,
  'batch.num.messages': 1000000
}, {}, {});

producer.connect()
producer.setPollInterval(1000)

producer.on('event.error', err => {
  log.error(errFields(err), 'kafka producer error')
  throw err;
})

const producerReady = new Promise((resolve, reject) => {
  const timeout = setTimeout(() => {
    reject(new Error('Unable to connect to kafka producer'))
  }, process.env.KAFKA_CONNECTION_TIMEOUT || 30000)


  producer.on('ready', () => {
    log.info('kafka producer ready')
    clearTimeout(timeout)
    resolve()
  })

}).catch(err => {
  setTimeout(() => { throw err })
})

module.exports = { producer, producerReady }
