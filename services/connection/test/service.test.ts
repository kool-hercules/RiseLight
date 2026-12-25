// The service inside the real Workers runtime (workerd), on this machine only.
import { env, exports } from 'cloudflare:workers'
import { abortAllDurableObjects, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CLOSE, importSigningKey, signStatement, SOCKET_PROTOCOL, TICKET_LIFETIME_MS,
  type NurseryStatus, type ServiceMessage, type Ticket
} from '../../../utils/connectionProtocol'
import { MESSAGE_LIMIT_BYTES, MESSAGES_PER_MINUTE, SOCKET_LIFETIME_MS, WAKE_REPEAT_FOR_MS, WAKE_REPEAT_MS } from '../src/nurseryConnection'
import type { Env } from '../src/index'

const { NURSERIES, TEST_SIGNING_KEY } = env as unknown as Env & { TEST_SIGNING_KEY: string }
const worker = (exports as unknown as { default: Fetcher }).default
const key = await importSigningKey(TEST_SIGNING_KEY)
const origin = 'https://connection.test'

let nursery: string
let device: string
let lastTicket = 0

const objectOf = (id = nursery) => NURSERIES.get(NURSERIES.idFromName(id))

const ticket = (changes: Partial<Ticket> = {}, signer = key) => {
  // Never two in the same millisecond: real ones are a round trip apart.
  lastTicket = Math.max(Date.now(), lastTicket + 1)
  return signStatement(signer, { aud: 'device', kind: 'nursery', nursery, device, at: lastTicket, exp: Date.now() + TICKET_LIFETIME_MS, ...changes })
}

const open = (text: string, id = nursery, protocols = `${SOCKET_PROTOCOL}, ticket.${text}`) =>
  worker.fetch(`${origin}/v1/nurseries/${id}/socket`, { headers: { upgrade: 'websocket', 'sec-websocket-protocol': protocols } })

const connect = async (text?: string) => {
  const response = await open(text ?? await ticket())
  expect(response.status).toBe(101)
  const socket = response.webSocket!
  const received: (ServiceMessage | 'pong')[] = []
  const closed: number[] = []
  socket.accept()
  socket.addEventListener('message', ({ data }) => { received.push(data === 'pong' ? 'pong' : JSON.parse(data as string)) })
  socket.addEventListener('close', ({ code }) => { closed.push(code) })
  return {
    received, closed, protocol: response.headers.get('sec-websocket-protocol'),
    send: (message: unknown) => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
    close: () => socket.close(1000),
    /** The next message, taken off the list. */
    next: () => vi.waitFor(() => {
      expect(received.length).toBeGreaterThan(0)
      return received.shift()!
    })
  }
}

const connected = async () => {
  const pad = await connect()
  expect(await pad.next()).toEqual({ type: 'welcome' })
  return pad
}

const server = async (action = '', { method = action ? 'POST' : 'GET', signedPath, signedMethod = method, id = nursery, at = Date.now(), exp = Date.now() + 60_000, signer = key } = {} as {
  method?: string; signedPath?: string; signedMethod?: string; id?: string; at?: number; exp?: number; signer?: CryptoKey
}) => {
  const path = `/v1/nurseries/${id}${action && `/${action}`}`
  const statement = await signStatement(signer, { aud: 'server', method: signedMethod, path: signedPath ?? path, at, exp })
  return worker.fetch(origin + path, { method, headers: { authorization: `Bearer ${statement}` } })
}
const status = async () => await (await server()).json() as NurseryStatus
const wake = async () => {
  const response = await server('wake')
  expect(response.status).toBe(200)
  return await response.json() as NurseryStatus
}
const wakeIdOf = (message: ServiceMessage | 'pong'): string => {
  expect(message).toMatchObject({ type: 'wake', wakeId: expect.any(String) })
  return (message as { wakeId: string }).wakeId
}
const settle = () => new Promise(resolve => { setTimeout(resolve, 50) })
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  nursery = crypto.randomUUID()
  device = crypto.randomUUID()
  lastTicket = 0
})
afterEach(() => { vi.useRealTimers() })

