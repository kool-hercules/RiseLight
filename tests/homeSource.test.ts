// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DirectLinkOptions } from '../utils/direct/phone'
import type { RoomSourceEvents } from '../utils/roomSource'

// Which path a room plays on, with both paths played by the test.

const links = vi.hoisted(() => [] as { options: DirectLinkOptions; sound: boolean; packets: number; closed: boolean }[])
vi.mock('../utils/direct/phone', () => ({
  LINK_LIMIT_MS: 8_000,
  createDirectLink: (options: DirectLinkOptions) => {
    const link = { options, sound: false, packets: 0, closed: false }
    links.push(link)
    return {
      arrived: async () => (link.sound ? { packets: ++link.packets, samples: link.packets * 960 } : { packets: link.packets, samples: link.packets * 960 }),
      soundBytes: async () => link.packets * 100, pictureBytes: async () => link.packets * 1000, microphoneLevel: () => 0.25, pictureChanged: vi.fn(), close: () => { link.closed = true }
    }
  }
}))
import { createHomeSource, DIRECT_FIRST_MS } from '../utils/direct/homeSource'
import { createTrust } from '../utils/direct/soundPath'

const track = (id: string) => ({ kind: 'audio', id }) as unknown as MediaStreamTrack
vi.stubGlobal('MediaStream', class { })

