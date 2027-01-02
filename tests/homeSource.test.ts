// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DirectLinkOptions } from '../utils/direct/phone'
import type { RoomSourceEvents } from '../utils/roomSource'

// Which path a room plays on, with both paths played by the test.

const asked = vi.hoisted(() => [] as string[])
const links = vi.hoisted(() => [] as { options: DirectLinkOptions; sound: boolean; packets: number; closed: boolean }[])
const lines = vi.hoisted(() => ({ direct: { path: 'direct' }, liveKit: { path: 'livekit' } as object | null }))
vi.mock('../utils/direct/phone', () => ({
  LINK_LIMIT_MS: 8_000,
  createDirectLink: (options: DirectLinkOptions) => {
    const link = { options, sound: false, packets: 0, closed: false }
    links.push(link)
    return {
      arrived: async () => (link.sound ? { packets: ++link.packets, samples: link.packets * 960 } : { packets: link.packets, samples: link.packets * 960 }),
      soundBytes: async () => link.packets * 100, pictureBytes: async () => link.packets * 1000, talk: () => link.closed ? null : lines.direct, microphoneLevel: () => 0.25, tell: () => { asked.push('direct'); return true }, pictureChanged: vi.fn(), close: () => { link.closed = true }
    }
  }
}))
import { createHomeSource, DIRECT_FIRST_MS } from '../utils/direct/homeSource'
import { createTrust } from '../utils/direct/soundPath'
import { HomeOnlyError } from '../utils/direct/homeOnly'
import { isPictureSeen } from '../utils/pictureWindow'

const track = (id: string) => ({ kind: 'audio', id }) as unknown as MediaStreamTrack
vi.stubGlobal('MediaStream', class { })

