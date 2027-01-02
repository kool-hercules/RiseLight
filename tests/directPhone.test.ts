// @vitest-environment happy-dom
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signGrant } from './helpers/signGrant'
import type { NurseryMessage, PhoneMessage } from '../utils/direct/messages'
import { newUuid } from '../utils/uuid'
import { isUuid } from '../netlify/functions/_lib/server'
import { createDirectLink, LINK_LIMIT_MS } from '../utils/direct/phone'

// What a phone accepts as the iPad's end of a direct connection.

const print = (first: string) => `${first}${':0A'.repeat(31)}`
const home = 'a=candidate:1 1 udp 1 192.168.1.20 5000 typ host\r\n'
const outside = 'a=candidate:2 1 udp 1 203.0.113.7 5000 typ host\r\n'
const describeAs = (fingerprint: string, addresses = home) => `v=0\r\na=fingerprint:sha-256 ${fingerprint}\r\nm=audio 9 x\r\n${addresses}`

class FakePeer {
  static last: FakePeer
  static addresses = home
  iceGatheringState = 'complete'
  connectionState = 'new'
  localDescription = { sdp: describeAs(print('AA'), FakePeer.addresses) }
  onconnectionstatechange: (() => void) | null = null
  ontrack: unknown = null
  remote: string | null = null
  closed = false
  stats = new Map<string, Record<string, unknown>>()
  channel = { readyState: 'open', sent: [] as string[], send(data: string) { this.sent.push(data) }, onopen: null as null | (() => void), onmessage: null as null | ((event: { data: string }) => void) }
  constructor() { FakePeer.last = this }
  createDataChannel() { return this.channel }
  asked: string[] = []
  received = new Map<string, Record<string, unknown>>()
  addTransceiver(kind: string) { this.asked.push(kind); return { receiver: { getStats: async () => this.received } } }
  async setLocalDescription() {}
  async setRemoteDescription({ sdp }: { sdp: string }) { this.remote = sdp }
  async getStats() { return this.stats }
  close() { this.closed = true }
  connect() { this.connectionState = 'connected'; this.onconnectionstatechange?.() }
}

const newKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
const signingKey = newKey()
const grantFor = (change: Partial<Parameters<typeof signGrant>[1]> = {}, key = signingKey) => signGrant(key, {
  kind: 'nursery', nursery: 'maya', device: 'ipad', fingerprint: print('BB'), at: Date.now(), accessEndsAt: null, ...change
})

const started = async (pictureOnly = false) => {
  const sent: PhoneMessage[] = []
  let heard!: (message: NurseryMessage, from: string) => void
  const ended = vi.fn()
  const nurserySays = vi.fn()
  const controlSays = vi.fn()
  const link = createDirectLink({
    nurseryId: 'maya', ended, nurserySays, controlSays, track: vi.fn(), pictureWanted: () => true, pictureOnly,
    signal: { send: message => { sent.push(message); return true }, listen: listener => { heard = listener; return () => undefined } },
    identity: async () => ({ certificate: {} as RTCCertificate, fingerprint: print('AA'), grant: 'own', publicKey: grantFor().publicKey, now: () => Date.now() })
  })
  open.push(link)
  await vi.waitFor(() => expect(sent).toHaveLength(1))
  const { session, sdp } = sent[0] as Extract<PhoneMessage, { type: 'offer' }>
  const answer = (grant = grantFor().grant, description = describeAs(print('BB'))) => heard({ type: 'answer', session, sdp: description, grant }, '')
  return { link, ended, nurserySays, controlSays, sdp, answer, peer: FakePeer.last }
}
const open: { close(): void }[] = []

