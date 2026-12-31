import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { connect, createServer, type Http2Server, type IncomingHttpHeaders } from 'node:http2'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
vi.mock('node:http2', async original => {
  const real = await original<typeof import('node:http2')>()
  return { ...real, connect: vi.fn(real.connect) }
})

import { pushKey, sendToPhones, type RoomPush } from '../netlify/functions/_lib/applePush'

// Against a stand-in for Apple on this machine, with a key made here. Nothing is ever sent to Apple.

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string
const GOOD = 'a1'.repeat(32)
const push = (address = GOOD, notice: RoomPush['notice'] = 'sound'): RoomPush => ({ address, nurseryId: 'room-1', room: 'Blue room', notice })

let apple: Http2Server
let service: string
let asked: { headers: IncomingHttpHeaders; body: string }[]
let connections: number
let answers: Record<string, [number, string?, number?] | null>
const logged = vi.spyOn(console, 'error')

beforeEach(async () => {
  asked = []
  connections = 0
  answers = {}
  logged.mockReset()
  vi.stubEnv('APPLE_PUSH_KEY', pem)
  vi.stubEnv('APPLE_PUSH_KEY_ID', 'ABCDE12345')
  apple = createServer({ settings: { maxConcurrentStreams: 1 } })
  apple.on('session', () => { connections++ })
  apple.on('stream', (stream, headers) => {
    let body = ''
    stream.on('error', () => undefined)
    stream.on('data', text => { body += text })
    stream.on('end', () => {
      asked.push({ headers, body })
      const answer = answers[headers[':path']!.split('/').at(-1)!]
      if (answer === null) return
      const [status, reason, timestamp] = answer ?? [200]
      stream.respond({ ':status': status })
      stream.end(reason && JSON.stringify({ reason, timestamp }))
    })
  })
  await new Promise<void>(resolve => apple.listen(0, '127.0.0.1', resolve))
  service = `http://127.0.0.1:${(apple.address() as AddressInfo).port}`
})
afterEach(() => {
  apple.close()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

it('sends one normal notification for the iPhone app, with the room and no more', async () => {
  expect(await sendToPhones(pushKey()!, [push()], service)).toEqual([{ outcome: 'sent' }])
  const [{ headers, body }] = asked
  expect(headers).toMatchObject({
    ':method': 'POST', ':path': `/3/device/${GOOD}`, 'apns-topic': 'com.riselight.app', 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': 'room-1'
  })
  const until = Number(headers['apns-expiration']) - Date.now() / 1_000
  expect(until).toBeGreaterThan(290)
  expect(until).toBeLessThanOrEqual(300)
  expect(JSON.parse(body)).toEqual({
    aps: { alert: { title: 'Blue room', body: 'Sound in the room.' }, sound: 'default', 'interruption-level': 'active', 'thread-id': 'room-1' },
    nurseryId: 'room-1'
  })
  await sendToPhones(pushKey()!, [push(GOOD, 'motion')], service)
  expect(JSON.parse(asked[1].body).aps.alert.body).toBe('Motion in the room.')
})

it('signs in as our team, with the same token for half an hour', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 0, 1, 0, 10) })
  const token = async () => {
    await sendToPhones(pushKey()!, [push()], service)
    return asked.at(-1)!.headers.authorization!.replace('bearer ', '')
  }
  const first = await token()
  const [head, claims, signature] = first.split('.')
  const read = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())
  expect(read(head)).toEqual({ alg: 'ES256', kid: 'ABCDE12345' })
  expect(read(claims)).toEqual({ iss: expect.stringMatching(/^[A-Z0-9]{10}$/), iat: Date.UTC(2027, 0, 1) / 1_000 })
  expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key: createPublicKey(publicKey.export({ format: 'pem', type: 'spki' })), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true)
  vi.setSystemTime(Date.UTC(2027, 0, 1, 0, 29))
  expect(await token()).toBe(first)
  vi.setSystemTime(Date.UTC(2027, 0, 1, 0, 30))
  expect(await token()).not.toBe(first)
})

