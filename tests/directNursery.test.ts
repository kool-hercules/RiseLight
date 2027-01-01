// @vitest-environment happy-dom
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeAs, FakePeer, print } from './helpers/fakePeer'
import { signGrant } from './helpers/signGrant'
import { CONNECT_LIMIT_MS, createDirectNursery, GONE_AFTER_MS, RECHECK_MS, YIELD_AFTER_MS } from '../utils/direct/nursery'
import type { NurseryMessage, PhoneMessage } from '../utils/direct/messages'
import type { RoomTalkState } from '../utils/talk/talkMessages'
import type { PhoneLine } from '../utils/roomControl/nursery'
import type { CaptureKind } from '../utils/nurseryCapture'
import { heardServerTime } from '../utils/sharedMinute'

// The iPad's rules for who is streamed to, with connections that always work.

const signingKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
const grantFor = (device: string, change: Partial<Parameters<typeof signGrant>[1]> = {}) => signGrant(signingKey, {
  kind: 'member', nursery: 'maya', device, fingerprint: print('BB'), at: Date.now(), accessEndsAt: null, ...change
})

const nursery = () => {
  const sent: NurseryMessage[] = []
  let heard!: (message: PhoneMessage, from: string) => void
  const on: CaptureKind[] = []
  const goneOf = {} as Record<CaptureKind, () => void>
  const options = {
    on: true,
    clockBehind: 0,
    sharper: false,
    shape: vi.fn(async () => undefined),
    allowed: vi.fn(async (): Promise<string[]> => ['one', 'two', 'three']),
    /** Devices that won't open, and why. */
    broken: {} as Partial<Record<CaptureKind, Error>>,
    mayAsk: false,
    /** Null: parents can't talk to this room. */
    talk: null as RoomTalkState | null,
    talkHeard: vi.fn(),
    talkGone: vi.fn(),
    control: vi.fn((_line: PhoneLine, _message: unknown): void => undefined),
    asking: () => {},
    openMedia: vi.fn(async (kind: CaptureKind, gone: () => void) => {
      if (options.broken[kind]) throw options.broken[kind]
      on.push(kind)
      goneOf[kind] = gone
      return { track: Object.assign(new EventTarget(), { kind }) as MediaStreamTrack, shape: options.shape, giveBack: () => { on.splice(on.indexOf(kind), 1) } }
    })
  }
  let phones: string[] = []
  let sound = false
  let complete = false
  const direct = createDirectNursery({
    nurseryId: 'maya',
    signal: { send: message => { sent.push(message); return true }, listen: listener => { heard = listener; return () => undefined } },
    identity: async () => ({ certificate: {} as RTCCertificate, fingerprint: print('AA'), grant: 'own', publicKey: grantFor('x').publicKey, now: () => Date.now() + options.clockBehind }),
    wanted: () => options.on,
    openMedia: options.openMedia,
    control: (line, message) => options.control(line, message),
    mayAskAgain: async () => { options.asking(); return options.mayAsk },
    allowed: options.allowed,
    sharper: () => options.sharper,
    onPhones: (now, both, hearing) => { phones = now; complete = both; sound = hearing },
    talk: { state: () => options.talk, hear: options.talkHeard, gone: options.talkGone }
  })
  const offer = async (device: string, session = `${device}-1`, grant = grantFor(device).grant, sdp = describeAs(print('BB'))) => {
    const before = sent.length
    heard({ type: 'offer', session, sdp, grant }, device)
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before), { timeout: 5_000 })
    return sent.at(-1)!
  }
  const join = async (device: string, session?: string, grant?: string) => {
    expect(await offer(device, session, grant)).toMatchObject({ type: 'answer' })
    const peer = FakePeer.all.at(-1)!
    peer.connect()
    return peer
  }
  return { direct, options, sent, offer, join, phones: () => phones, sound: () => sound, complete: () => complete, devices: () => on.length, on, goneOf, bye: (device: string, session: string) => heard({ type: 'bye', session }, device) }
}