describe("a phone's direct connection", () => {
  beforeEach(() => {
    vi.stubGlobal('RTCPeerConnection', FakePeer)
    vi.stubGlobal('MediaStream', class {})
    FakePeer.addresses = home
  })
  afterEach(() => {
    for (const link of open.splice(0)) link.close()
    vi.unstubAllGlobals()
  })

  it('needs no crypto.randomUUID, and still names its session as our server wants it', async () => {
    const real = crypto
    vi.stubGlobal('crypto', { subtle: real.subtle, getRandomValues: real.getRandomValues.bind(real) })
    const [one, two] = [newUuid(), newUuid()]
    expect(one).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(isUuid(one)).toBe(true)
    expect(two).not.toBe(one)
    const { answer, peer } = await started()
    answer()
    await vi.waitFor(() => expect(peer.remote).toContain(print('BB')))
  })

  it('takes the answer our server vouches for', async () => {
    const { answer, peer, ended } = await started()
    answer()
    await vi.waitFor(() => expect(peer.remote).toContain(print('BB')))
    expect(ended).not.toHaveBeenCalled()
  })

  it.each([
    ['for another nursery', () => grantFor({ nursery: 'leo' }).grant],
    ["that is a phone's", () => grantFor({ kind: 'member' }).grant],
    ['for another certificate', () => grantFor({ fingerprint: print('CC') }).grant],
    ['that ended', () => grantFor({ at: Date.now() - 13 * 60 * 60_000 }).grant],
    ['somebody else signed', () => grantFor({}, newKey()).grant],
    ['that is no grant', () => 'x']
  ])('refuses an answer with a grant %s, and connects to nobody', async (_, grant) => {
    const { answer, peer, ended } = await started()
    answer(grant())
    await vi.waitFor(() => expect(ended).toHaveBeenCalledWith('untrusted', undefined))
    expect(peer.remote).toBeNull()
    expect(peer.closed).toBe(true)
  })

  it('can talk to the room only while the iPad says so, on that very link', async () => {
    const { link, peer } = await started()
    const hears = (message: object) => peer.channel.onmessage!({ data: JSON.stringify(message) })
    expect(link.talk()!.iPad()).toBeNull()
    hears({ type: 'talk-ready', busy: false })
    const line = link.talk()!
    expect(line.iPad()).toBe('ready')
    hears({ type: 'talk-ready', busy: true })
    expect(line.iPad()).toBe('busy')
    hears({ type: 'talk-ready', busy: true, alive: true })
    expect(line.iPad()).toBe('busy-alive')
    hears({ type: 'talk-ready', busy: false, pause: true })
    expect(line.iPad()).toBe('pause')
    expect(link.talk()).toBe(line)
    // Said every second. An iPad that stops saying it, switched off say, can't be talked to.
    const now = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 4_000)
    expect(line.iPad()).toBe('pause')
    now.mockReturnValue(performance.now() + 2_000)
    expect(line.iPad()).toBeNull()
    // One that stops while somebody talks may still send something else, and vouches for nothing.
    hears({ type: 'talk-ready', busy: true, alive: true })
    now.mockReturnValue(performance.now() + 6_000)
    expect(line.iPad()).toBe('busy')
    hears({ type: 'talk-off' })
    expect(line.iPad()).toBeNull()
    now.mockRestore()
    const heard = vi.fn()
    line.listen(heard)
    hears({ type: 'talk-heard', id: 'one', heard: true })
    expect(heard).toHaveBeenCalledWith({ type: 'talk-heard', id: 'one', heard: true })
    expect(line.say!({ type: 'talk-end', id: 'one' })).toBe(true)
    expect(JSON.parse(peer.channel.sent.at(-1)!)).toEqual({ type: 'talk-end', id: 'one' })
    link.close()
    expect(link.talk()).toBeNull()
    expect(line.say!({ type: 'talk-end', id: 'one' })).toBe(false)
  })

  describe('for the picture alone', () => {
    const apart = `${describeAs(print('BB'))}a=x-riselight-apart\r\n`

    it('asks for no sound, and takes the answer of an iPad that sends them apart', async () => {
      const { link, answer, peer } = await started(true)
      expect(peer.asked).toEqual(['video'])
      answer(undefined, apart)
      await vi.waitFor(() => expect(peer.remote).toContain(print('BB')))
      // Browsers refuse a line they don't know.
      expect(peer.remote).not.toContain('riselight')
      peer.received = new Map([['v', { type: 'inbound-rtp', packetsReceived: 5, bytesReceived: 500 }]])
      expect(await link.arrived()).toEqual({ packets: 5, samples: null })
      // A camera that is off is not a broken path; one said to be on proves nothing.
      peer.channel.onmessage!({ data: JSON.stringify({ type: 'picture', sent: false }) })
      peer.channel.onmessage!({ data: JSON.stringify({ type: 'picture', sent: true }) })
      expect(await link.arrived()).toEqual({ packets: 6, samples: null })
    })

    it('leaves an iPad from before that alone', async () => {
      const { answer, peer, ended } = await started(true)
      answer()
      await vi.waitFor(() => expect(ended).toHaveBeenCalledWith('apart', undefined))
      expect(peer.remote).toBeNull()
    })
  })

  it('neither tells nor uses a public address', async () => {
    FakePeer.addresses = home + outside
    const { answer, peer, sdp } = await started()
    expect(sdp).toContain('192.168.1.20')
    expect(sdp).not.toContain('203.0.113.7')
    answer(undefined, describeAs(print('BB'), home + outside))
    await vi.waitFor(() => expect(peer.remote).toContain('192.168.1.20'))
    expect(peer.remote).not.toContain('203.0.113.7')
  })

  it.each([['203.0.113.7', 'host', true], ['192.168.1.9', 'relay', true], ['192.168.1.9', 'host', false]])('with a route to %s (%s), ends: %s', async (address, candidateType, ends) => {
    const { answer, peer, ended } = await started()
    answer()
    await vi.waitFor(() => expect(peer.remote).not.toBeNull())
    peer.stats = new Map<string, Record<string, unknown>>([
      ['t', { type: 'transport', selectedCandidatePairId: 'p' }], ['p', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
      ['l', { address: '192.168.1.20', candidateType: 'host' }], ['r', { address, candidateType }]
    ])
    peer.connect()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(ended.mock.calls.map(([why]) => why)).toEqual(ends ? ['unreachable'] : [])
  })

  it.each([['never answers', false], ['answers but never connects', true]])('gives up in 8 seconds on an iPad that %s', async (_, answers) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      const { answer, peer, ended } = await started()
      if (answers) {
        answer()
        await vi.waitFor(() => expect(peer.remote).not.toBeNull())
      }
      await vi.advanceTimersByTimeAsync(LINK_LIMIT_MS - 1_000)
      expect(ended).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(ended.mock.calls).toEqual([[answers ? 'unreachable' : 'unanswered', undefined]])
      expect(peer.closed).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it('stays past those 8 seconds once connected', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      const { answer, peer, ended } = await started()
      answer()
      await vi.waitFor(() => expect(peer.remote).not.toBeNull())
      peer.connect()
      await vi.advanceTimersByTimeAsync(LINK_LIMIT_MS * 2)
      expect(ended).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it("knows the iPad's microphone only while it is told", async () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    try {
      const { link, peer } = await started()
      expect(link.microphoneLevel()).toBeNull()
      peer.channel.onmessage!({ data: JSON.stringify({ type: 'microphone', level: 0 }) })
      expect(link.microphoneLevel()).toBe(0)
      vi.advanceTimersByTime(6_000)
      expect(link.microphoneLevel()).toBeNull()
      peer.channel.onmessage!({ data: JSON.stringify({ type: 'microphone', level: 'loud' }) })
      expect(link.microphoneLevel()).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('carries what is asked of the iPad’s light, and its answers', async () => {
    const { link, peer, controlSays } = await started()
    expect(link.tell({ type: 'control', ask: 'state' })).toBe(true)
    expect(peer.channel.sent.map(data => JSON.parse(data))).toContainEqual({ type: 'control', ask: 'state' })
    peer.channel.onmessage!({ data: JSON.stringify({ type: 'control', refused: 'unsure' }) })
    expect(controlSays).toHaveBeenCalledWith({ type: 'control', refused: 'unsure' })
    peer.channel.readyState = 'connecting'
    expect(link.tell({ type: 'control', ask: 'state' })).toBe(false)
  })

  it('hears why there is no picture, and nothing it does not know', async () => {
    const { peer, nurserySays } = await started()
    peer.channel.onmessage!({ data: JSON.stringify({ type: 'capture', capture: 'camera' }) })
    peer.channel.onmessage!({ data: JSON.stringify({ type: 'capture', capture: 'nonsense' }) })
    expect(nurserySays.mock.calls).toEqual([['camera']])
  })
})
