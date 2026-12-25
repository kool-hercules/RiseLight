// The service over real sockets: killed without warning, started again on the
// same storage.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { kill, origin, start, statement } from './local.mjs'

const nursery = randomUUID()
const device = randomUUID()
const path = `/v1/nurseries/${nursery}`
const connect = async () => {
  const ticket = statement({ aud: 'device', kind: 'nursery', nursery, device })
  const socket = new WebSocket(`${origin.replace('http', 'ws')}${path}/socket`, ['riselight.v1', `ticket.${ticket}`])
  const waiting = []
  const messages = []
  socket.onmessage = ({ data }) => {
    const message = data === 'pong' ? data : JSON.parse(data)
    waiting.length ? waiting.shift()(message) : messages.push(message)
  }
  const closed = new Promise(resolve => { socket.onclose = resolve })
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('refused')) })
  assert.equal(socket.protocol, 'riselight.v1')
  return {
    closed,
    send: message => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
    next: () => messages.length ? messages.shift() : new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No message in 10 seconds')), 10_000)
      waiting.push(message => { clearTimeout(timer); resolve(message) })
    })
  }
}
const call = async (action, method = 'POST') => {
  const target = `${path}${action}`
  const response = await fetch(origin + target, { method, headers: { authorization: `Bearer ${statement({ aud: 'server', method, path: target })}` } })
  assert.equal(response.status, 200)
  return response.json()
}

test('a killed service comes back knowing the wake nobody answered', { timeout: 120_000 }, async () => {
  await start()
  const pad = await connect()
  assert.deepEqual(await pad.next(), { type: 'welcome' })
  pad.send('ping')
  assert.equal(await pad.next(), 'pong')
  pad.send({ type: 'sleep' })
  assert.deepEqual(await pad.next(), { type: 'sleep-ok' })

  const asked = performance.now()
  assert.deepEqual(await call('/wake'), { connectedDevice: device, asleep: true })
  const { wakeId } = await pad.next()
  assert.ok(performance.now() - asked < 1000, 'a wake takes under a second here')
  // Sent again by the object's own timer.
  assert.deepEqual(await pad.next(), { type: 'wake', wakeId })

  await kill()
  await pad.closed
  await assert.rejects(connect())
  await start()

  assert.deepEqual(await call('', 'GET'), { connectedDevice: null, asleep: false })
  const again = await connect()
  assert.deepEqual(await again.next(), { type: 'welcome', wakeId })
  again.send({ type: 'awake', wakeId })
  again.send({ type: 'sleep' })
  assert.deepEqual(await again.next(), { type: 'sleep-ok' })

  // Idle long enough for the object to be put to sleep, then woken.
  await new Promise(resolve => setTimeout(resolve, 15_000))
  assert.deepEqual(await call('/wake'), { connectedDevice: device, asleep: true })
  assert.equal((await again.next()).type, 'wake')
})