describe('tickets', () => {
  it('opens a socket and never repeats the ticket back', async () => {
    const pad = await connect()
    expect(pad.protocol).toBe(SOCKET_PROTOCOL)
    expect(await pad.next()).toEqual({ type: 'welcome' })
  })

  it('refuses a missing, malformed, forged, altered or expired one without creating an object', async () => {
    const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
    const good = await ticket()
    const [payload, signature] = good.split('.')
    const altered = btoa(atob(payload.replace(/-/g, '+').replace(/_/g, '/')).replace(device, crypto.randomUUID())).replace(/=+$/, '')
    for (const text of ['', 'x', 'a.b', `${good}.${signature}`, `${altered}.${signature}`,
      await ticket({}, stranger.privateKey),
      await ticket({ exp: Date.now() - 1 }),
      await signStatement(key, { aud: 'server', method: 'GET', path: `/v1/nurseries/${nursery}/socket`, at: Date.now(), exp: Date.now() + 60_000 }),
      await signStatement(key, { aud: 'check', household: nursery, nursery, at: Date.now(), exp: Date.now() + 60_000 })
    ]) expect((await open(text)).status, text).toBe(401)
    expect((await open(good, nursery, SOCKET_PROTOCOL)).status).toBe(401)
    expect((await open(good, nursery, `ticket.${good}`)).status).toBe(401)
    expect(await runInDurableObject(objectOf(), (_, state) => state.storage.list())).toHaveLength(0)
  })

  it("refuses another family's nursery", async () => {
    const theirs = crypto.randomUUID()
    expect((await open(await ticket(), theirs)).status).toBe(403)
    expect((await open(await ticket({ nursery: theirs }))).status).toBe(403)
  })

  it('refuses kinds it does not know, such as phones', async () => {
    expect((await open(await ticket({ kind: 'member' as never }))).status).toBe(401)
  })

  it('works once, and an older one never replaces a newer connection', async () => {
    const older = await ticket()
    const newer = await ticket()
    const pad = await connect(newer)
    expect((await open(newer)).status).toBe(401)
    expect((await open(older)).status).toBe(401)
    await settle()
    expect(pad.closed).toEqual([])
  })

  it('needs a real WebSocket request', async () => {
    expect((await worker.fetch(`${origin}/v1/nurseries/${nursery}/socket`)).status).toBe(426)
  })
})

describe('calls from our server', () => {
  it('refuses unsigned, expired and re-aimed calls', async () => {
    const pad = await connected()
    const path = `/v1/nurseries/${nursery}/wake`
    expect((await worker.fetch(origin + path, { method: 'POST' })).status).toBe(401)
    expect((await worker.fetch(origin + path, { method: 'POST', headers: { authorization: `Bearer ${await ticket()}` } })).status).toBe(401)
    const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
    for (const changes of [
      { signer: stranger.privateKey }, { exp: Date.now() - 1 }, { signedMethod: 'GET' },
      { signedPath: `/v1/nurseries/${nursery}/check` }, { signedPath: `/v1/nurseries/${crypto.randomUUID()}/wake` }
    ]) expect((await server('wake', changes)).status).toBe(401)
    await settle()
    expect(pad.received).toEqual([])
  })

  it('knows only its own routes', async () => {
    expect((await worker.fetch(origin)).status).toBe(404)
    expect((await worker.fetch(`${origin}/v1/nurseries/not-a-nursery`)).status).toBe(404)
    expect((await server('explode')).status).toBe(404)
    expect((await server('wake', { method: 'GET' })).status).toBe(405)
  })
})