const room = (liveKitNow = false, pictureOnly = false) => {
  const events = { track: vi.fn(), trackGone: vi.fn(), reconnecting: vi.fn(), reconnected: vi.fn(), lost: vi.fn(), switching: vi.fn(), nurserySays: vi.fn(), someoneLeft: vi.fn(), renamed: vi.fn(), controlSays: vi.fn(), moved: vi.fn() }
  const liveKit = { joined: 0, left: 0, sound: true, bytes: 0, fails: null as unknown, token: async (): Promise<unknown> => null, join: async (): Promise<unknown> => null, events: null as unknown as RoomSourceEvents }
  const playing = vi.fn()
  const closed = vi.fn()
  const grant = vi.fn()
  const check = vi.fn()
  const line = { open: false }
  const seen = { picture: (): boolean => isPictureSeen(null) }
  const off = vi.fn()
  let say: (message: { type: 'presence'; nursery: boolean; direct: boolean }) => void = () => undefined
  const sent: string[] = []
  const source = createHomeSource({
    nurseryId: 'maya', signal: { send: ({ type }) => { sent.push(type); return true }, listen: heard => { say = message => heard(message, ''); return () => { say = () => undefined } }, check, open: () => line.open },
    identity: vi.fn(), grant, trust: createTrust(), pictureWanted: () => seen.picture(), pictureOnly, liveKitNow, playing, closed, off,
    liveKit: async told => {
      if (liveKit.fails) throw liveKit.fails
      await liveKit.token()
      liveKit.events = told
      return {
        join: async () => { await liveKit.join(); liveKit.joined++; told.track({ kind: 'audio', mediaStreamTrack: track('livekit'), attach: vi.fn(), detach: vi.fn() }) },
        leave: () => { liveKit.left++ }, startAudio: async () => undefined, setPictureWanted: vi.fn(), tell: () => { asked.push('livekit'); return true },
        soundBytes: async () => (liveKit.sound ? liveKit.bytes += 100 : liveKit.bytes),
        pictureBytes: async () => (liveKit.sound ? liveKit.bytes += 100 : liveKit.bytes),
        talk: () => lines.liveKit as never
      }
    }
  }, events)
  const joining = source.join()
  joining.catch(() => undefined)
  return { source, events, liveKit, playing, closed, sent, joining, grant, check, off, line, seen, presence: (direct: boolean) => say({ type: 'presence', nursery: direct, direct }) }
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const directSound = () => {
  const link = links.at(-1)!
  link.options.track(track('direct'))
  link.sound = true
  return link
}
it('passes on what the iPad says of its camera, by either path', async () => {
  vi.useFakeTimers()
  const { events, liveKit, source } = room(true)
  await pass(500)
  links.at(-1)!.options.nurserySays!('camera')
  expect(events.nurserySays).toHaveBeenLastCalledWith('camera')
  liveKit.events.nurserySays('blocked')
  expect(events.nurserySays).toHaveBeenLastCalledWith('blocked')
  liveKit.events.renamed('Leo')
  expect(events.renamed).toHaveBeenCalledWith('Leo')
  source.leave()
})
it('asks the iPad on the path that plays, and hears it on either', async () => {
  vi.useFakeTimers()
  asked.length = 0
  const home = room(true)
  expect(home.source.tell!({ type: 'control', ask: 'state' })).toBe(false)
  await pass(500)
  home.source.tell!({ type: 'control', ask: 'state' })
  directSound()
  await pass(8_000)
  home.source.tell!({ type: 'control', ask: 'state' })
  expect(asked).toEqual(['livekit', 'direct'])
  links.at(-1)!.options.controlSays!('one')
  expect(home.events.controlSays).toHaveBeenLastCalledWith('one')
  home.source.leave()
})
it('says so when it goes another way without a break, and only then', async () => {
  vi.useFakeTimers()
  const home = room(true)
  const ways: boolean[] = []
  home.events.moved.mockImplementation(() => ways.push(home.source.direct!()))
  await pass(500)
  expect(ways).toEqual([])
  const link = directSound()
  await pass(8_000)
  expect(ways).toEqual([true])
  // With a break, `switching` and `reconnected` say it.
  link.sound = false
  await pass(8_000)
  expect(home.playing).toHaveBeenLastCalledWith('livekit')
  expect(home.events.reconnected).toHaveBeenCalled()
  expect(ways).toEqual([true])
  home.source.leave()
})
/** An iPad whose direct stream is there for `on` and gone for `off`, over and over. */
const comeAndGo = async (home: ReturnType<typeof room>, on: number, off: number, lasting: number) => {
  const opened = new Map<object, number>()
  /** `unused`: the longest that direct was there in all before it played again. */
  const found = { tokens: 0, links: 0, unused: 0 }
  const [tokens, before] = [home.liveKit.joined, links.length]
  let unused = 0
  for (let at = 0; at < lasting; at += 100) {
    const up = at % (on + off) >= off
    const link = links.at(-1)!
    if (!opened.has(link)) opened.set(link, at)
    const age = at - opened.get(link)!
    if (!link.closed) {
      link.sound = up && (link.packets > 0 || age >= 500)
      if (link.sound && !link.packets) link.options.track(track('direct'))
      if (!link.packets && age >= 8_000) { link.closed = true; link.options.ended('unreachable') }
    }
    await pass(100)
    if (home.playing.mock.lastCall?.[0] === 'direct') unused = 0
    else if (up) unused += 100
    found.unused = Math.max(found.unused, unused)
  }
  found.tokens = home.liveKit.joined - tokens
  found.links = links.length - before
  return found
}
const heard = (events: ReturnType<typeof room>['events']) => (events.track.mock.lastCall?.[0].mediaStreamTrack as { id?: string } | undefined)?.id

describe('a room that plays directly when it can', () => {
  let home: ReturnType<typeof room>
  beforeEach(() => { vi.useFakeTimers(); links.length = 0 })
  afterEach(() => { home.source.leave(); vi.useRealTimers() })

  it('is talked to on the path it plays on, and on none while there is none', async () => {
    home = room()
    expect(home.source.talk!()).toBeNull()
    directSound()
    await pass(1_000)
    expect(home.source.talk!()).toBe(lines.direct)
    home.source.leaveDirect!()
    await pass(3_000)
    expect(home.playing.mock.lastCall).toEqual(['livekit'])
    expect(home.source.talk!()).toBe(lines.liveKit)
    home.source.leave()
    expect(home.source.talk!()).toBeNull()
  })

  it('is not talked to through a LiveKit that is still being joined', async () => {
    home = room(true)
    let enter = (_: unknown): void => undefined
    home.liveKit.join = () => new Promise(resolve => { enter = resolve })
    await pass(1_000)
    expect(home.source.talk!()).toBeNull()
    enter(null)
    await pass(100)
    expect(home.source.talk!()).toBe(lines.liveKit)
  })

  it('moves to LiveKit for good when the page can’t play what comes directly, and not before its sound is here', async () => {
    home = room()
    const link = directSound()
    await pass(1_000)
    expect(home.source.direct!()).toBe(true)
    home.liveKit.sound = false
    expect(home.source.leaveDirect!()).toBe(true)
    await pass(20_000)
    expect(home.playing.mock.lastCall).toEqual(['direct'])
    expect(link.closed).toBe(false)
    expect(home.liveKit.joined).toBe(1)
    home.liveKit.sound = true
    await pass(1_000)
    expect(home.playing.mock.lastCall).toEqual(['livekit'])
    expect(heard(home.events)).toBe('livekit')
    expect(link.closed).toBe(true)
    await pass(60 * 60_000)
    expect(links).toHaveLength(1)
    expect(home.liveKit.left).toBe(0)
    expect(home.source.leaveDirect!()).toBe(false)
    // An hour, second by second, takes a busy machine a while.
  }, 30_000)

  it.each([['before LiveKit is there', false], ['with LiveKit joined, but still without sound', true]])('stays with what comes directly when the page can play it after all, %s', async (_, joins) => {
    home = room()
    const link = directSound()
    home.liveKit.sound = false
    let answer!: (token: unknown) => void
    if (!joins) home.liveKit.token = () => new Promise(resolve => { answer = resolve })
    await pass(10_000)
    expect(home.source.leaveDirect!()).toBe(true)
    await pass(1_000)
    expect(home.liveKit.joined).toBe(joins ? 1 : 0)
    home.source.stayDirect!()
    home.liveKit.sound = true
    answer?.(null)
    await pass(60_000)
    expect(home.playing.mock.lastCall).toEqual(['direct'])
    expect(link.closed).toBe(false)
    expect(home.liveKit.joined).toBe(joins ? 1 : 0)
    if (joins) expect(home.liveKit.left).toBe(1)
    // Asked again, it goes.
    expect(home.source.leaveDirect!()).toBe(true)
    home.liveKit.token = async () => null
    await pass(5_000)
    expect(home.playing.mock.lastCall).toEqual(['livekit'])
  })

  it('goes on directly where LiveKit can’t be reached', async () => {
    home = room()
    const link = directSound()
    await pass(1_000)
    home.liveKit.fails = new Error('no internet')
    home.source.leaveDirect!()
    await pass(120_000)
    expect(link.closed).toBe(false)
    expect(home.events.lost).not.toHaveBeenCalled()
    expect(home.playing.mock.lastCall).toEqual(['direct'])
  })

  it('plays directly without ever asking LiveKit', async () => {
    home = room()
    directSound()
    await pass(60_000)
    await home.joining
    expect(heard(home.events)).toBe('direct')
    expect(home.liveKit.joined).toBe(0)
    expect(home.sent).not.toContain('need-livekit')
    expect(home.playing.mock.calls).toEqual([['direct']])
  })

  it('uses LiveKit when direct brings nothing, at once if told to', async () => {
    home = room()
    await pass(DIRECT_FIRST_MS - 200)
    expect(home.liveKit.joined).toBe(0)
    await pass(400)
    expect(heard(home.events)).toBe('livekit')
    home.source.leave()
    home = room(true)
    await pass(200)
    expect(heard(home.events)).toBe('livekit')
    expect(home.playing).toHaveBeenLastCalledWith('livekit')
  })

  it('says Switching within about half a second, moves to LiveKit, and comes back once steady', async () => {
    home = room()
    const link = directSound()
    await pass(2_000)
    link.sound = false
    await pass(650)
    expect(home.events.switching).toHaveBeenCalledTimes(1)
    await pass(400)
    expect(heard(home.events)).toBe('livekit')
    expect(home.events.reconnected).toHaveBeenCalled()
    link.sound = true
    await pass(3_000)
    expect(heard(home.events)).toBe('livekit')
    await pass(3_500)
    expect(heard(home.events)).toBe('direct')
    await pass(1_500)
    expect(home.liveKit.left).toBe(1)
  })

  it('does not call it playing while LiveKit is there but brings no sound', async () => {
    home = room()
    const link = directSound()
    await pass(2_000)
    home.liveKit.sound = false
    link.sound = false
    await pass(3_000)
    expect(home.events.switching).toHaveBeenCalledTimes(1)
    expect(home.events.reconnected).not.toHaveBeenCalled()
  })

  it('keeps trying both when the internet and the Wi-Fi are gone, and plays whichever returns', async () => {
    home = room()
    const link = directSound()
    await pass(2_000)
    home.liveKit.fails = new TypeError('offline')
    link.sound = false
    await pass(10_000)
    expect(home.events.lost).not.toHaveBeenCalled()
    link.sound = true
    await pass(700)
    expect(home.events.reconnected).toHaveBeenCalled()
    expect(heard(home.events)).toBe('direct')
  })

  it('asks for LiveKit again when its token does not come, stays Switching, and joins once', async () => {
    const { forgetPatienceForTests, getMediaToken } = await vi.importActual<typeof import('../utils/monitorApi')>('../utils/monitorApi')
    forgetPatienceForTests()
    let asked = 0
    vi.stubGlobal('fetch', async () => {
      const seconds = [Infinity, 36][asked++] ?? 0
      await new Promise(resolve => { if (seconds !== Infinity) setTimeout(resolve, seconds * 1_000) })
      return { ok: true, status: 200, json: async () => ({ token: 't' }) }
    })
    onTestFinished(() => { vi.unstubAllGlobals(); vi.stubGlobal('MediaStream', class { }) })
    home = room()
    home.liveKit.token = () => getMediaToken({ deviceId: 'd', secret: 's' } as never)
    const link = directSound()
    await pass(2_000)
    link.sound = false
    await pass(1_000)
    expect(asked).toBe(1)
    await pass(16_000)
    expect(asked).toBe(2)
    expect(home.events.switching).toHaveBeenCalledTimes(1)
    expect(home.events.reconnected).not.toHaveBeenCalled()
    await pass(33_000)
    expect(asked).toBe(3)
    expect(heard(home.events)).toBe('livekit')
    expect(home.events.lost).not.toHaveBeenCalled()
    await pass(60_000)
    expect(asked).toBe(3)
    expect(home.liveKit).toMatchObject({ joined: 1, left: 0 })
  })

  it('has LiveKit ready while direct has only just come back, and leaves it once steady', async () => {
    home = room()
    const link = directSound()
    await pass(2_000)
    home.liveKit.fails = new TypeError('slow')
    link.sound = false
    await pass(700)
    link.sound = true
    await pass(300)
    home.liveKit.fails = null
    await pass(2_500)
    expect(home.liveKit).toMatchObject({ joined: 1, left: 0 })
    expect(heard(home.events)).toBe('direct')
    await pass(5_000)
    expect(home.liveKit.left).toBe(1)
  })

  it.each([[6_000, 2_000], [1_500, 1_500], [20_000, 3_000]])('stays in a silent LiveKit while direct comes for %i ms and goes for %i ms, instead of asking for tokens', async (on, off) => {
    home = room()
    home.liveKit.sound = false
    await comeAndGo(home, 30_000, 0, 30_000)
    expect((await comeAndGo(home, on, off, 30 * 60_000)).tokens).toBeLessThan(6)
    // Steady again, LiveKit is left, and direct is what plays.
    await comeAndGo(home, 10 * 60_000, 0, 10 * 60_000)
    expect(home.playing).toHaveBeenLastCalledWith('direct')
    expect(home.liveKit.left).toBe(home.liveKit.joined)
  }, 60_000)

  it.each([[30_000, 10_000], [3_000, 10_000]])('uses direct soon after each return while LiveKit is silent: there for %i ms, gone for %i ms', async (on, off) => {
    home = room()
    home.liveKit.sound = false
    await comeAndGo(home, 30_000, 0, 30_000)
    const { unused, tokens, links: tries } = await comeAndGo(home, on, off, 60 * 60_000)
    expect(unused).toBeLessThan(5_000)
    expect(tokens).toBeLessThan(6)
    // A few tries for each gap, not a stream of them.
    expect(tries).toBeLessThan(2 * 60 * 60_000 / (on + off))
  }, 60_000)

  it('stays with a LiveKit that works while direct comes and goes, and tries direct less and less', async () => {
    home = room()
    await comeAndGo(home, 30_000, 0, 30_000)
    const { tokens, links: tries } = await comeAndGo(home, 30_000, 10_000, 60 * 60_000)
    expect(tokens).toBeLessThan(6)
    expect(tries).toBeLessThan(20)
    expect(home.playing).toHaveBeenLastCalledWith('livekit')
  }, 60_000)

  it('tries direct again the moment the network returns, not after the wait', async () => {
    home = room()
    const link = directSound()
    await pass(2_000)
    home.liveKit.fails = new TypeError('offline')
    link.sound = false
    await pass(25_000)
    const before = links.length
    window.dispatchEvent(new Event('online'))
    expect(links).toHaveLength(before + 1)
    expect(link.closed).toBe(true)
    // One return of the network, however many signs of it.
    window.dispatchEvent(new Event('online'))
    expect(links).toHaveLength(before + 1)
    directSound()
    await pass(300)
    expect(home.events.reconnected).toHaveBeenCalled()
  })

  it('tries direct when LiveKit has moved to another network, and leaves a working direct stream alone', async () => {
    home = room(true)
    await pass(1_000)
    // Refused until the waits are long.
    for (let i = 0; i < 6; i++) { links.at(-1)!.options.ended('unreachable'); await pass(70_000) }
    links.at(-1)!.options.ended('unreachable')
    await pass(500)
    const before = links.length
    home.liveKit.events!.reconnected()
    expect(links).toHaveLength(before + 1)
    const link = directSound()
    await pass(10_000)
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
    await pass(1_000)
    expect(links.at(-1)).toBe(link)
    expect(link.closed).toBe(false)
  })

  it('soon stops trying direct while the phone is away from home', async () => {
    home = room(true)
    const until = Date.now() + 2 * 60 * 60_000
    while (Date.now() < until) {
      if (!links.at(-1)!.closed) { links.at(-1)!.options.ended('unreachable'); links.at(-1)!.closed = true }
      await pass(30_000)
    }
    expect(links.length).toBeLessThan(20)
    expect(home.liveKit.joined).toBe(1)
  }, 60_000)

  it('replaces a LiveKit connection that ended for good by itself, without starting over', async () => {
    home = room(true)
    await pass(60_000)
    home.liveKit.events!.lost()
    expect(home.events.reconnecting).toHaveBeenCalled()
    expect(home.events.reconnected).not.toHaveBeenCalled()
    await pass(3_000)
    expect(home.events.reconnected).toHaveBeenCalled()
    expect(home.liveKit.joined).toBe(2)
    expect(home.events.lost).not.toHaveBeenCalled()
    // One that is lost each time it is joined asks for fewer and fewer tokens.
    const until = Date.now() + 20 * 60_000
    while (Date.now() < until) { home.liveKit.events!.lost(); await pass(5_000) }
    expect(home.liveKit.joined).toBeLessThan(30)
  }, 60_000)

  it('plays direct at once when LiveKit is lost while direct already brings sound', async () => {
    home = room()
    const link = directSound()
    await pass(2_000)
    link.sound = false
    await pass(1_050)
    link.sound = true
    await pass(3_000)
    // Not trusted long enough to move by itself.
    expect(heard(home.events)).toBe('livekit')
    home.liveKit.fails = new TypeError('offline')
    home.liveKit.events.lost()
    expect(heard(home.events)).toBe('direct')
    expect(home.playing).toHaveBeenLastCalledWith('direct')
    expect(home.events.reconnecting).not.toHaveBeenCalled()
    await pass(5_000)
    expect(heard(home.events)).toBe('direct')
    expect(home.events.lost).not.toHaveBeenCalled()
  })

  it('checks its line to the service when direct stops, and tells how the grant fared', async () => {
    home = room()
    const link = directSound()
    expect(home.grant).toHaveBeenLastCalledWith(true)
    await pass(2_000)
    link.sound = false
    await pass(650)
    expect(home.check).toHaveBeenCalled()
    link.options.ended('grant')
    expect(home.grant).toHaveBeenLastCalledWith(false)
  })

  it('ends when our server says this phone may not watch', async () => {
    home = room()
    home.liveKit.fails = Object.assign(new Error('removed'), { status: 401 })
    links[0]!.options.ended('grant')
    await expect(home.joining).rejects.toThrow('removed')
    expect(home.closed).toHaveBeenCalledTimes(1)
  })

  it('stops trying direct once our server says it is off, and plays through LiveKit', async () => {
    home = room()
    links[0]!.options.ended('unreachable', Object.assign(new Error('off'), { status: 409 }))
    await home.joining
    expect(home.off).toHaveBeenCalledTimes(1)
    await pass(5 * 60_000)
    window.dispatchEvent(new Event('online'))
    await pass(5_000)
    expect(links).toHaveLength(1)
    expect(home.playing).toHaveBeenLastCalledWith('livekit')
  }, 30_000)

  it("doesn't wait for an iPad that can't stream directly, and tries it as soon as it can", async () => {
    home = room()
    home.presence(false)
    await pass(100)
    expect(home.liveKit.joined).toBe(1)
    links[0]!.options.ended('unreachable')
    await pass(20 * 60_000)
    links.at(-1)!.options.ended('unreachable')
    const before = links.length
    await pass(1_000)
    expect(links).toHaveLength(before)
    home.presence(true)
    expect(links).toHaveLength(before + 1)
    // The phone's own line to the service was gone, and is back.
    for (let tries = 0; tries < 6; tries++) {
      links.at(-1)!.options.ended('unreachable')
      await pass(3_000)
    }
    const waiting = links.length
    home.presence(true)
    expect(links).toHaveLength(waiting + 1)
  }, 30_000)

  it.each([[true, 4_000], [false, 30_000]])('with LiveKit unavailable, replaces a direct stream gone silent (service line open: %s) after %i ms', async (open, after) => {
    home = room()
    home.line.open = open
    directSound()
    await pass(2_000)
    home.liveKit.fails = new Error('down')
    links[0]!.sound = false
    await pass(after - 300)
    expect(links[0]!.closed).toBe(false)
    expect(links).toHaveLength(1)
    await pass(1_000)
    expect(links[0]!.closed).toBe(true)
    expect(links).toHaveLength(2)
    directSound()
    await pass(500)
    expect(home.events.reconnected).toHaveBeenCalled()
  })

  it("passes on the iPad's word about its microphone only while direct plays", async () => {
    home = room()
    expect(home.source.microphoneLevel!()).toBeNull()
    directSound()
    await pass(500)
    expect(home.source.microphoneLevel!()).toBe(0.25)
    links[0]!.sound = false
    await pass(3_000)
    expect(home.playing).toHaveBeenLastCalledWith('livekit')
    expect(home.source.microphoneLevel!()).toBeNull()
  })

  it('leaves both paths, and says nothing more, when left', async () => {
    home = room(true)
    const link = directSound()
    await pass(300)
    home.source.leave()
    home.events.track.mockClear()
    expect(link.closed).toBe(true)
    expect(home.liveKit.left).toBe(1)
    await pass(60_000)
    expect(links).toHaveLength(1)
    expect(home.events.track).not.toHaveBeenCalled()
    expect(home.events.lost).not.toHaveBeenCalled()
  })
})

describe("the iPhone app's picture, which sleeps whenever the app isn't open", () => {
  let home: ReturnType<typeof room>
  beforeEach(async () => {
    vi.useFakeTimers()
    links.length = 0
    home = room(false, true)
    directSound()
    await pass(2_000)
    expect(home.playing).toHaveBeenLastCalledWith('direct')
  })
  afterEach(() => { home.source.leave(); vi.useRealTimers(); vi.restoreAllMocks() })
  /** Frozen: the clock moves, and nothing runs. */
  const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms)
  const hide = (hidden: boolean) => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible')

  it('opens a new direct connection on return, without asking LiveKit', async () => {
    links.at(-1)!.sound = false
    sleep(60_000)
    await pass(200)
    expect(links).toHaveLength(2)
    expect(home.events.moved).toHaveBeenCalledOnce()
    directSound()
    await pass(5_000)
    expect(home.liveKit.joined).toBe(0)
    expect(home.events.switching).not.toHaveBeenCalled()
  })

  it('opens just one if the iPad had ended it meanwhile', async () => {
    const link = links.at(-1)!
    sleep(60_000)
    link.options.ended('ended')
    await pass(200)
    expect(links).toHaveLength(2)
    expect(home.events.moved).toHaveBeenCalledOnce()
    expect(home.liveKit.joined).toBe(0)
  })

  it('uses LiveKit if direct does not come back in a moment', async () => {
    links.at(-1)!.sound = false
    sleep(60_000)
    await pass(3_500)
    expect(home.liveKit.joined).toBe(0)
    await pass(1_500)
    expect(home.playing).toHaveBeenLastCalledWith('livekit')
  })

  it.each(['stops', 'is ended'])('uses LiveKit when the picture %s, but not while nobody sees it, and tries direct first after that', async how => {
    const stop = () => { how === 'stops' ? links.at(-1)!.sound = false : links.at(-1)!.options.ended('ended') }
    hide(true)
    stop()
    // Background sound keeps the app awake, and its page may go on.
    await pass(20_000)
    expect(home.liveKit.joined).toBe(0)
    const before = links.length
    hide(false)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(links).toHaveLength(before + 1)
    directSound()
    await pass(10_000)
    expect(home.liveKit.joined).toBe(0)
    expect(home.events.switching).not.toHaveBeenCalled()
    stop()
    await pass(6_000)
    expect(home.liveKit.joined).toBe(1)
  })

  it('joins no LiveKit for a picture nobody sees, though WebKit calls the page visible', async () => {
    home.seen.picture = () => false
    links.at(-1)!.options.ended('ended')
    await pass(20 * 60_000)
    expect(document.visibilityState).toBe('visible')
    expect(home.liveKit.joined).toBe(0)
  })

  it('leaves an iPad that cannot send them apart alone for half an hour', async () => {
    links.at(-1)!.options.ended('apart')
    await pass(10 * 60_000)
    window.dispatchEvent(new Event('online'))
    home.presence(true)
    await pass(10 * 60_000)
    expect(links).toHaveLength(1)
    expect(home.playing).toHaveBeenLastCalledWith('livekit')
  }, 30_000)
})

