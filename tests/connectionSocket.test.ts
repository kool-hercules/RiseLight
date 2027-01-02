// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ANSWER_LIMIT_MS, CHECK_LIMIT_MS, CLOSE, createConnection, HOME_TICKET_MS, LONGEST_HOME_RETRY_MS, LONGEST_RETRY_MS, PING_MS, type Connection, type Ticket } from '../utils/connection/socket'
import { createIdentity } from '../utils/direct/grant'
import { openNurserySignal, openPhoneSignal } from '../utils/direct/signal'
import { MonitorApiError } from '../utils/monitorApi'

const api = vi.hoisted(() => ({ ticket: vi.fn() }))
vi.mock('../utils/monitorApi', async original => ({
  ...await original<typeof import('../utils/monitorApi')>(), getConnectionTicket: api.ticket
}))

class FakeSocket {
  static all: FakeSocket[] = []
  static get last() { return FakeSocket.all.at(-1)! }
  readyState = 0
  sent: string[] = []
  closed = false
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  constructor(readonly url: string, readonly protocols: string[]) { FakeSocket.all.push(this) }
  send(data: string) { this.sent.push(data) }
  close() { this.closed = true; this.readyState = 3 }
  hear(message: unknown) { this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) }) }
  welcome(more = {}) { this.readyState = 1; this.hear({ type: 'welcome', ...more }) }
  end(code = 1006) { this.readyState = 3; this.onclose?.({ code }) }
  said() { return this.sent.filter(text => text !== 'ping').map(text => JSON.parse(text)) }
}