describe('sleep and wake', () => {
  it('lets the iPad sleep, wakes it, and lets it sleep again only once it has answered', async () => {
    const pad = await connected()
    pad.send({ type: 'sleep' })
    expect(await pad.next()).toEqual({ type: 'sleep-ok' })
    expect(await status()).toEqual({ connectedDevice: device, asleep: true })

    expect(await wake()).toEqual({ connectedDevice: device, asleep: true })
    const wakeId = wakeIdOf(await pad.next())
    pad.send({ type: 'sleep' })
    expect(await pad.next()).toEqual({ type: 'wake', wakeId })

    pad.send({ type: 'awake', wakeId })
    pad.send({ type: 'sleep' })
    expect(await pad.next()).toEqual({ type: 'sleep-ok' })
  })

  it('never says sleep-ok after a wake that arrived at the same moment', async () => {
    for (let round = 0; round < 20; round++) {
      const pad = await connected()
      pad.send({ type: 'sleep' })
      await wake()
      // Either order is fine, as long as the wake has the last word.
      const seen = [await pad.next()]
      if ((seen[0] as ServiceMessage).type === 'sleep-ok') seen.push(await pad.next())
      const wakeId = wakeIdOf(seen.at(-1)!)
      await settle()
      expect(pad.received.filter(message => (message as ServiceMessage).type === 'sleep-ok')).toEqual([])
      pad.send({ type: 'awake', wakeId })
      await vi.waitFor(async () => expect((await status()).asleep).toBe(false))
    }
  })

  it('treats several wakes as one, and an old or repeated answer as nothing', async () => {
    const pad = await connected()
    await wake()
    await wake()
    const wakeId = wakeIdOf(await pad.next())
    expect(wakeIdOf(await pad.next())).toBe(wakeId)
    pad.send({ type: 'awake', wakeId })
    pad.send({ type: 'awake', wakeId })
    pad.send({ type: 'awake' })
    await wake()
    const second = wakeIdOf(await pad.next())
    expect(second).not.toBe(wakeId)
    pad.send({ type: 'awake', wakeId })
    pad.send({ type: 'sleep' })
    expect(await pad.next()).toEqual({ type: 'wake', wakeId: second })
  })

  it('repeats an unanswered wake for a minute, then keeps it for the next connection', async () => {
    const pad = await connected()
    await wake()
    const wakeId = wakeIdOf(await pad.next())
    let repeats = 0
    for (let passed = WAKE_REPEAT_MS; passed <= WAKE_REPEAT_FOR_MS * 2; passed += WAKE_REPEAT_MS) {
      later(WAKE_REPEAT_MS)
      await runDurableObjectAlarm(objectOf())
      await settle()
      repeats += pad.received.splice(0).length
    }
    expect(repeats).toBe(WAKE_REPEAT_FOR_MS / WAKE_REPEAT_MS - 1)
    pad.close()
    expect(await (await connect()).next()).toEqual({ type: 'welcome', wakeId })
  })

  it('keeps a wake that came while the iPad was away', async () => {
    expect(await wake()).toEqual({ connectedDevice: null, asleep: false })
    const pad = await connect()
    const { wakeId } = await pad.next() as { wakeId: string }
    expect(wakeId).toEqual(expect.any(String))
    pad.send({ type: 'awake', wakeId })
    pad.send({ type: 'sleep' })
    expect(await pad.next()).toEqual({ type: 'sleep-ok' })
  })

  it('passes a check on to the iPad, with a wake it may have missed', async () => {
    const pad = await connected()
    expect(await (await server('check')).json()).toEqual({ connectedDevice: device, asleep: false })
    expect(await pad.next()).toEqual({ type: 'checked' })
    await wake()
    const wakeId = wakeIdOf(await pad.next())
    await server('check')
    expect(await pad.next()).toEqual({ type: 'checked', wakeId })
  })
})

describe('restarts', () => {
  it('still knows the iPad, its sleep and its wake after being put to sleep itself', async () => {
    const pad = await connected()
    pad.send({ type: 'sleep' })
    await pad.next()
    await evictDurableObject(objectOf())
    expect(await status()).toEqual({ connectedDevice: device, asleep: true })
    await wake()
    const wakeId = wakeIdOf(await pad.next())
    await evictDurableObject(objectOf())
    pad.send({ type: 'sleep' })
    expect(await pad.next()).toEqual({ type: 'wake', wakeId })
    await evictDurableObject(objectOf())
    later(WAKE_REPEAT_MS)
    expect(await runDurableObjectAlarm(objectOf())).toBe(true)
    expect(await pad.next()).toEqual({ type: 'wake', wakeId })
  })

  it('repeats an open wake, and still refuses old tickets, after losing every socket', async () => {
    const pad = await connected()
    const older = await ticket({ at: Date.now() - 1000 })
    await wake()
    const wakeId = wakeIdOf(await pad.next())
    await abortAllDurableObjects()
    expect(await status()).toEqual({ connectedDevice: null, asleep: false })
    expect((await open(older)).status).toBe(401)
    expect(await (await connect()).next()).toEqual({ type: 'welcome', wakeId })
  })
})