describe('a room of a family without LiveKit', () => {
  beforeEach(() => { vi.useFakeTimers(); links.length = 0 })
  let left: (() => void)[] = []
  afterEach(() => { for (const leave of left) leave(); left = []; vi.useRealTimers() })

  const homeOnly = (options: { at?: number | null; playedBefore?: boolean; nurseryOff?: () => boolean } = {}) => {
    const outOfReach = vi.fn()
    const ask = vi.fn(async (): Promise<never> => { throw new HomeOnlyError() })
    const events = { track: vi.fn(), trackGone: vi.fn(), reconnecting: vi.fn(), reconnected: vi.fn(), lost: vi.fn(), switching: vi.fn(), nurserySays: vi.fn(), someoneLeft: vi.fn(), renamed: vi.fn(), nursery: vi.fn(), outOfReach }
    const sent: string[] = []
    let hear: (message: never, sender: never) => void = () => undefined
    const source = createHomeSource({
      nurseryId: 'maya', signal: { send: ({ type }) => { sent.push(type); return true }, listen: heard => { hear = heard as never; return () => undefined }, open: () => true },
      identity: vi.fn(), grant: vi.fn(), trust: createTrust(), pictureWanted: () => true, liveKitNow: false, playing: vi.fn(), closed: vi.fn(), off: vi.fn(),
      homeOnlyAt: options.at === null ? undefined : options.at ?? performance.now(), playedBefore: options.playedBefore, nurseryOff: options.nurseryOff, liveKit: ask
    }, events)
    const joined = vi.fn()
    source.join().then(joined, () => undefined)
    left.push(source.leave)
    const presence = (nursery: boolean, direct = nursery) => hear({ type: 'presence', nursery, direct } as never, '' as never)
    return { source, events, ask, sent, joined, presence, outOfReach }
  }
  /** Each try of the phone ends like this. */
  const everyTry = async (why: Parameters<DirectLinkOptions['ended']>[0], lasting: number) => {
    const from = links.length
    for (let at = 0; at < lasting; at += 1_000) {
      await pass(1_000)
      const link = links.at(-1)
      if (link && !link.closed && !link.sound) { link.closed = true; link.options.ended(why) }
    }
    return links.length - from
  }

  it('plays, and never calls the iPad to LiveKit nor asks our server, all night', async () => {
    const { joined, ask, sent, source } = homeOnly()
    directSound()
    await pass(1_000)
    expect(joined).toHaveBeenCalled()
    await pass(30 * 60_000)
    expect(source.direct!()).toBe(true)
    expect(ask).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(source.leaveDirect!()).toBe(false)
  }, 60_000)

  it('says that it is not on the same Wi-Fi once the iPad is there and two tries came to nothing, and stops', async () => {
    const { outOfReach, presence, events } = homeOnly()
    presence(true)
    await everyTry('unreachable', 10_000)
    expect(outOfReach.mock.calls).toEqual([['away']])
    const tries = links.length
    await pass(60 * 60_000)
    expect(links).toHaveLength(tries)
    expect(events.reconnecting).not.toHaveBeenCalled()
  })

  it('says so too if it hears only then that the iPad is there', async () => {
    const { outOfReach, presence } = homeOnly()
    await everyTry('unreachable', 10_000)
    expect(outOfReach).not.toHaveBeenCalled()
    presence(true)
    expect(outOfReach.mock.calls).toEqual([['away']])
  })

  it('says that two phones are watching already', async () => {
    const { outOfReach, presence } = homeOnly()
    presence(true)
    await everyTry('full', 2_000)
    expect(outOfReach.mock.calls).toEqual([['full']])
  })

  it.each(['unanswered', 'ended', 'off', 'capture'] as const)('never blames the Wi-Fi when the iPad is why ("%s"), and lets the page say what is known of it', async why => {
    const { outOfReach, presence, joined } = homeOnly()
    presence(true)
    await everyTry(why as never, 20 * 60_000)
    expect(outOfReach).not.toHaveBeenCalled()
    expect(joined).toHaveBeenCalled()
  })

  it('waits for an iPad that is off, and plays once it is back', async () => {
    const { outOfReach, presence, joined, source } = homeOnly()
    presence(false)
    await everyTry('unanswered', 10 * 60_000)
    expect(joined).toHaveBeenCalled()
    expect(outOfReach).not.toHaveBeenCalled()
    presence(true)
    await pass(1_000)
    directSound()
    await pass(1_000)
    expect(source.direct!()).toBe(true)
  })

  it.each([['it played here', false], ['it played over an earlier connection', true]])('never calls a lost room out of reach when %s: it is being reconnected, for as long as it takes', async (_, playedBefore) => {
    const { outOfReach, presence, events, ask } = homeOnly({ playedBefore })
    presence(true)
    if (!playedBefore) {
      const link = directSound()
      await pass(3_000)
      link.sound = false
      await pass(2_000)
      expect(events.reconnecting).toHaveBeenCalledTimes(1)
      expect(events.switching).not.toHaveBeenCalled()
    }
    const tries = await everyTry('unreachable', 60 * 60_000)
    expect(outOfReach).not.toHaveBeenCalled()
    expect(events.lost).not.toHaveBeenCalled()
    // At least once a minute, and our server every quarter of an hour.
    expect(tries).toBeGreaterThanOrEqual(50)
    expect(ask.mock.calls.length).toBeLessThanOrEqual(5)
    expect(ask.mock.calls.length).toBeGreaterThanOrEqual(4)
    // The next try, a minute away at most.
    for (let second = 0; second < 61 && links.at(-1)!.closed; second++) await pass(1_000)
    directSound()
    await pass(6_000)
    if (!playedBefore) expect(events.reconnected).toHaveBeenCalledTimes(1)
  }, 60_000)

  it.each([[true], [false]])('a room that LiveKit played is lost, and never out of reach, once the family has lost LiveKit (sound came: %s)', async sounds => {
    const { outOfReach, presence, ask, source } = homeOnly({ at: null })
    presence(true)
    let over: { lost: () => void } | null = null
    let bytes = 0
    ask.mockImplementationOnce((async (events: { lost: () => void }) => {
      over = events
      return { join: async () => undefined, leave: vi.fn(), startAudio: vi.fn(), setPictureWanted: vi.fn(), soundBytes: async () => sounds ? bytes += 100 : 0 }
    }) as never)
    await everyTry('unreachable', 20_000)
    expect(source.direct!()).toBe(false)
    over!.lost()
    await everyTry('unreachable', 5 * 60_000)
    if (sounds) expect(outOfReach).not.toHaveBeenCalled()
    else expect(outOfReach.mock.calls).toEqual([['away']])
  }, 30_000)

  it.each([['the service', false], ['our list, where the service noticed nothing', true]])('a lost room whose iPad is off, as %s says, is no fault of this phone\'s connection', async (_, byList) => {
    let off = false
    const { presence, events, joined } = homeOnly({ nurseryOff: () => byList && off })
    presence(true)
    const link = directSound()
    await pass(3_000)
    link.sound = false
    await pass(2_000)
    expect(events.reconnecting).toHaveBeenCalledTimes(1)
    off = true
    if (!byList) presence(false)
    await everyTry('unanswered', 10 * 60_000)
    // Once, and not again at every try.
    expect(events.reconnected).toHaveBeenCalledTimes(1)
    expect(events.reconnecting).toHaveBeenCalledTimes(1)
    off = false
    presence(true)
    await pass(1_000)
    expect(events.reconnecting).toHaveBeenCalledTimes(2)
    // Tried at once, not at the end of a wait.
    expect(links.at(-1)!.closed).toBeFalsy()
    directSound()
    await pass(1_000)
    expect(events.reconnected).toHaveBeenCalledTimes(2)
    expect(joined).toHaveBeenCalledTimes(1)
  }, 30_000)

  it('asks our server at the shared moment when its iPad is off, and at once again when the room comes and goes', async () => {
    vi.setSystemTime(new Date('2027-01-01T20:07:12Z'))
    const { ask, presence } = homeOnly({ at: -Infinity })
    const asked: string[] = []
    ask.mockImplementation(async () => { asked.push(new Date().toISOString().slice(14, 19)); throw new HomeOnlyError() })
    presence(false)
    await everyTry('unanswered', 60 * 60_000)
    expect(asked.slice(1)).toEqual(['15:30', '30:30', '45:30', '00:30'])
    asked.length = 0
    // Six minutes after the last answer: nobody waits for the next quarter.
    window.dispatchEvent(new Event('online'))
    await pass(1_000)
    expect(asked).toHaveLength(1)
  }, 60_000)

  it('asks once whether that still holds when it was said at an earlier visit', async () => {
    const { ask } = homeOnly({ at: -Infinity })
    await everyTry('unreachable', 60_000)
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('moves to LiveKit when the family was approved meanwhile', async () => {
    const { ask, source } = homeOnly({ at: -Infinity })
    const join = vi.fn(async () => undefined)
    ask.mockResolvedValue({ join, leave: vi.fn(), startAudio: vi.fn(), setPictureWanted: vi.fn(), soundBytes: async () => 1 } as never)
    await everyTry('unreachable', 5_000)
    expect(join).toHaveBeenCalledTimes(1)
    expect(source.direct!()).toBe(false)
  })
})