const good: Ticket = { enabled: true, url: 'wss://service.test/v1/nurseries/maya/socket', ticket: 'abc.def' }
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
/** Keeps the line answering pings for a while. */
const answered = async (ms: number) => {
  for (let waited = 0; waited < ms; waited += 1_000) {
    await pass(1_000)
    if (FakeSocket.last.sent.at(-1) === 'ping') FakeSocket.last.hear('pong')
  }
}
let open: { close(): void } | null = null

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  vi.stubGlobal('WebSocket', FakeSocket)
  FakeSocket.all = []
  api.ticket.mockReset().mockResolvedValue(good)
})
afterEach(() => {
  open?.close()
  open = null
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the line to the connection service', () => {
  const connect = async () => {
    const events = { ticket: vi.fn(async (): Promise<Ticket> => good), welcome: vi.fn(), message: vi.fn(), accessChanged: vi.fn(), refused: vi.fn() }
    const connection: Connection = open = createConnection(events)
    await pass(0)
    return { events, connection }
  }

  it('opens with its ticket as a subprotocol, and sends only once welcomed', async () => {
    const { connection, events } = await connect()
    expect(FakeSocket.last).toMatchObject({ url: good.enabled && good.url, protocols: ['riselight.v1', 'ticket.abc.def'] })
    expect(connection.send({ type: 'awake' })).toBe(false)
    FakeSocket.last.welcome({ wakeId: 'w' })
    expect(events.welcome).toHaveBeenCalledWith({ type: 'welcome', wakeId: 'w' })
    expect(connection.send({ type: 'awake' })).toBe(true)
    for (const junk of ['{', 'null', '5', '{}']) FakeSocket.last.hear(junk)
    expect(events.message).not.toHaveBeenCalled()
  })

  it('notices a line that has gone dead, and opens another with a new ticket', async () => {
    const { events } = await connect()
    FakeSocket.last.welcome()
    await answered(5 * 60_000)
    expect(FakeSocket.all).toHaveLength(1)
    await pass(PING_MS + ANSWER_LIMIT_MS + 1_500)
    expect(FakeSocket.all[0]!.closed).toBe(true)
    expect(FakeSocket.all).toHaveLength(2)
    expect(events.ticket).toHaveBeenCalledTimes(2)
  })

  it('gives up on a socket that never opens', async () => {
    await connect()
    await pass(ANSWER_LIMIT_MS + 1_500)
    expect(FakeSocket.all).toHaveLength(2)
  })

  it('asks less and less often while the service is away, and at once when back on a network', async () => {
    const { events } = await connect()
    for (let minute = 0; minute < 120; minute++) {
      if (FakeSocket.last.readyState !== 3) FakeSocket.last.end()
      await pass(60_000)
    }
    expect(events.ticket.mock.calls.length).toBeLessThan(2 * 60 * 60_000 / LONGEST_RETRY_MS + 12)
    if (FakeSocket.last.readyState !== 3) FakeSocket.last.end()
    const before = FakeSocket.all.length
    window.dispatchEvent(new Event('online'))
    await pass(0)
    expect(FakeSocket.all).toHaveLength(before + 1)
  })

  describe('of a family without LiveKit', () => {
    const line = (ticket: () => Promise<Ticket>, service: () => Promise<unknown> = async () => ({})) => {
      const asked = vi.fn(ticket)
      const knocks = vi.fn(async (..._given: unknown[]) => await service())
      vi.stubGlobal('fetch', knocks)
      open = createConnection({ ticket: asked, welcome: vi.fn(), message: vi.fn(), accessChanged: vi.fn(), refused: vi.fn(), homeOnly: () => true })
      return { asked, knocks }
    }
    /** Every socket ends at once. */
    const fail = async (ms: number) => {
      for (let waited = 0; waited < ms; waited += 1_000) {
        if (FakeSocket.last && FakeSocket.last.readyState !== 3) FakeSocket.last.end()
        await pass(1_000)
      }
    }

    it('is back within a minute or so after an outage, however long it was', async () => {
      let isBack = false
      const { asked, knocks } = line(async () => { if (isBack) return good; throw new TypeError('offline') })
      await pass(8 * 60 * 60_000)
      // None of them got as far as our server.
      expect(asked.mock.calls.length).toBeGreaterThan(8 * 50)
      expect(knocks).not.toHaveBeenCalled()
      isBack = true
      await pass(LONGEST_HOME_RETRY_MS + 100)
      expect(FakeSocket.all).toHaveLength(1)
    })

    it('comes back at its own moment, not with everyone else', async () => {
      vi.mocked(Math.random).mockRestore()
      const { asked } = line(async () => { throw new TypeError('offline') })
      const at: number[] = []
      asked.mockImplementation(async () => { at.push(Date.now()); throw new TypeError('offline') })
      await pass(60 * 60_000)
      const waits = at.slice(8).map((time, index) => time - at[index + 7]!)
      expect(Math.max(...waits) - Math.min(...waits)).toBeGreaterThan(15_000)
      expect(Math.max(...waits)).toBeLessThanOrEqual(75_100)
    })

    it('while the service is down asks that, not our server, until it is back', async () => {
      let isBack = false
      const { asked, knocks } = line(async () => good, async () => { if (!isBack) throw new TypeError('down') })
      await pass(0)
      await fail(14 * 60_000)
      expect(asked).toHaveBeenCalledTimes(3)
      expect(knocks.mock.calls.length).toBeGreaterThan(10)
      expect(knocks.mock.calls[0]).toEqual(['https://service.test', expect.objectContaining({ mode: 'no-cors' })])
      isBack = true
      const sockets = FakeSocket.all.length
      for (let second = 0; second < 61 && FakeSocket.all.length === sockets; second++) await pass(1_000)
      expect(asked).toHaveBeenCalledTimes(4)
      FakeSocket.last.welcome()
      await answered(5 * 60_000)
      expect(asked).toHaveBeenCalledTimes(4)
    })

    it('still asks our server now and then if only that question never gets through', async () => {
      const { asked } = line(async () => good, async () => { throw new TypeError('blocked') })
      await pass(0)
      await fail(2 * 60 * 60_000)
      expect(asked.mock.calls.length).toBeGreaterThanOrEqual(3 + 7)
      expect(asked.mock.calls.length).toBeLessThanOrEqual(3 + 8)
    })

    it.each([
      ['the service answers and lets nobody in', async () => good],
      ['our server answers with an error', async () => { throw new MonitorApiError(503, 'no') }]
    ])('asks our server no more than every five minutes when %s', async (_, ticket) => {
      const { asked } = line(ticket)
      await pass(0)
      await fail(2 * 60 * 60_000)
      expect(asked.mock.calls.length).toBeLessThan(2 * 60 * 60_000 / HOME_TICKET_MS + 12)
      expect(asked.mock.calls.length).toBeGreaterThan(20)
    })

    /** Every socket is let in, and ends after this long. */
    const drop = async (ms: number, after: number) => {
      for (let waited = 0; waited < ms; waited += after + 1_000) {
        if (FakeSocket.last.readyState === 0) {
          FakeSocket.last.welcome()
          await pass(after)
          FakeSocket.last.end()
        } else await pass(after)
        await pass(1_000)
      }
    }

    it('asks our server no more than every five minutes when the service lets it in and drops it within seconds', async () => {
      const { asked } = line(async () => good)
      await pass(0)
      await drop(24 * 60 * 60_000, 5_000)
      expect(asked.mock.calls.length).toBeLessThan(24 * 60 * 60_000 / HOME_TICKET_MS + 12)
      expect(asked.mock.calls.length).toBeGreaterThan(200)
      // Once it stays, it is as good as new.
      for (let second = 0; second < 400 && FakeSocket.last.readyState !== 0; second++) await pass(1_000)
      FakeSocket.last.welcome()
      await answered(31_000)
      const before = asked.mock.calls.length
      FakeSocket.last.end()
      await pass(1_100)
      expect(asked).toHaveBeenCalledTimes(before + 1)
    })

    it('comes straight back each time on a Wi-Fi that comes and goes', async () => {
      const { asked } = line(async () => good)
      await pass(0)
      for (let times = 1; times <= 20; times++) {
        expect(asked).toHaveBeenCalledTimes(times)
        FakeSocket.last.welcome()
        await answered(15_000)
        window.dispatchEvent(new Event('offline'))
        await pass(4_000)
        window.dispatchEvent(new Event('online'))
        await pass(0)
      }
    })
  })

  it('replaces a line from before the network went at once, and one in doubt within two seconds', async () => {
    const { connection } = await connect()
    FakeSocket.last.welcome()
    window.dispatchEvent(new Event('offline'))
    window.dispatchEvent(new Event('online'))
    await pass(0)
    expect(FakeSocket.all).toHaveLength(2)
    FakeSocket.last.welcome()
    connection.check()
    FakeSocket.last.hear('pong')
    await pass(CHECK_LIMIT_MS + 100)
    expect(FakeSocket.all).toHaveLength(2)
    connection.check()
    await pass(CHECK_LIMIT_MS + 100)
    expect(FakeSocket.all).toHaveLength(3)
  })

  it('comes straight back when told to renew or that access changed', async () => {
    const { events } = await connect()
    for (const code of [CLOSE.renew, CLOSE.accessChanged]) {
      const before = FakeSocket.all.length
      FakeSocket.last.welcome()
      FakeSocket.last.end(code)
      await pass(500)
      expect(FakeSocket.all).toHaveLength(before + 1)
    }
    expect(events.accessChanged).toHaveBeenCalledTimes(1)
  })

  it('does not fight another page of the same device', async () => {
    await connect()
    FakeSocket.last.welcome()
    FakeSocket.last.end(CLOSE.replaced)
    window.dispatchEvent(new Event('online'))
    await pass(40_000)
    expect(FakeSocket.all).toHaveLength(1)
  })

  it('stops for good when our server refuses the device, but not when it is away', async () => {
    const { events } = await connect()
    events.ticket.mockRejectedValueOnce(new TypeError('offline')).mockRejectedValue(new MonitorApiError(401, 'no'))
    FakeSocket.last.end()
    await pass(1_500)
    expect(events.refused).not.toHaveBeenCalled()
    await pass(24 * 60 * 60_000)
    expect(events.refused).toHaveBeenCalledTimes(1)
    expect(events.ticket).toHaveBeenCalledTimes(3)
  })

  it('opens nothing for a family without it, and nothing after closing', async () => {
    const { events, connection } = await connect()
    events.ticket.mockResolvedValue({ enabled: false })
    FakeSocket.last.end()
    await pass(30 * 60_000)
    expect(FakeSocket.all).toHaveLength(1)
    connection.close()
    await pass(24 * 60 * 60_000)
    expect(events.ticket).toHaveBeenCalledTimes(2)
  })
})

