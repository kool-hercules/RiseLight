// The service inside the real Workers runtime (workerd), on this machine only.
import { abortAllDurableObjects, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { CLOSE, CLOCK_DIFFERENCE_MS, signStatement, SOCKET_PROTOCOL, type ServiceMessage } from '../../../utils/connectionProtocol'
import {
  CHECKS_PER_MINUTE, KEEP_MS, MESSAGE_LIMIT_BYTES, MESSAGES_PER_MINUTE, SOCKET_LIFETIME_MS, WAKE_REPEAT_FOR_MS, WAKE_REPEAT_MS
} from '../src/nurseryConnection'
import {
  connect, connected, device, key, later, newerKey, nursery, objectOf, open, origin, phoneConnected, phoneTicket, server, settle, status, ticket, wake, wakeIdOf, worker
} from './helpers'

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
      await signStatement(key, { aud: 'check', household: nursery, nursery, device, at: Date.now(), exp: Date.now() + 60_000 })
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

  it('refuses kinds it does not know', async () => {
    expect((await open(await ticket({ kind: 'visitor' as never }))).status).toBe(401)
  })

  it('takes either key while they are being changed, whatever else is set', async () => {
    expect((await open(await ticket())).status).toBe(101)
    expect((await open(await ticket({}, newerKey))).status).toBe(101)
    expect((await server('wake', { signer: newerKey })).status).toBe(200)
  })

  it('refuses one dated in the future, which would outlive an access change', async () => {
    expect((await open(await ticket({ at: Date.now() + CLOCK_DIFFERENCE_MS + 1000, exp: Date.now() + 10 * 60_000 }))).status).toBe(401)
    expect((await open(await ticket({ at: Date.now() + CLOCK_DIFFERENCE_MS - 5000 }))).status).toBe(101)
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

  it('passes on what is wrong with the camera or microphone of an iPad that sleeps, until it is over', async () => {
    const pad = await connected()
    for (const capture of ['failed', 'camera']) {
      pad.send({ type: 'sleep', capture })
      expect(await pad.next()).toEqual({ type: 'sleep-ok', capture })
      expect(await status()).toEqual({ connectedDevice: device, asleep: true, capture })
    }
    pad.send({ type: 'sleep' })
    expect(await pad.next()).toEqual({ type: 'sleep-ok' })
    expect(await status()).toEqual({ connectedDevice: device, asleep: true })

    pad.send({ type: 'sleep', capture: 'failed' })
    await pad.next()
    pad.send({ type: 'awake' })
    await vi.waitFor(async () => expect(await status()).toEqual({ connectedDevice: device, asleep: false }))
    pad.send({ type: 'sleep', capture: 'x'.repeat(41) })
    expect(await pad.next()).toEqual({ type: 'sleep-ok' })
  })

  // Twenty rounds, each with its own waits. Out of time, it would go on into the next test and spoil that too.
  it('never says sleep-ok after a wake that arrived at the same moment', { timeout: 20_000 }, async () => {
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

describe('checks', () => {
  it('are limited for each iPad, connected or not, and across a restart', async () => {
    const other = crypto.randomUUID()
    for (let index = 0; index < CHECKS_PER_MINUTE; index++) expect((await server('check')).status).toBe(200)
    expect((await server('check')).status).toBe(429)
    const pad = await connected()
    await evictDurableObject(objectOf())
    expect((await server('check')).status).toBe(429)
    // Another iPad's old pass has a limit of its own, and never uses up this one's.
    for (let index = 0; index < CHECKS_PER_MINUTE; index++) expect((await server('check', { asking: other })).status).toBe(200)
    expect((await server('check', { asking: other })).status).toBe(429)
    later(60_000)
    expect((await server('check')).status).toBe(200)
    expect(await pad.next()).toEqual({ type: 'checked' })
    await settle()
    expect(pad.received).toEqual([])
  })

  it('must say which iPad they are for', async () => {
    expect((await server('check', { asking: '' })).status).toBe(400)
  })
})

describe('the regular list of who has access', () => {
  const access = async (devices: string[], at?: number) => {
    const response = await server('access', { devices, at })
    expect(response.status).toBe(200)
  }

  it('closes whoever is not on it, and refuses what they were given before', async () => {
    const [pad, stays, goes] = [await connected(), await phoneConnected(), await phoneConnected()]
    later(1000)
    const [theirs, ours] = [await phoneTicket(goes.id), await phoneTicket(stays.id)]
    later(1000)
    await access([device, stays.id])
    await vi.waitFor(() => expect([goes.closed, pad.closed]).toEqual([[CLOSE.accessChanged], [CLOSE.accessChanged]]))
    expect(stays.closed).toEqual([])
    expect((await open(theirs)).status).toBe(401)
    expect((await open(ours)).status).toBe(101)
    // Let in again since: our server checked that after the list was made.
    later(1000)
    expect((await open(await phoneTicket(goes.id))).status).toBe(101)
  })

  it('leaves everyone connected while nobody is taken off it', async () => {
    await access([device])
    later(1000)
    const [pad, phone] = [await connected(), await phoneConnected()]
    later(1000)
    await access([phone.id, device])
    later(1000)
    await access([device, phone.id, crypto.randomUUID()])
    await settle()
    expect([pad.closed, phone.closed]).toEqual([[], []])
  })

  it('makes the iPad ask again when someone was taken off it who is not connected here', async () => {
    const phone = crypto.randomUUID()
    await access([device, phone])
    later(1000)
    const pad = await connected()
    later(1000)
    await access([device])
    await vi.waitFor(() => expect(pad.closed).toEqual([CLOSE.accessChanged]))
  })

  describe('and a phone that connected since the last one, and is gone again', () => {
    /** The iPad, connected all along, and the phone that came and went. The object is then put to sleep. */
    const cameAndWent = async () => {
      await access([device])
      later(1000)
      const pad = await connected()
      const phone = await phoneConnected()
      phone.close()
      await settle()
      await evictDurableObject(objectOf())
      later(1000)
      return { pad, phone }
    }

    it('makes the iPad ask again if that phone was removed meanwhile, once', async () => {
      const { pad } = await cameAndWent()
      await access([device])
      await vi.waitFor(() => expect(pad.closed).toEqual([CLOSE.accessChanged]))
      later(1000)
      const again = await connected()
      later(1000)
      await access([device])
      await settle()
      expect(again.closed).toEqual([])
    })

    it('still does after the service lost every socket', async () => {
      await cameAndWent()
      await abortAllDurableObjects()
      const pad = await connected()
      later(1000)
      await access([device])
      await vi.waitFor(() => expect(pad.closed).toEqual([CLOSE.accessChanged]))
    })

    it('drops nobody if that phone still has access', async () => {
      const { pad, phone } = await cameAndWent()
      const back = await phoneConnected(phone.id)
      later(1000)
      await access([device, phone.id])
      await settle()
      expect([pad.closed, back.closed]).toEqual([[], []])
    })

    it('waits for the next list if that phone was let in after this one was made', async () => {
      await access([device])
      later(1000)
      const pad = await connected()
      later(1000)
      const madeAt = Date.now()
      later(1000)
      const phone = await phoneConnected()
      phone.close()
      await access([device], madeAt)
      await settle()
      expect(pad.closed).toEqual([])
      later(1000)
      await access([device])
      await vi.waitFor(() => expect(pad.closed).toEqual([CLOSE.accessChanged]))
    })
  })

  it('remembers no phone for longer than a stream could last, even if no list ever comes', async () => {
    await phoneConnected()
    later(KEEP_MS + 1000)
    const { id } = await phoneConnected()
    const since = await runInDurableObject(objectOf(), (_, state) => state.storage.get<object>('since'))
    expect(Object.keys(since!)).toEqual([id])
  })

  it('makes the iPad ask again the first time, when nobody knows who was on it before', async () => {
    const pad = await connected()
    later(1000)
    await access([device])
    await vi.waitFor(() => expect(pad.closed).toEqual([CLOSE.accessChanged]))
  })

  it('ends everything at a nursery that is for nobody any more', async () => {
    const [pad, phone] = [await connected(), await phoneConnected()]
    later(1000)
    await access([])
    await vi.waitFor(() => expect([pad.closed, phone.closed]).toEqual([[CLOSE.accessChanged], [CLOSE.accessChanged]]))
  })

  it('is ignored when it is older than the last, or older than a connection', async () => {
    const at = Date.now()
    later(1000)
    await access([device])
    later(1000)
    const pad = await connected()
    await access([], at + 1500)
    await settle()
    expect(pad.closed).toEqual([])
    // Nor does the older one take the place of the newer.
    const held = await ticket({ at: at + 500 })
    await access([], at)
    expect(await runInDurableObject(objectOf(), (_, state) => state.storage.get('access'))).toEqual({ at: at + 1500, devices: [] })
    expect((await open(held)).status).toBe(401)
  })

  it('refuses a call without one', async () => {
    expect((await server('access')).status).toBe(400)
  })
})

describe('what is kept', () => {
  const stored = () => runInDurableObject(objectOf(), async (_, state) => [...(await state.storage.list()).keys()])

  it('is nothing at all once nobody has connected for longer than any grant lasts', async () => {
    const pad = await connected()
    const phone = await phoneConnected()
    await wake()
    await server('access-changed', { at: Date.now() + 1000 })
    await vi.waitFor(() => expect([pad.closed.length, phone.closed.length]).toEqual([1, 1]))
    expect((await stored()).sort()).toEqual(['accessChangedAt', `last:${phone.id}:video`, 'last:nursery', 'since', 'wake'].sort())
    later(KEEP_MS - 5000)
    await runDurableObjectAlarm(objectOf())
    expect(await stored()).toContain('accessChangedAt')
    later(10_000)
    expect(await runDurableObjectAlarm(objectOf())).toBe(true)
    expect(await stored()).toEqual([])
    expect(await runDurableObjectAlarm(objectOf())).toBe(false)
  })

  it('is no ticket older than two minutes', async () => {
    const phone = await phoneConnected()
    later(121_000)
    await connected()
    expect(await stored()).not.toContain(`last:${phone.id}:video`)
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

  it('leaves alone whoever connected after the change, when word of it arrives twice', async () => {
    const at = Date.now()
    await server('access-changed', { at })
    later(1000)
    const pad = await connected()
    expect((await server('access-changed', { at })).status).toBe(200)
    await settle()
    expect(pad.closed).toEqual([])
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
    for (let index = 0; index < MESSAGES_PER_MINUTE.nursery; index++) pad.send({ type: 'unknown' })
    for (let index = 0; index < 20; index++) pad.send('ping')
    await settle()
    expect(pad.closed).toEqual([])
    await evictDurableObject(objectOf())
    later(61_000)
    for (let index = 0; index < MESSAGES_PER_MINUTE.nursery; index++) pad.send({ type: 'unknown' })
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