describe('losing access', () => {
  it('closes the socket and refuses tickets from before the change, but not after it', async () => {
    const pad = await connected()
    later(1000)
    const before = await ticket()
    later(1000)
    expect((await server('access-changed')).status).toBe(200)
    await vi.waitFor(() => expect(pad.closed).toEqual([CLOSE.accessChanged]))
    expect(await status()).toEqual({ connectedDevice: null, asleep: false })
    expect((await open(before)).status).toBe(401)
    later(1000)
    await connected()
  })

  it('is not undone by an older change arriving late', async () => {
    later(10_000)
    await server('access-changed')
    await server('access-changed', { at: Date.now() - 9000 })
    expect((await open(await ticket({ at: Date.now() - 5000 }))).status).toBe(401)
  })
})

describe('sockets', () => {
  it('keeps one per nursery: a newer connection replaces the older', async () => {
    const first = await connected()
    const second = await connected()
    await vi.waitFor(() => expect(first.closed).toEqual([CLOSE.replaced]))
    await wake()
    wakeIdOf(await second.next())
    expect(first.received).toEqual([])
    expect(second.closed).toEqual([])
  })

  it('answers ping, and says a silent iPad is gone although its socket is open', async () => {
    later(-50_000)
    const pad = await connected()
    pad.send({ type: 'sleep' })
    await pad.next()
    expect((await status()).connectedDevice).toBe(device)
    vi.useRealTimers()
    expect(await status()).toEqual({ connectedDevice: null, asleep: false })
    pad.send('ping')
    expect(await pad.next()).toBe('pong')
    expect(await status()).toEqual({ connectedDevice: device, asleep: true })
  })

  it('shows an iPad that left as gone at once', async () => {
    const pad = await connected()
    pad.close()
    await vi.waitFor(async () => expect(await status()).toEqual({ connectedDevice: null, asleep: false }))
  })

  it('ends after twelve hours, so a family can be switched off', async () => {
    const pad = await connected()
    later(SOCKET_LIFETIME_MS - 1000)
    await runDurableObjectAlarm(objectOf())
    await settle()
    expect(pad.closed).toEqual([])
    later(1000)
    await runDurableObjectAlarm(objectOf())
    await vi.waitFor(() => expect(pad.closed).toEqual([CLOSE.renew]))
  })
})

describe('limits', () => {
  it('ignores what it does not understand', async () => {
    const pad = await connected()
    for (const message of ['', 'null', '[]', '7', '{', '{"type":"offer"}', '{"type":{}}', 'Ping']) pad.send(message)
    pad.send({ type: 'sleep' })
    expect(await pad.next()).toEqual({ type: 'sleep-ok' })
  })

  it('allows so many messages a minute, also across a restart, and not counting pings', async () => {
    const pad = await connected()
    for (let index = 0; index < MESSAGES_PER_MINUTE; index++) pad.send({ type: 'unknown' })
    for (let index = 0; index < 20; index++) pad.send('ping')
    await settle()
    expect(pad.closed).toEqual([])
    await evictDurableObject(objectOf())
    later(61_000)
    for (let index = 0; index < MESSAGES_PER_MINUTE; index++) pad.send({ type: 'unknown' })
    await settle()
    expect(pad.closed).toEqual([])
    await evictDurableObject(objectOf())
    pad.send({ type: 'sleep' })
    await vi.waitFor(() => expect(pad.closed).toEqual([CLOSE.tooManyMessages]))
    expect(pad.received.filter(message => message !== 'pong')).toEqual([])
  })

  it('closes on a message that is too large', async () => {
    const pad = await connected()
    pad.send(JSON.stringify({ type: 'unknown', text: 'x'.repeat(MESSAGE_LIMIT_BYTES - 40) }))
    await settle()
    expect(pad.closed).toEqual([])
    pad.send('é'.repeat(MESSAGE_LIMIT_BYTES / 2 + 1))
    await vi.waitFor(() => expect(pad.closed).toEqual([CLOSE.tooLarge]))
  })
})
