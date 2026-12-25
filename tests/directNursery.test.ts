// @vitest-environment happy-dom
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signGrant } from './helpers/signGrant'
import { createDirectNursery, GONE_AFTER_MS, RECHECK_MS, YIELD_AFTER_MS } from '../utils/direct/nursery'
import type { NurseryMessage, PhoneMessage } from '../utils/direct/messages'

// The iPad's rules for who is streamed to, with connections that always work.

const print = (first: string) => `${first}${':0A'.repeat(31)}`
const describeAs = (fingerprint: string) => `v=0\r\na=fingerprint:sha-256 ${fingerprint}\r\nm=audio 9 x\r\na=candidate:1 1 udp 1 192.168.1.20 5000 typ host\r\n`

class FakePeer extends EventTarget {
  static all: FakePeer[] = []
  iceGatheringState = 'complete'
  connectionState = 'new'
  localDescription = { sdp: describeAs(print('AA')) }
  onconnectionstatechange: (() => void) | null = null
  ondatachannel: ((event: { channel: FakeChannel }) => void) | null = null
  remote: string | null = null
  channel = new FakeChannel()
  transceivers = (['audio', 'video'] as const).map(kind => ({
    receiver: { track: { kind } }, direction: 'recvonly',
    sender: { track: null as unknown, replaceTrack: vi.fn(async function (this: { track: unknown }, track: unknown) { this.track = track }), getParameters: () => ({ encodings: [{}] }), setParameters: async () => undefined }
  }))
  constructor() { super(); FakePeer.all.push(this) }
  getTransceivers() { return this.transceivers }
  async setRemoteDescription({ sdp }: { sdp: string }) { this.remote = sdp }
  async setLocalDescription() {}
  async getStats() { return new Map() }
  close() { this.connectionState = 'closed' }
  connect() {
    this.connectionState = 'connected'
    this.onconnectionstatechange?.()
    this.ondatachannel?.({ channel: this.channel })
  }
}
class FakeChannel {
  label = 'link'
  readyState = 'open'
  sent: unknown[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  send(data: string) { this.sent.push(JSON.parse(data)) }
  hear(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }) }
}

const signingKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
const grantFor = (device: string, change: Partial<Parameters<typeof signGrant>[1]> = {}) => signGrant(signingKey, {
  kind: 'member', nursery: 'maya', device, fingerprint: print('BB'), at: Date.now(), accessEndsAt: null, ...change
})

const nursery = () => {
  const sent: NurseryMessage[] = []
  let heard!: (message: PhoneMessage, from: string) => void
  let devices = 0
  const goneOf: (() => void)[] = []
  const options = {
    on: true,
    allowed: vi.fn(async (): Promise<string[]> => ['one', 'two', 'three']),
    openMedia: vi.fn(async (gone: () => void) => {
      devices++
      goneOf.push(gone)
      return { audio: { kind: 'audio' } as MediaStreamTrack, video: { kind: 'video' } as MediaStreamTrack, giveBack: () => { devices-- } }
    })
  }
  let phones: string[] = []
  const direct = createDirectNursery({
    nurseryId: 'maya',
    signal: { send: message => { sent.push(message); return true }, listen: listener => { heard = listener; return () => undefined } },
    identity: async () => ({ certificate: {} as RTCCertificate, fingerprint: print('AA'), grant: 'own', publicKey: grantFor('x').publicKey, now: () => Date.now() }),
    wanted: () => options.on,
    openMedia: options.openMedia,
    allowed: options.allowed,
    onPhones: now => { phones = now }
  })
  const offer = async (device: string, session = `${device}-1`, grant = grantFor(device).grant, sdp = describeAs(print('BB'))) => {
    const before = sent.length
    heard({ type: 'offer', session, sdp, grant }, device)
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before))
    return sent.at(-1)!
  }
  const join = async (device: string, session?: string, grant?: string) => {
    expect(await offer(device, session, grant)).toMatchObject({ type: 'answer' })
    const peer = FakePeer.all.at(-1)!
    peer.connect()
    return peer
  }
  return { direct, options, sent, offer, join, phones: () => phones, devices: () => devices, goneOf, bye: (device: string, session: string) => heard({ type: 'bye', session }, device) }
}