describe('who a nursery streams to directly', () => {
  let maya: ReturnType<typeof nursery>
  const staying: ReturnType<typeof setInterval>[] = []
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] })
    // Just after an iPad's hourly question.
    vi.setSystemTime(new Date('2027-01-01T20:00:30Z'))
    heardServerTime(Date.now())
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
    expect(maya.devices()).toBe(2)
    maya.bye('two', 'one-1')
    expect(maya.phones()).toEqual(['one'])
    maya.bye('one', 'one-1')
    expect(maya.phones()).toEqual([])
    expect(maya.devices()).toBe(0)
  })

  it('passes on what a phone asks to change, as the device our server vouched for, and answers only while it is there', async () => {
    const peer = await maya.join('one')
    peer.channel.hear({ type: 'control', ask: 'state', device: 'two' })
    const [line, message] = maya.options.control.mock.calls[0]!
    expect(line).toMatchObject({ id: 'one-1', device: 'one' })
    expect(message).toMatchObject({ ask: 'state' })
    expect(line.say({ type: 'control', refused: 'access' })).toBe(true)
    expect(peer.channel.sent).toContainEqual({ type: 'control', refused: 'access' })
    maya.bye('one', 'one-1')
    expect(line.say({ type: 'control', refused: 'access' })).toBe(false)
  })

  it('refuses, with the camera off, a grant that is not for this phone, room, end or certificate', async () => {
    for (const grant of [
      grantFor('two').grant, grantFor('one', { nursery: 'leo' }).grant, grantFor('one', { kind: 'nursery' }).grant,
      grantFor('one', { fingerprint: print('CC') }).grant, grantFor('one', { accessEndsAt: new Date(Date.now() - 1).toISOString() }).grant, 'nonsense'
    ]) expect(await maya.offer('one', crypto.randomUUID(), grant)).toMatchObject({ type: 'refused', reason: 'grant' })
    expect(maya.options.openMedia).not.toHaveBeenCalled()
    expect(FakePeer.all).toHaveLength(0)
  })

  describe('when a parent talks', () => {
    const offer = { type: 'talk-offer', id: 't', sdp: 'x' }
    it('passes on what a phone that is streamed to asks, and says when that is over', async () => {
      const peer = await maya.join('one')
      peer.channel.hear(offer)
      expect(maya.options.talkHeard).toHaveBeenCalledWith({ session: 'one-1', say: expect.any(Function) }, offer)
      maya.options.talkHeard.mock.calls[0][0].say({ type: 'talk-heard', id: 't', heard: true })
      expect(peer.channel.sent).toContainEqual({ type: 'talk-heard', id: 't', heard: true })
      maya.direct.allow([])
      await vi.waitFor(() => expect(maya.options.talkGone).toHaveBeenCalledWith('one-1'))
      maya.options.talkHeard.mockClear()
      peer.channel.hear(offer)
      expect(maya.options.talkHeard).not.toHaveBeenCalled()
    })

    it('ends it for a phone that hasn’t been heard from for 3 seconds, and streams on', async () => {
      await maya.join('one')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(maya.options.talkGone).toHaveBeenCalledWith('one-1')
      expect(maya.phones()).toEqual(['one'])
    })

    it('says that it can be talked to only where it can', async () => {
      const peer = await maya.join('one')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(peer.channel.sent).not.toContainEqual(expect.objectContaining({ type: 'talk-ready' }))
      maya.options.talk = 'busy'
      await vi.advanceTimersByTimeAsync(1_000)
      expect(peer.channel.sent).toContainEqual({ type: 'talk-ready', busy: true })
    })

    it('says at once when that changes', async () => {
      const peer = await maya.join('one')
      for (const [state, said] of [['busy', { busy: true }], ['busy-alive', { busy: true, alive: true }], ['pause', { busy: false, pause: true }], ['ready', { busy: false }]] as const) {
        maya.options.talk = state
        maya.direct.sayTalk()
        expect(peer.channel.sent.at(-1)).toEqual({ type: 'talk-ready', ...said })
      }
    })

    it('says once that it no longer can', async () => {
      const peer = await maya.join('one')
      maya.options.talk = 'busy-alive'
      maya.direct.sayTalk()
      maya.options.talk = null
      maya.direct.sayTalk()
      maya.direct.sayTalk()
      expect(peer.channel.sent.filter(message => /^talk/.test((message as { type: string }).type))).toEqual([{ type: 'talk-ready', busy: true, alive: true }, { type: 'talk-off' }])
    })

    it('passes on nothing once monitoring is off', async () => {
      const peer = await maya.join('one')
      maya.options.on = false
      peer.channel.hear(offer)
      peer.channel.hear({ type: 'talk-end', id: 't' })
      await vi.advanceTimersByTimeAsync(10)
      expect(maya.options.talkHeard).not.toHaveBeenCalled()
    })

    it('never says that what is sent instead is the microphone', async () => {
      const peer = await maya.join('one')
      const measured = (energy: number, duration: number) => { peer.stats.set('m', { type: 'media-source', kind: 'audio', totalAudioEnergy: energy, totalSamplesDuration: duration }) }
      const levels = () => (peer.channel.sent as { type: string; level?: number }[]).filter(({ type }) => type === 'microphone').map(({ level }) => level)
      const stays = setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 500)
      staying.push(stays)
      for (let second = 1; second < 4; second++) {
        measured(0, second)
        await vi.advanceTimersByTimeAsync(1_000)
      }
      expect(levels()).toEqual([0, 0])
      await maya.direct.muffle({} as MediaStreamTrack)
      for (const second of [4, 5]) {
        measured(second, second)
        await vi.advanceTimersByTimeAsync(1_000)
      }
      await maya.direct.muffle(null)
      // What was measured of the other sound isn't counted towards the microphone either.
      for (let second = 6; second < 9; second++) {
        measured(6, second)
        await vi.advanceTimersByTimeAsync(1_000)
      }
      expect(new Set(levels())).toEqual(new Set([0]))
      expect(levels().length).toBe(4)
    })

    it('sends every phone something else instead of the microphone, also one that joins meanwhile, and then the microphone again', async () => {
      const first = await maya.join('one')
      const hiss = { hiss: true } as unknown as MediaStreamTrack
      const audio = (peer: FakePeer) => peer.transceivers[0].sender.track
      await maya.direct.muffle(hiss)
      const second = await maya.join('two')
      expect([audio(first), audio(second)]).toEqual([hiss, hiss])
      expect(first.transceivers[1].sender.track).toMatchObject({ kind: 'video' })
      await maya.direct.muffle(null)
      expect([audio(first), audio(second)]).toMatchObject([{ kind: 'audio' }, { kind: 'audio' }])
    })

    it('lets a phone go that couldn’t be given the microphone back: it connects anew', async () => {
      const peer = await maya.join('one')
      await maya.direct.muffle({} as MediaStreamTrack)
      peer.transceivers[0].sender.replaceTrack.mockRejectedValueOnce(new Error('no'))
      await maya.direct.muffle(null)
      expect(maya.phones()).toEqual([])
    })

    it('lets it go too when giving it back hangs', async () => {
      const peer = await maya.join('one')
      await maya.direct.muffle({} as MediaStreamTrack)
      peer.transceivers[0].sender.replaceTrack.mockImplementationOnce(() => new Promise(() => undefined))
      const back = maya.direct.muffle(null)
      await vi.advanceTimersByTimeAsync(2_100)
      await back
      expect(maya.phones()).toEqual([])
    })

    it('has the microphone itself to listen to, whatever is sent', async () => {
      expect(maya.direct.microphone()).toBeNull()
      await maya.join('one')
      await maya.direct.muffle({} as MediaStreamTrack)
      expect(maya.direct.microphone()).toMatchObject({ kind: 'audio' })
    })
  })

  it('never answers a session that has ended', async () => {
    await maya.join('one')
    maya.bye('one', 'one-1')
    expect(await maya.offer('one')).toMatchObject({ type: 'refused', session: 'one-1', reason: 'grant' })
    expect(maya.devices()).toBe(0)
  })

  describe('to the iPhone app, which asks for the sound and the picture apart', () => {
    const ask = async (device: string, kind: CaptureKind, session = `${device}-${kind}`) => {
      const answer = await maya.offer(device, session, grantFor(device).grant, describeAs(print('BB'), [kind]))
      const peer = FakePeer.all.at(-1)!
      if (answer.type === 'answer') peer.connect()
      return { answer, peer }
    }

    it('keeps both going, opens only what each asks for, and says that it can', async () => {
      const sound = await ask('one', 'audio')
      expect(maya.on).toEqual(['audio'])
      expect(maya.complete()).toBe(true)
      const picture = await ask('one', 'video')
      expect(maya.on).toEqual(['audio', 'video'])
      for (const { answer } of [sound, picture]) expect(answer).toMatchObject({ type: 'answer', sdp: expect.stringContaining('a=x-riselight-apart\r\n') })
      expect([sound, picture].map(({ peer }) => peer.connectionState)).toEqual(['connected', 'connected'])
      expect(maya.phones()).toEqual(['one'])
      // Asked for together, as browsers do, nothing changes for them.
      expect(await maya.offer('two')).toMatchObject({ sdp: expect.not.stringContaining('riselight') })
    })

    it('replaces only the one that asks again', async () => {
      const sound = await ask('one', 'audio')
      const picture = await ask('one', 'video')
      await ask('one', 'video', 'one-video-2')
      expect([sound, picture].map(({ peer }) => peer.connectionState)).toEqual(['connected', 'closed'])
    })

    it('counts it as one phone, and lets go of both when it lost its access', async () => {
      await ask('one', 'audio')
      await ask('one', 'video')
      await ask('two', 'audio')
      expect((await ask('two', 'video')).answer.type).toBe('answer')
      expect((await ask('three', 'audio')).answer).toMatchObject({ type: 'refused', reason: 'full' })
      maya.direct.allow(['two'])
      expect(maya.phones()).toEqual(['two'])
    })

    it('keeps the sound for a locked phone, whose picture falls silent', async () => {
      const sound = await ask('one', 'audio')
      const picture = await ask('one', 'video')
      for (let waited = 0; waited <= GONE_AFTER_MS + 1_000; waited += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000)
        sound.peer.channel.hear({ type: 'here', picture: false })
      }
      expect([sound, picture].map(({ peer }) => peer.connectionState)).toEqual(['connected', 'closed'])
      expect(maya.on).toEqual(['audio'])
    })

    it('answers without a camera that will not open, and keeps saying that no picture is sent', async () => {
      maya.options.broken.video = new Error('broken')
      const { answer, peer } = await ask('one', 'video')
      expect(answer.type).toBe('answer')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(peer.channel.sent).toContainEqual({ type: 'picture', sent: false })
      expect(maya.complete()).toBe(false)
    })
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
    expect(maya.devices()).toBe(2)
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

  it('asks at the same moment of the hour as every other iPad, by our server\'s clock, and never waits longer than an hour', async () => {
    const asked: string[] = []
    maya.options.allowed.mockImplementation(async () => { asked.push(new Date().toISOString().slice(11, 19)); return ['one'] })
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    stay(await maya.join('one'))
    await vi.advanceTimersByTimeAsync(2 * RECHECK_MS)
    expect(asked).toEqual(['21:00:30', '22:00:30'])
    // This iPad's clock turns out to be 10 minutes slow.
    maya.options.clockBehind = 10 * 60_000
    asked.length = 0
    await vi.advanceTimersByTimeAsync(2 * RECHECK_MS)
    expect(asked).toEqual(['23:00:30', '23:50:30'])
  }, 30_000)

  it('asks at the next hour too when nobody was watching at the last', async () => {
    await vi.advanceTimersByTimeAsync(61 * 60_000)
    expect(maya.options.allowed).not.toHaveBeenCalled()
    stay(await maya.join('one'))
    maya.options.allowed.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(RECHECK_MS)
    expect(maya.options.allowed).toHaveBeenCalledTimes(1)
    expect(maya.phones()).toEqual([])
  }, 30_000)

  const opens = (kind: CaptureKind) => maya.options.openMedia.mock.calls.filter(([opened]) => opened === kind).length
  const sending = (peer: FakePeer) => peer.transceivers.map(({ sender }) => (sender.track as { kind: string } | null)?.kind ?? null)
  const stay = (peer: FakePeer) => { staying.push(setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 1_000)) }

  it('says that the sound arrives only once a phone with the microphone is connected', async () => {
    maya.options.broken.video = new Error('no camera')
    await maya.offer('one')
    expect(maya.phones()).toEqual(['one'])
    expect(maya.sound()).toBe(false)
    FakePeer.all.at(-1)!.connect()
    expect(maya.sound()).toBe(true)
    maya.bye('one', 'one-1')
    expect(maya.sound()).toBe(false)
  })

  it.each(['audio', 'video'] as const)('opens %s that ended again, waiting longer after each failure, and leaves the other alone', async kind => {
    const peer = await maya.join('one')
    stay(peer)
    await vi.waitFor(() => expect(sending(peer)).toEqual(['audio', 'video']))
    const other = kind === 'audio' ? 'video' : 'audio'
    maya.options.broken[kind] = new Error('busy')
    maya.goneOf[kind]()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(opens(kind)).toBe(1 + 4)
    expect(opens(other)).toBe(1)
    expect(maya.on).toEqual([other])
    expect(sending(peer)).toEqual(kind === 'audio' ? [null, 'video'] : ['audio', null])
    expect(maya.phones()).toEqual(['one'])
    delete maya.options.broken[kind]
    await vi.advanceTimersByTimeAsync(8_000)
    expect(sending(peer)).toEqual(['audio', 'video'])
    expect(maya.devices()).toBe(2)
  })

  it('sends the sound alone when the camera will not open, and the picture once it does', async () => {
    maya.options.broken.video = new Error('busy')
    const peer = await maya.join('one')
    stay(peer)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(maya.phones()).toEqual(['one'])
    expect(sending(peer)).toEqual(['audio', null])
    delete maya.options.broken.video
    await vi.advanceTimersByTimeAsync(31_000)
    expect(sending(peer)).toEqual(['audio', 'video'])
  })

  it.each(['audio', 'video'] as const)('leaves everything off when it is switched off while %s is opening', async kind => {
    const opening = maya.options.openMedia.getMockImplementation()!
    let letThrough!: () => void
    maya.options.openMedia.mockImplementation(async (which, gone) => {
      if (which === kind) await new Promise<void>(resolve => { letThrough = resolve })
      return opening(which, gone)
    })
    const offered = maya.offer('one').catch(() => undefined)
    await vi.waitFor(() => expect(letThrough).toBeTypeOf('function'))
    maya.options.on = false
    letThrough()
    await vi.waitFor(() => expect(maya.sent.at(-1)).toMatchObject({ type: 'bye' }))
    await offered
    expect(maya.devices()).toBe(0)
    expect(maya.phones()).toEqual([])
  })

  it('refuses a phone when the microphone will not open', async () => {
    maya.options.broken.audio = new Error('busy')
    expect(await maya.offer('one')).toMatchObject({ type: 'refused', reason: 'camera' })
    expect(maya.devices()).toBe(0)
  })

  it('sends a waiting phone to LiveKit while the microphone waits for Allow, and answers again after', async () => {
    let allow = () => {}
    const opening = maya.options.openMedia.getMockImplementation()!
    maya.options.openMedia.mockImplementationOnce(async (kind, gone) => { await new Promise<void>(resolve => { allow = resolve }); return opening(kind, gone) })
    const waiting = maya.offer('one')
    await vi.waitFor(() => expect(maya.options.openMedia).toHaveBeenCalled())
    maya.direct.asking(true)
    expect(await waiting).toMatchObject({ type: 'refused', session: 'one-1', reason: 'camera' })
    expect(await maya.offer('two')).toMatchObject({ type: 'refused', reason: 'camera' })
    expect(maya.options.openMedia).toHaveBeenCalledTimes(1)
    maya.direct.asking(false)
    allow()
    await maya.join('one', 'one-2')
    expect(maya.phones()).toEqual(['one'])
    // The late answer to the first request is not kept on.
    expect(maya.devices()).toBe(2)
  })

  it.each(['audio', 'video'] as const)('asks only once for %s that was refused, where asking could put up a prompt', async kind => {
    const peer = await maya.join('one')
    stay(peer)
    await vi.waitFor(() => expect(maya.devices()).toBe(2))
    maya.options.broken[kind] = Object.assign(new Error('no'), { name: 'NotAllowedError' })
    maya.goneOf[kind]()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(opens(kind)).toBe(2)
    // Without the sound there is nothing to stay for; the phone goes to LiveKit.
    expect(maya.phones()).toEqual(kind === 'audio' ? [] : ['one'])
  })

  const refused = Object.assign(new Error('no'), { name: 'NotAllowedError' })
  it('waits with a refused camera until it opens for anyone, and never for the microphone', async () => {
    const peer = await maya.join('one')
    stay(peer)
    await vi.waitFor(() => expect(maya.devices()).toBe(2))
    maya.options.broken.video = refused
    maya.goneOf.video()
    await vi.advanceTimersByTimeAsync(60_000)
    // The microphone opening says nothing about the camera: asking could put up a prompt.
    maya.direct.opened('audio')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(opens('video')).toBe(2)
    delete maya.options.broken.video
    maya.direct.opened('video')
    await vi.advanceTimersByTimeAsync(0)
    expect(opens('video')).toBe(3)
    expect(sending(peer)).toEqual(['audio', 'video'])
    expect(opens('audio')).toBe(1)
  })

  it('does not miss a camera that opens while it still finds out whether it may ask', async () => {
    const peer = await maya.join('one')
    stay(peer)
    await vi.waitFor(() => expect(maya.devices()).toBe(2))
    maya.options.broken.video = refused
    maya.options.asking = () => { delete maya.options.broken.video; maya.direct.opened('video') }
    maya.goneOf.video()
    await vi.advanceTimersByTimeAsync(0)
    expect(sending(peer)).toEqual(['audio', 'video'])
  })

  it('tries at once, not after its wait, when a camera that hung opens', async () => {
    const peer = await maya.join('one')
    stay(peer)
    await vi.waitFor(() => expect(maya.devices()).toBe(2))
    maya.options.broken.video = new Error('waiting for permission')
    maya.goneOf.video()
    await vi.advanceTimersByTimeAsync(16_000)
    const before = opens('video')
    delete maya.options.broken.video
    maya.direct.opened('video')
    await vi.advanceTimersByTimeAsync(0)
    expect(opens('video')).toBe(before + 1)
    expect(sending(peer)).toEqual(['audio', 'video'])
    // The wait that was cut short doesn't open another.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(opens('video')).toBe(before + 1)
  })

  it.each([
    ['its phone leaves', refused], ['its phone leaves', new Error('busy')], ['Monitor is switched off', refused], ['Monitor is switched off', new Error('busy')]
  ])('stops waiting for the camera when %s (%s)', async (what, cause) => {
    stay(await maya.join('one'))
    await vi.waitFor(() => expect(maya.devices()).toBe(2))
    maya.options.broken.video = cause
    maya.goneOf.video()
    await vi.advanceTimersByTimeAsync(5_000)
    if (what === 'its phone leaves') maya.bye('one', 'one-1')
    else {
      maya.options.on = false
      maya.direct.close()
    }
    const before = opens('video')
    delete maya.options.broken.video
    maya.direct.opened('video')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(opens('video')).toBe(before)
    expect(maya.on).toEqual([])
  })

  it('goes on asking for it where that is sure to stay quiet', async () => {
    stay(await maya.join('one'))
    await vi.waitFor(() => expect(maya.devices()).toBe(2))
    maya.options.mayAsk = true
    maya.options.broken.audio = Object.assign(new Error('no'), { name: 'NotAllowedError' })
    maya.goneOf.audio()
    await vi.advanceTimersByTimeAsync(5_000)
    delete maya.options.broken.audio
    await vi.advanceTimersByTimeAsync(10_000)
    expect(maya.devices()).toBe(2)
  })

  it('turns both off when a phone that was answered never connects', async () => {
    expect(await maya.offer('one')).toMatchObject({ type: 'answer' })
    await vi.waitFor(() => expect(maya.devices()).toBe(2))
    await vi.advanceTimersByTimeAsync(CONNECT_LIMIT_MS - 1_000)
    expect(maya.devices()).toBe(2)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(maya.devices()).toBe(0)
    expect(maya.phones()).toEqual([])
  })

  const route = (remote: string, type = 'host') => new Map<string, Record<string, unknown>>([
    ['t', { type: 'transport', selectedCandidatePairId: 'p' }], ['p', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
    ['l', { address: '192.168.1.20', candidateType: 'host' }], ['r', { address: remote, candidateType: type }]
  ])
  it.each([['203.0.113.7', 'host'], ['192.168.1.9', 'relay']])('ends a stream whose route turns out to be %s (%s)', async (remote, type) => {
    expect(await maya.offer('one')).toMatchObject({ type: 'answer' })
    const peer = FakePeer.all.at(-1)!
    peer.stats = route(remote, type)
    peer.connect()
    await vi.waitFor(() => expect(maya.phones()).toEqual([]))
    expect(maya.devices()).toBe(0)
    expect(await maya.offer('two')).toMatchObject({ type: 'answer' })
    const home = FakePeer.all.at(-1)!
    home.stats = route('192.168.1.9')
    home.connect()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(maya.phones()).toEqual(['two'])
  })

  it("never uses a phone's public addresses, or tells it its own", async () => {
    const outside = 'a=candidate:2 1 udp 1 203.0.113.7 5000 typ host\r\n'
    const own = vi.spyOn(FakePeer.prototype, 'setLocalDescription').mockImplementation(async function (this: FakePeer) {
      this.localDescription = { sdp: describeAs(print('AA')) + outside }
    })
    const answer = await maya.offer('one', 'one-1', undefined, describeAs(print('BB')) + outside)
    own.mockRestore()
    expect(answer).toMatchObject({ type: 'answer', sdp: expect.stringContaining('192.168.1.20') })
    expect(JSON.stringify(answer)).not.toContain('203.0.113.7')
    expect(FakePeer.all.at(-1)!.remote).toContain('192.168.1.20')
    expect(FakePeer.all.at(-1)!.remote).not.toContain('203.0.113.7')
    // With none but public ones there is no way at home.
    const sent = await maya.offer('two', 'two-1', undefined, `v=0\r\na=fingerprint:sha-256 ${print('BB')}\r\nm=audio 9 x\r\n${outside}`)
    expect(JSON.stringify(sent)).not.toContain('203.0.113.7')
  })

  it('sends a sharper picture only where that is on, to a phone that shows it large', async () => {
    const watchLarge = async (sharper: boolean, device: string) => {
      maya.options.sharper = sharper
      const peer = await maya.join(device)
      const [sound, picture] = peer.transceivers.map(({ sender }) => sender)
      const set = vi.fn(async () => undefined)
      Object.assign(picture, { getParameters: () => ({ encodings: [{}], codecs: [{ mimeType: 'video/H264' }] }), setParameters: set })
      staying.push(setInterval(() => peer.channel.hear({ type: 'here', picture: true, detail: true }), 1_000))
      await vi.advanceTimersByTimeAsync(26_000)
      return { sound, set }
    }
    const before = await watchLarge(false, 'one')
    expect(before.set).not.toHaveBeenCalled()
    expect(before.sound.setParameters).toHaveBeenLastCalledWith({ encodings: [{ maxBitrate: 48_000 }] })
    expect(maya.options.shape).not.toHaveBeenCalled()
    maya.bye('one', 'one-1')
    const after = await watchLarge(true, 'two')
    // The sound first, where both don't fit.
    expect(after.sound.setParameters).toHaveBeenLastCalledWith({ encodings: [{ maxBitrate: 48_000, priority: 'high' }] })
    expect(after.set).toHaveBeenLastCalledWith({ encodings: [{ maxBitrate: 4_000_000 }], codecs: expect.anything(), degradationPreference: 'maintain-resolution' })
    expect(maya.options.shape).toHaveBeenLastCalledWith({ width: 1920, height: 1080, frameRate: 15 })
  })

  it('gives way with the picture when a locked phone, which only listens, loses sound', async () => {
    maya.options.sharper = true
    const ask = async (device: string, kind: CaptureKind) => {
      await maya.offer(device, `${device}-${kind}`, grantFor(device).grant, describeAs(print('BB'), [kind]))
      const peer = FakePeer.all.at(-1)!
      peer.connect()
      staying.push(setInterval(() => peer.channel.hear({ type: 'here', picture: true }), 1_000))
      return peer
    }
    await ask('one', 'audio')
    const picture = await ask('one', 'video')
    const locked = await ask('two', 'audio')
    const { sender } = picture.transceivers[0]!
    await vi.advanceTimersByTimeAsync(6_000)
    expect(sender.setParameters).toHaveBeenLastCalledWith(expect.objectContaining({ encodings: [{ maxBitrate: 2_500_000 }] }))
    const report = (timestamp: number) => { locked.stats = new Map([['r', { type: 'remote-inbound-rtp', kind: 'audio', fractionLost: 0.2, timestamp }]]) }
    report(1)
    await vi.advanceTimersByTimeAsync(6_000)
    report(2)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(sender.setParameters).toHaveBeenLastCalledWith({ encodings: [{ maxBitrate: 1_700_000 }], degradationPreference: 'maintain-framerate' })
  })

  it('tells the phone every second how loud the microphone is, with 0 only for one that gives nothing', async () => {
    const peer = await maya.join('one')
    stay(peer)
    let [energy, duration] = [0, 0]
    const levels = async (add: number) => {
      peer.channel.sent = []
      for (let second = 0; second < 3; second++) {
        energy += add
        duration++
        peer.stats = new Map([['s', { type: 'media-source', kind: 'audio', totalAudioEnergy: energy, totalSamplesDuration: duration }]])
        await vi.advanceTimersByTimeAsync(1_000)
      }
      return (peer.channel.sent as { type: string; level: number }[]).filter(({ type }) => type === 'microphone').map(({ level }) => level)
    }
    // A very quiet room: noise at about -90 dBFS.
    const quiet = await levels(1e-9)
    expect(quiet.length).toBeGreaterThanOrEqual(2)
    for (const level of quiet) expect(level).toBeGreaterThan(0)
    expect((await levels(0)).at(-1)).toBe(0)
  })
})
