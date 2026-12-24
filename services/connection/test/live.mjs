// The service as `wrangler dev` runs it, over real sockets: killed without
// warning, started again on the same storage. Local only; needs no account.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const storage = mkdtempSync(join(tmpdir(), 'riselight-connection-'))
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const { x, y } = publicKey.export({ format: 'jwk' })
const publicPoint = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url')

const statement = body => {
  const payload = Buffer.from(JSON.stringify({ at: Date.now(), exp: Date.now() + 60_000, ...body })).toString('base64url')
  return `${payload}.${sign('sha256', Buffer.from(payload), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

const probe = createServer().listen(0, '127.0.0.1')
await once(probe, 'listening')
const { port } = probe.address()
probe.close()
const origin = `http://127.0.0.1:${port}`

let service
const start = async () => {
  service = spawn(process.execPath, [
    join(root, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0',
    '--persist-to', storage, '--var', `CONNECTION_PUBLIC_KEY:${publicPoint}`
  ], { cwd: root, detached: true, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } })
  for (let tries = 0; tries < 300; tries++) {
    if (await fetch(origin).then(response => response.status === 404, () => false)) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The service did not start')
}
const kill = async () => {
  if (!service) return
  const gone = once(service, 'exit')
  process.kill(-service.pid, 'SIGKILL')
  await gone
  service = null
}
after(async () => {
  await kill()
  rmSync(storage, { recursive: true, force: true })
})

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