const room = (liveKitNow = false, pictureOnly = false) => {
  const events = { track: vi.fn(), trackGone: vi.fn(), reconnecting: vi.fn(), reconnected: vi.fn(), lost: vi.fn(), switching: vi.fn(), nurserySays: vi.fn(), someoneLeft: vi.fn(), renamed: vi.fn() }
  const liveKit = { asked: 0, joined: 0, left: 0, sound: true, bytes: 0, fails: null as unknown, hangs: false, events: null as unknown as RoomSourceEvents }
  const playing = vi.fn()
  const closed = vi.fn()
  const grant = vi.fn()
  const check = vi.fn()
  const line = { open: false }
  const off = vi.fn()
  let say: (message: { type: 'presence'; nursery: boolean; direct: boolean }) => void = () => undefined
  const sent: string[] = []
  const source = createHomeSource({
    nurseryId: 'maya', signal: { send: ({ type }) => { sent.push(type); return true }, listen: heard => { say = message => heard(message, ''); return () => { say = () => undefined } }, check, open: () => line.open },
    identity: vi.fn(), grant, trust: createTrust(), pictureWanted: () => true, pictureOnly, liveKitNow, playing, closed, off,
    liveKit: async told => {
      liveKit.asked++
      if (liveKit.fails) throw liveKit.fails
      if (liveKit.hangs) await new Promise(() => undefined)
      liveKit.events = told
      return {
        join: async () => { liveKit.joined++; told.track({ kind: 'audio', mediaStreamTrack: track('livekit'), attach: vi.fn(), detach: vi.fn() }) },
        leave: () => { liveKit.left++ }, startAudio: async () => undefined, setPictureWanted: vi.fn(),
        soundBytes: async () => (liveKit.sound ? liveKit.bytes += 100 : liveKit.bytes),
        pictureBytes: async () => (liveKit.sound ? liveKit.bytes += 100 : liveKit.bytes)
      }
    }
  }, events)
  const joining = source.join()
  joining.catch(() => undefined)
  return { source, events, liveKit, playing, closed, sent, joining, grant, check, off, line, presence: (direct: boolean) => say({ type: 'presence', nursery: direct, direct }) }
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

  describe('while no token can be had', () => {
    const minute = 60_000
    const down = () => { home.liveKit.fails = new TypeError('down') }
    /** Direct there for, gone for, and the most requests in 20 minutes. Without a limit: 800, 600, 600, 260, 180 and 70. */
    const patterns = [[1_500, 1_500, 125], [3_000, 3_000, 430], [6_000, 2_000, 340], [20_000, 3_000, 170], [30_000, 10_000, 140], [90_000, 30_000, 70]] as const

    it.each(patterns)('asks less often while direct comes and goes: there for %s ms, gone for %s ms', async (on, off, most) => {
      home = room()
      directSound()
      await pass(2_000)
      down()
      await comeAndGo(home, on, off, 20 * minute)
      expect(home.liveKit.asked).toBeLessThanOrEqual(most)
      expect(home.events.lost).not.toHaveBeenCalled()
    }, 60_000)

    /** Until LiveKit plays, from the moment direct is gone for good. */
    const silence = async (link: { sound: boolean }, downFor = 0) => {
      const from = performance.now()
      link.sound = false
      if (!downFor) home.liveKit.fails = null
      while (!(home.playing.mock.lastCall?.[0] === 'livekit' && home.liveKit.joined > home.liveKit.left) && performance.now() - from < minute) {
        await pass(100)
        if (performance.now() - from >= downFor) home.liveKit.fails = null
      }
      return performance.now() - from
    }

    it.each([1, 2, 4, 12])('goes to LiveKit at once when direct really breaks, after it stopped %s times in an outage', async stops => {
      for (const outage of [10, 70, 200]) for (const back of [3, 8, 40, 150]) for (const downFor of [0, 2_000]) {
        links.length = 0
        home = room()
        let link = directSound()
        await pass(10_000)
        down()
        for (let stop = 1; stop <= stops; stop++) {
          link.sound = false
          await pass(outage * 1_000)
          window.dispatchEvent(new Event('online'))
          await pass(300)
          link = directSound()
          await pass(back * 1_000)
        }
        expect(await silence(link, downFor)).toBeLessThanOrEqual(downFor ? 4_000 : 1_000)
        home.source.leave()
      }
      home = room()
    }, 60_000)

    it.each([[0, 1_000], [2_000, 4_000]])('and after an hour of coming and going, also if tokens fail for another %s ms', async (downFor, most) => {
      home = room()
      directSound()
      await pass(2_000)
      down()
      await comeAndGo(home, 6_000, 2_000, 60 * minute)
      expect(await silence(links.at(-1)!, downFor)).toBeLessThanOrEqual(most)
    }, 60_000)

    it('does not wait for a request from before the break that nobody answers', async () => {
      home = room()
      let link = directSound()
      await pass(10_000)
      home.liveKit.hangs = true
      link.sound = false
      await pass(5_000)
      window.dispatchEvent(new Event('online'))
      await pass(300)
      link = directSound()
      await pass(20_000)
      expect(home.liveKit.asked).toBe(1)
      home.liveKit.hangs = false
      expect(await silence(link)).toBeLessThanOrEqual(1_000)
      expect(home.liveKit.asked).toBe(2)
    })

    it('nor when something hints every few seconds that the network is back', async () => {
      home = room()
      const link = directSound()
      await pass(2_000)
      down()
      link.sound = false
      for (let at = 0; at < 20 * minute; at += 3_000) {
        window.dispatchEvent(new Event('online'))
        await pass(3_000)
      }
      expect(home.liveKit.asked).toBeLessThanOrEqual(125)
    }, 60_000)

    it('still asks at once when direct first stops, and soon again when the network returns after a long time', async () => {
      home = room()
      const link = directSound()
      await pass(2_000)
      down()
      link.sound = false
      await pass(700)
      expect(home.liveKit.asked).toBe(1)
      await pass(15 * minute)
      const asked = home.liveKit.asked
      await pass(5_000)
      window.dispatchEvent(new Event('online'))
      await pass(4_000)
      // At once, and again after one and two seconds: a network often needs a moment.
      expect(home.liveKit.asked - asked).toBeGreaterThanOrEqual(3)
      home.liveKit.fails = null
      await pass(5_000)
      expect(heard(home.events)).toBe('livekit')
    }, 60_000)

    it('asks at once again when direct stops hours later, once LiveKit has worked in between', async () => {
      home = room()
      let link = directSound()
      await pass(2_000)
      down()
      link.sound = false
      await pass(3 * minute)
      home.liveKit.fails = null
      await pass(2 * minute)
      expect(heard(home.events)).toBe('livekit')
      const back = async () => {
        window.dispatchEvent(new Event('online'))
        await pass(100)
        return directSound()
      }
      link = await back()
      await pass(10 * minute)
      expect(heard(home.events)).toBe('direct')
      for (const _ of [1, 2]) {
        const asked = home.liveKit.asked
        link.sound = false
        await pass(700)
        expect(home.liveKit.asked).toBe(asked + 1)
        await pass(3_000)
        expect(heard(home.events)).toBe('livekit')
        link = await back()
        await pass(5 * minute)
        expect(heard(home.events)).toBe('direct')
      }
    }, 60_000)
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