describe('who a nursery streams to directly', () => {
  let maya: ReturnType<typeof nursery>
  const staying: ReturnType<typeof setInterval>[] = []
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] })
    vi.stubGlobal('RTCPeerConnection', FakePeer)
    FakePeer.all = []
    maya = nursery()
  })
  afterEach(() => {
    for (const timer of staying.splice(0)) clearInterval(timer)
    maya.direct.close()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('answers a phone our server allows, and turns everything off when it leaves', async () => {
    await maya.join('one')
    expect(maya.phones()).toEqual(['one'])
    expect(maya.devices()).toBe(1)
    maya.bye('two', 'one-1')
    expect(maya.phones()).toEqual(['one'])
    maya.bye('one', 'one-1')
    expect(maya.phones()).toEqual([])
    expect(maya.devices()).toBe(0)
  })

  it('refuses, with the camera off, a grant that is not for this phone, room, end or certificate', async () => {
    for (const grant of [
      grantFor('two').grant, grantFor('one', { nursery: 'leo' }).grant, grantFor('one', { kind: 'nursery' }).grant,
      grantFor('one', { fingerprint: print('CC') }).grant, grantFor('one', { accessEndsAt: new Date(Date.now() - 1).toISOString() }).grant, 'nonsense'
    ]) expect(await maya.offer('one', crypto.randomUUID(), grant)).toMatchObject({ type: 'refused', reason: 'grant' })
    expect(maya.options.openMedia).not.toHaveBeenCalled()
    expect(FakePeer.all).toHaveLength(0)
  })

  it('never answers a session that has ended', async () => {
    await maya.join('one')
    maya.bye('one', 'one-1')
    expect(await maya.offer('one')).toMatchObject({ type: 'refused', session: 'one-1', reason: 'grant' })
    expect(maya.devices()).toBe(0)
  })

  it('refuses while monitoring is off', async () => {
    maya.options.on = false
    expect(await maya.offer('one')).toMatchObject({ type: 'refused', reason: 'off' })
    expect(maya.options.openMedia).not.toHaveBeenCalled()
  })

  it('streams to two phones, and gives the place of one that fell silent to the next', async () => {
    const first = await maya.join('one')
    const second = await maya.join('two')
    expect(await maya.offer('three', 'three-1')).toMatchObject({ type: 'refused', reason: 'full' })
    for (let waited = 0; waited <= YIELD_AFTER_MS; waited += 500) {
      await vi.advanceTimersByTimeAsync(500)
      second.channel.hear({ type: 'here', picture: true })
    }
    await maya.join('three', 'three-2')
    expect(first.connectionState).toBe('closed')
    expect(maya.phones()).toEqual(['two', 'three'])
  })

  it('stops a phone that is gone without a word, and one that asks again starts afresh', async () => {
    const first = await maya.join('one')
    await maya.join('one', 'one-2')
    expect(first.connectionState).toBe('closed')
    expect(maya.devices()).toBe(1)
    await vi.advanceTimersByTimeAsync(GONE_AFTER_MS + 2_000)
    expect(maya.devices()).toBe(0)
  })

  it('stops sending a picture nobody sees', async () => {
    const peer = await maya.join('one')
    peer.channel.hear({ type: 'here', picture: false })
    await vi.waitFor(() => expect(peer.transceivers[1]!.sender.track).toBeNull())
    expect(peer.transceivers[0]!.sender.track).toMatchObject({ kind: 'audio' })
  })

  it('stops at once whoever our server no longer names', async () => {
    const removed = await maya.join('one')
    await maya.join('two')
    maya.options.allowed.mockResolvedValue(['two'])
    maya.direct.recheck()
    await vi.waitFor(() => expect(maya.phones()).toEqual(['two']))
    expect(removed.channel.sent).toEqual([{ type: 'bye' }])
  })

  it('keeps streaming when our server cannot be reached, and asks until it answers', async () => {
    const peer = await maya.join('one')
    const here = setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 1_000)
    maya.options.allowed.mockRejectedValue(new TypeError('offline'))
    maya.direct.recheck()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(maya.phones()).toEqual(['one'])
    maya.options.allowed.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(maya.phones()).toEqual([])
    clearInterval(here)
  })

  it('stops everyone when the iPad itself was removed', async () => {
    await maya.join('one')
    maya.options.allowed.mockRejectedValue(Object.assign(new Error('removed'), { status: 401 }))
    maya.direct.recheck()
    await vi.waitFor(() => expect(maya.phones()).toEqual([]))
  })

  it('asks our server about a phone whose word is an old one', async () => {
    await maya.join('one')
    expect(maya.options.allowed).not.toHaveBeenCalled()
    maya.options.allowed.mockResolvedValue([])
    await maya.offer('two', 'two-1', grantFor('two', { at: Date.now() - 3_600_000 }).grant)
    await vi.waitFor(() => expect(maya.phones()).toEqual([]))
    // Away from home it keeps trying: that must not become a call each time.
    await maya.offer('two', 'two-2', grantFor('two', { at: Date.now() - 3_600_000 }).grant)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(maya.options.allowed).toHaveBeenCalledTimes(1)
  })

  it('ends with the grant, unless a new one for the same certificate came in time', async () => {
    const ends = (minutes: number) => ({ accessEndsAt: new Date(Date.now() + minutes * 60_000).toISOString() })
    const peer = await maya.join('one', 'one-1', grantFor('one', ends(2)).grant)
    const here = setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 1_000)
    peer.channel.hear({ type: 'grant', grant: grantFor('one', { ...ends(60), fingerprint: print('CC') }).grant })
    peer.channel.hear({ type: 'grant', grant: grantFor('one', ends(4)).grant })
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0))
    await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(3 * 60_000)
    expect(maya.phones()).toEqual(['one'])
    await vi.advanceTimersByTimeAsync(60_000 + 100)
    expect(maya.phones()).toEqual([])
    clearInterval(here)
  })

  it('ends whoever our server no longer names, and refuses them until they have a newer grant', async () => {
    await maya.join('one')
    await maya.join('two')
    const old = grantFor('one').grant
    maya.direct.allow(['two'])
    expect(maya.phones()).toEqual(['two'])
    await vi.advanceTimersByTimeAsync(10)
    expect(await maya.offer('one', 'one-2', old)).toMatchObject({ type: 'refused', reason: 'grant' })
    expect(await maya.offer('one', 'one-3', grantFor('one').grant)).toMatchObject({ type: 'answer' })
    maya.direct.allow([])
    expect(maya.phones()).toEqual([])
    expect(maya.options.allowed).not.toHaveBeenCalled()
  })

  // Nothing else ends them when direct streaming is switched off, or word of a removal never came.
  it('ends every stream within the hour, without a hint, once our server names nobody', async () => {
    for (const device of ['one', 'two']) {
      const peer = await maya.join(device)
      staying.push(setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 1_000))
    }
    maya.options.allowed.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(RECHECK_MS - 2_000)
    expect(maya.phones()).toEqual(['one', 'two'])
    await vi.advanceTimersByTimeAsync(3_000)
    expect(maya.phones()).toEqual([])
    expect(maya.devices()).toBe(0)
    expect(RECHECK_MS).toBeLessThanOrEqual(60 * 60_000)
  }, 30_000)

  it('goes on without internet, but not past 12 hours, and checks as soon as it is back', async () => {
    maya.options.allowed.mockRejectedValue(new TypeError('offline'))
    const watch = async (device: string) => {
      const peer = await maya.join(device)
      staying.push(setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 5_000))
    }
    await watch('one')
    await vi.advanceTimersByTimeAsync(11 * 60 * 60_000)
    expect(maya.phones()).toEqual(['one'])
    await watch('two')
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(maya.phones()).toEqual(['two'])
    maya.options.allowed.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
    expect(maya.phones()).toEqual([])
  }, 30_000)

  it('asks our server only rarely when nothing hints at a change', async () => {
    const peer = await maya.join('one')
    const here = setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 1_000)
    await vi.advanceTimersByTimeAsync(RECHECK_MS * 2 + 1_000)
    expect(maya.options.allowed).toHaveBeenCalledTimes(2)
    clearInterval(here)
  })

  it('opens a device that ended again, waiting longer after each failure', async () => {
    const peer = await maya.join('one')
    const here = setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 1_000)
    const { openMedia } = maya.options
    const works = openMedia.getMockImplementation()!
    openMedia.mockRejectedValue(new Error('busy'))
    maya.goneOf[0]!()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(openMedia.mock.calls.length).toBe(1 + 4)
    openMedia.mockImplementation(works)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(maya.phones()).toEqual(['one'])
    expect(maya.devices()).toBe(1)
    clearInterval(here)
  })

  it('asks for a refused camera only once', async () => {
    await maya.join('one')
    maya.options.openMedia.mockRejectedValue(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    maya.goneOf[0]!()
    await vi.waitFor(() => expect(maya.phones()).toEqual([]))
    expect(maya.options.openMedia).toHaveBeenCalledTimes(2)
  })
})