it('says for each phone how it went, over one connection, and never logs an address', async () => {
  const [removed, wrong, busy, denied] = ['b', 'c', 'd', 'e'].map(letter => letter.repeat(64))
  Object.assign(answers, { [removed]: [410, 'Unregistered', 1_798_000_000_000], [wrong]: [400, 'BadDeviceToken'], [busy]: [503, 'ServiceUnavailable'], [denied]: [403, 'InvalidProviderToken'] })
  const results = await sendToPhones(pushKey()!, [push(removed), push(), push(wrong), push(busy), push(denied), push('../../4/other')], service)
  expect(results).toEqual([
    { outcome: 'gone', since: 1_798_000_000_000 }, { outcome: 'sent' }, { outcome: 'gone', since: null }, { outcome: 'failed' }, { outcome: 'failed' }, { outcome: 'gone', since: null }
  ])
  expect(connections).toBe(1)
  expect(asked).toHaveLength(5)
  expect(logged.mock.calls.flat().sort()).toEqual(['Apple push failed: 403 InvalidProviderToken', 'Apple push failed: 503 ServiceUnavailable'])
})

it('tells every phone, though Apple takes only one request until the first is accepted', async () => {
  const phones = ['1', '2', '3', '4', '5'].map(digit => push(digit.repeat(64)))
  expect(await sendToPhones(pushKey()!, phones, service)).toEqual(phones.map(() => ({ outcome: 'sent' })))
  expect(asked).toHaveLength(5)
  expect(connections).toBe(1)
})

it('gives up on a service that takes the connection and says nothing', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const reached = vi.fn()
  const mute = createTcpServer(socket => { reached(); socket.on('error', () => undefined) })
  await new Promise<void>(resolve => mute.listen(0, '127.0.0.1', resolve))
  try {
    const sending = sendToPhones(pushKey()!, [push(), push()], `http://127.0.0.1:${(mute.address() as AddressInfo).port}`)
    while (!reached.mock.calls.length) await new Promise(resolve => setImmediate(resolve))
    vi.advanceTimersByTime(4_000)
    expect(await sending).toEqual([{ outcome: 'failed' }, { outcome: 'failed' }])
  } finally {
    mute.close()
  }
})

it('goes to Apple’s service for apps from TestFlight and the App Store, not the one for trying out', async () => {
  // Nothing leaves this machine: the connection is made to the stand-in instead.
  const { connect: real } = await vi.importActual<typeof import('node:http2')>('node:http2')
  vi.mocked(connect).mockClear().mockImplementationOnce((() => real(service)) as typeof connect)
  expect(await sendToPhones(pushKey()!, [push()])).toEqual([{ outcome: 'sent' }])
  expect(vi.mocked(connect).mock.calls).toEqual([['https://api.push.apple.com']])
})

it('gives up on an answer that never comes, and keeps those that did', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const silent = 'f'.repeat(64)
  answers[silent] = null
  // Apple takes many at once after the first.
  apple.updateSettings({ maxConcurrentStreams: 100 })
  const sending = sendToPhones(pushKey()!, [push(silent), push()], service)
  await vi.waitFor(() => expect(asked).toHaveLength(2))
  await new Promise(resolve => setImmediate(resolve))
  vi.advanceTimersByTime(5_000)
  expect(await sending).toEqual([{ outcome: 'failed' }, { outcome: 'sent' }])
})

it('fails quietly when Apple can’t be reached', async () => {
  await new Promise(resolve => apple.close(resolve))
  expect(await sendToPhones(pushKey()!, [push(), push()], service)).toEqual([{ outcome: 'failed' }, { outcome: 'failed' }])
})

it('connects to nobody for no phones', async () => {
  expect(await sendToPhones(pushKey()!, [], service)).toEqual([])
  expect(connections).toBe(0)
})

it.each([
  ['as it is in the file', pem],
  ['with \\n for line breaks', pem.replace(/\n/g, '\\n')],
  ['as the script sends it', privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')]
])('reads the key %s', (_how, value) => {
  vi.stubEnv('APPLE_PUSH_KEY', value)
  expect(pushKey()!.key.equals(privateKey)).toBe(true)
})

it('is off without the key or its ID, and with one that can’t be read, which it never repeats', () => {
  vi.stubEnv('APPLE_PUSH_KEY_ID', '')
  expect(pushKey()).toBeNull()
  vi.stubEnv('APPLE_PUSH_KEY_ID', 'ABCDE12345')
  vi.stubEnv('APPLE_PUSH_KEY', '')
  expect(pushKey()).toBeNull()
  expect(logged).not.toHaveBeenCalled()
  vi.stubEnv('APPLE_PUSH_KEY', 'c2VjcmV0')
  expect(pushKey()).toBeNull()
  expect(logged.mock.calls).toEqual([['Apple push: APPLE_PUSH_KEY is not valid']])
})