describe('direct streaming over that line', () => {
  const credential = { deviceId: 'one', secret: 's' } as never
  const offer = (session: string) => ({ type: 'offer' as const, session, sdp: 'v=0', grant: 'g' })

  it('passes on what a phone’s ticket says of its family, and nothing where there is none', async () => {
    const heard = vi.fn()
    api.ticket.mockResolvedValueOnce({ enabled: false })
    openPhoneSignal(credential, 'maya', request => request(), () => undefined, () => undefined, heard).close()
    await pass(0)
    expect(heard).not.toHaveBeenCalled()
    api.ticket.mockResolvedValueOnce({ enabled: true, url: 'wss://service.test', ticket: 't', alerts: true })
    open = openPhoneSignal(credential, 'maya', request => request(), () => undefined, () => undefined, heard)
    await pass(0)
    expect(heard.mock.calls).toEqual([[expect.objectContaining({ alerts: true })]])
  })

  it("holds a phone's newest offer until the line is open", async () => {
    const signal = open = openPhoneSignal(credential, 'maya', request => request(), () => undefined, () => undefined)
    await pass(0)
    expect(api.ticket).toHaveBeenCalledWith(credential, 'maya', undefined)
    signal.send(offer('a'))
    signal.send(offer('a'))
    signal.send({ type: 'bye', session: 'a' })
    signal.send(offer('b'))
    signal.send({ type: 'need-livekit' })
    signal.send({ type: 'need-livekit' })
    FakeSocket.last.welcome()
    expect(FakeSocket.last.said()).toEqual([offer('b'), { type: 'need-livekit' }])
    const heard = vi.fn()
    signal.listen(heard)
    FakeSocket.last.hear({ type: 'answer', session: 'b', sdp: 'x', grant: 'y' })
    FakeSocket.last.hear({ type: 'presence', nursery: true })
    expect(heard).toHaveBeenCalledTimes(2)
  })

  describe('when our server does not answer', () => {
    let answers: ((path: string, n: number) => number | 'never') = () => 0
    let asked: string[] = []
    const ticketsAsked = () => asked.filter(path => path === '/connection-ticket').length
    beforeEach(async () => {
      asked = []
      const { forgetPatienceForTests, getConnectionTicket } = await vi.importActual<typeof import('../utils/monitorApi')>('../utils/monitorApi')
      forgetPatienceForTests()
      api.ticket.mockImplementation(getConnectionTicket)
      vi.stubGlobal('fetch', async (path: string) => {
        asked.push(path)
        const n = asked.filter(before => before === path).length
        const seconds = answers(path, n)
        if (seconds === 'never') return new Promise(() => undefined)
        await new Promise(resolve => setTimeout(resolve, seconds * 1_000))
        return { ok: true, status: 200, json: async () => ({ ...good, ticket: `ticket${n}` }) }
      })
    })

    it('asks for another ticket after 15 seconds, and a late one opens nothing', async () => {
      answers = (_path, n) => n === 1 ? 36 : 0
      open = openPhoneSignal(credential, 'maya', request => request(), () => undefined, () => undefined)
      await pass(14_900)
      expect(ticketsAsked()).toBe(1)
      await pass(1_200)
      expect(ticketsAsked()).toBe(2)
      expect(FakeSocket.all.map(socket => socket.protocols[1])).toEqual(['ticket.ticket2'])
      FakeSocket.last.welcome()
      await answered(60_000)
      expect(FakeSocket.all).toHaveLength(1)
      expect(ticketsAsked()).toBe(2)
    })

    it.each([17, 25, 40])('gets its line although every answer takes %s seconds', async seconds => {
      answers = () => seconds
      open = openPhoneSignal(credential, 'maya', request => request(), () => undefined, () => undefined)
      await pass((seconds > 30 ? 15 + 1 + 30 + 2 : 15 + 1) * 1_000 + seconds * 1_000 + 100)
      expect(FakeSocket.all).toHaveLength(1)
      expect(ticketsAsked()).toBe(seconds > 30 ? 3 : 2)
    })

    it('gives a nursery 15 seconds every time, whatever its network does', async () => {
      answers = () => 'never'
      const { getConnectionTicket } = await vi.importActual<typeof import('../utils/monitorApi')>('../utils/monitorApi')
      for (let n = 1; n <= 4; n++) {
        const ended = vi.fn()
        getConnectionTicket({ deviceId: 'one', secret: 's', role: 'monitor' } as never).catch(ended)
        await pass(5_000)
        window.dispatchEvent(new Event('online'))
        await pass(9_900)
        expect(ended).not.toHaveBeenCalled()
        await pass(200)
        expect(ended).toHaveBeenCalledTimes(1)
        expect(ticketsAsked()).toBe(n)
      }
    })

    it('asks less and less often', async () => {
      answers = () => 'never'
      open = openPhoneSignal(credential, 'maya', request => request(), () => undefined, () => undefined)
      await pass(2 * 60 * 60_000)
      expect(ticketsAsked()).toBeGreaterThan(8)
      expect(ticketsAsked()).toBeLessThan(20)
      expect(FakeSocket.all).toHaveLength(0)
    })

    it('does not hold up the grant that was to come with the ticket', async () => {
      answers = () => 'never'
      vi.stubGlobal('RTCPeerConnection', class {
        static generateCertificate = async () => ({})
        createDataChannel() {}
        createOffer = async () => ({ sdp: `a=fingerprint:sha-256 ${Array(32).fill('AB').join(':')}` })
        close() {}
      })
      const now = Date.now()
      const word = `${btoa(JSON.stringify({ at: now, exp: now + 3_600_000 }))}.x`
      const ask = vi.fn(async () => ({ grant: word, publicKey: 'k' }))
      const identity = createIdentity(ask)
      open = openPhoneSignal(credential, 'maya', identity.with, () => undefined, () => undefined)
      const first = identity.get().then(() => 'came', () => 'failed')
      await pass(15_100)
      expect(await first).toBe('failed')
      // The next try for a direct connection asks for one by itself.
      expect((await identity.get()).grant).toBe(word)
      expect(ask).toHaveBeenCalledTimes(1)
    })
  })

  it('does not send an offer from before access changed', async () => {
    const changed = vi.fn()
    const signal = open = openPhoneSignal(credential, 'maya', request => request(), changed, () => undefined)
    await pass(0)
    signal.send(offer('a'))
    signal.send({ type: 'need-livekit' })
    FakeSocket.last.end(CLOSE.accessChanged)
    expect(changed).toHaveBeenCalledTimes(1)
    await pass(500)
    FakeSocket.last.welcome()
    expect(FakeSocket.last.said()).toEqual([{ type: 'need-livekit' }])
  })

  it('says once when our server refuses this phone after its access changed, and asks no more', async () => {
    const refused = vi.fn()
    open = openPhoneSignal(credential, 'maya', request => request(), () => undefined, refused)
    await pass(0)
    FakeSocket.last.welcome()
    api.ticket.mockRejectedValue(new MonitorApiError(401, 'no'))
    FakeSocket.last.end(CLOSE.accessChanged)
    await pass(500)
    expect(refused).toHaveBeenCalledTimes(1)
    const asked = api.ticket.mock.calls.length
    await pass(60 * 60_000)
    expect(refused).toHaveBeenCalledTimes(1)
    expect(api.ticket).toHaveBeenCalledTimes(asked)
  })

  it('takes who an offer is from only from the service', async () => {
    const events = { allowed: vi.fn(), welcome: vi.fn(), refused: vi.fn(), inLiveKit: () => true }
    const signal = open = openNurserySignal(credential, request => request(), events)
    const heard = vi.fn()
    signal.listen(heard)
    await pass(0)
    FakeSocket.last.welcome()
    expect(events.welcome).toHaveBeenCalledTimes(1)
    FakeSocket.last.hear(offer('a'))
    expect(heard).not.toHaveBeenCalled()
    FakeSocket.last.hear({ ...offer('a'), from: 'phone' })
    expect(heard).toHaveBeenCalledWith({ ...offer('a'), from: 'phone' }, 'phone')
  })

  it('answers a call to LiveKit only once it is there', async () => {
    let there = false
    const signal = open = openNurserySignal(credential, request => request(), { allowed: vi.fn(), welcome: vi.fn(), refused: vi.fn(), inLiveKit: () => there })
    expect(signal).toBeTruthy()
    await pass(0)
    FakeSocket.last.welcome({ wakeId: 'w' })
    expect(FakeSocket.last.said()).toEqual([])
    there = true
    FakeSocket.last.hear({ type: 'wake', wakeId: 'w' })
    expect(FakeSocket.last.said()).toEqual([{ type: 'awake', wakeId: 'w' }])
  })

  it('has the streams checked when the iPad itself is refused', async () => {
    api.ticket.mockRejectedValue(new MonitorApiError(401, 'no'))
    const refused = vi.fn()
    open = openNurserySignal(credential, request => request(), { allowed: vi.fn(), welcome: vi.fn(), refused, inLiveKit: () => true })
    await pass(0)
    expect(refused).toHaveBeenCalledTimes(1)
  })

  it('hears with every ticket who may watch, and nobody where it is switched off', async () => {
    api.ticket.mockResolvedValue({ ...good, devices: ['one'] } as Ticket)
    const allowed = vi.fn()
    open = openNurserySignal(credential, request => request('AA'), { allowed, welcome: vi.fn(), refused: vi.fn(), inLiveKit: () => true })
    await pass(0)
    expect(api.ticket).toHaveBeenCalledWith(credential, undefined, 'AA')
    expect(allowed).toHaveBeenLastCalledWith(['one'], false)
    FakeSocket.last.welcome()
    api.ticket.mockResolvedValue({ enabled: false })
    FakeSocket.last.end(CLOSE.accessChanged)
    await pass(500)
    expect(allowed).toHaveBeenLastCalledWith([], undefined)
    expect(allowed).toHaveBeenCalledTimes(2)
  })

  it('passes on whether parents may still talk, and nothing where our server didn’t say who may watch', async () => {
    const allowed = vi.fn()
    for (const [ticket, said] of [[{ ...good, devices: [], talk: true }, [[], true]], [good, [undefined, undefined]]] as const) {
      api.ticket.mockResolvedValue(ticket as Ticket)
      open?.close()
      open = openNurserySignal(credential, request => request('AA'), { allowed, welcome: vi.fn(), refused: vi.fn(), inLiveKit: () => true })
      await pass(0)
      expect(allowed).toHaveBeenLastCalledWith(...said)
    }
  })
})
