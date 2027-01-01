// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeContext } from './helpers/fakeSound'
import { createTalkSpeaker, GONE_MS, TAIL_MS } from '../utils/talk/talkSpeaker'
import { TALK_LIMIT_MS, TALK_PAUSE_MS, type TalkAnswer } from '../utils/talk/talkMessages'

const broken = {} as MediaStreamTrack
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('a parent’s voice on the iPad', () => {
  /** What phones are sent: the microphone, or the hiss. */
  let sent: string[]
  let muffleFails = false
  let speaker: ReturnType<typeof createTalkSpeaker>
  const ownSound = vi.fn()
  const changed = vi.fn()
  let microphone: MediaStreamTrack | null
  /** Settles the next time phones are given the microphone again, if that takes a while. */
  let givingBack: Promise<void> | null
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    vi.stubGlobal('AudioContext', FakeContext)
    vi.stubGlobal('MediaStream', class { constructor(readonly tracks: unknown[]) { if (tracks[0] === broken) throw new Error('no') } })
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, writable: true, value: null })
    FakeContext.all = []
    FakeContext.allowed = true
    sent = ['microphone']
    muffleFails = false
    FakeContext.microphone = 1e-4
    microphone = {} as MediaStreamTrack
    givingBack = null
    vi.clearAllMocks()
    speaker = createTalkSpeaker({
      muffle: async instead => {
        if (instead && muffleFails) throw new Error('no')
        if (!instead) await givingBack
        sent.push(!instead ? 'microphone' : (instead as unknown as { hiss: boolean }).hiss ? 'hiss' : 'silence')
      },
      microphone: () => microphone,
      ownSound, changed: state => { changed(state, sent.at(-1)) }
    })
  })
  afterEach(() => { speaker.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  const turn = (id: string) => {
    const said: TalkAnswer[] = []
    const over = vi.fn()
    return { id, said, over, say: (message: TalkAnswer) => { said.push(message) } }
  }
  /** To hear that the microphone works takes it a moment. */
  const begins = async (next: ReturnType<typeof turn>) => {
    const began = speaker.begin(next)
    await pass(100)
    return began
  }
  const speaking = async (id = 'a') => {
    const mine = turn(id)
    const got = { packets: 0, samples: null }
    let arrives = true
    const more = setInterval(() => { if (arrives) got.packets++ }, 20)
    const began = speaker.begin(mine)
    await pass(FakeContext.microphone ? 100 : 600)
    expect(await began).toBe(true)
    speaker.play(id, {} as MediaStreamTrack, async () => ({ ...got }))
    return { ...mine, stops: () => { arrives = false }, more }
  }
  const playing = () => FakeContext.all[0]?.playing.size ?? 0

  it('takes the microphone away from phones before the voice plays, and gives it back once the room is quiet', async () => {
    const mine = turn('a')
    expect(await begins(mine)).toBe(true)
    expect(sent.at(-1)).toBe('hiss')
    expect(playing()).toBe(0)
    speaker.play('a', {} as MediaStreamTrack, async () => null)
    expect(playing()).toBe(1)
    speaker.end('a')
    expect(playing()).toBe(0)
    expect(sent.at(-1)).toBe('hiss')
    await pass(TAIL_MS)
    expect(sent.at(-1)).toBe('microphone')
    expect(mine.over).toHaveBeenCalledOnce()
    // Once at each end: neither is news about the room.
    expect(ownSound).toHaveBeenCalledTimes(2)
    expect(FakeContext.all[0].state).toBe('suspended')
  })

  it('says that the voice is heard only while it really arrives, and repeats it', async () => {
    const mine = await speaking()
    await pass(3_000)
    expect(mine.said.filter(message => message.type === 'talk-heard' && message.heard).length).toBeGreaterThanOrEqual(3)
    mine.stops()
    await pass(1_500)
    expect(mine.said.at(-1)).toEqual({ type: 'talk-heard', id: 'a', heard: false })
  })

  it('lets one parent talk at a time', async () => {
    await speaking()
    const other = turn('b')
    expect(await speaker.begin(other)).toBe(false)
    expect(other.said).toEqual([{ type: 'talk-refused', id: 'b', why: 'busy' }])
    speaker.end('b')
    expect(playing()).toBe(1)
    speaker.end('a')
    // Also at once, while the room is still quietened for the first.
    expect(await begins(turn('b'))).toBe(true)
    await pass(TAIL_MS * 2)
    expect(sent.at(-1)).toBe('hiss')
  })

  it('leaves the microphone alone where the browser plays nothing before a tap, and works after one', async () => {
    FakeContext.allowed = false
    const mine = turn('a')
    const began = speaker.begin(mine)
    await pass(1_000)
    expect(await began).toBe(false)
    expect(mine.said[0]).toEqual({ type: 'talk-refused', id: 'a', why: 'tap' })
    expect(sent).toEqual(['microphone'])
    expect(speaker.isBusy()).toBe(false)
    FakeContext.allowed = true
    speaker.allow()
    await pass(1)
    expect(await begins(turn('b'))).toBe(true)
  })

  it('plays nothing if the microphone can’t be taken away', async () => {
    muffleFails = true
    const mine = turn('a')
    expect(await begins(mine)).toBe(false)
    expect(mine.said[0]).toEqual({ type: 'talk-refused', id: 'a', why: 'failed' })
    speaker.play('a', {} as MediaStreamTrack, async () => null)
    expect(playing()).toBe(0)
    await pass(TAIL_MS)
    expect(sent.at(-1)).toBe('microphone')
  })

  it.each([
    ['the phone is gone', async (mine: { stops: () => void }) => { mine.stops(); await pass(GONE_MS + 500) }],
    ['the button is stuck', async () => { await pass(TALK_LIMIT_MS + 500) }],
    ['a call takes the sound', async () => { FakeContext.all[0].state = 'interrupted'; await pass(500) }],
    ['monitoring is switched off', async () => { speaker.close() }]
  ])('gives the microphone back by itself when %s', async (_why, happens) => {
    const mine = await speaking()
    await pass(1_000)
    await happens(mine)
    await pass(TAIL_MS)
    expect(mine.over).toHaveBeenCalledOnce()
    expect(playing()).toBe(0)
    expect(sent.at(-1)).toBe('microphone')
    if (speaker.isBusy()) throw new Error('still busy')
  })

  it.each([
    ['dead', () => { FakeContext.microphone = 0 }],
    ['not there', () => { microphone = null }],
    ['not to be listened to', () => { microphone = broken }]
  ])('sends silence, and doesn’t say that the microphone works, when it is %s', async (_how, make) => {
    make()
    const mine = turn('a')
    const began = speaker.begin(mine)
    await pass(600)
    expect(await began).toBe(true)
    expect(sent).toEqual(['microphone', 'silence'])
    await pass(3_000)
    speaker.end('a')
    await pass(TAIL_MS)
    expect(changed.mock.calls.map(([state]) => state)).toEqual(['busy', 'ready'])
  })

  it('goes on listening to the microphone while somebody talks, and says when it dies and works again', async () => {
    await speaking()
    await pass(5_000)
    expect(speaker.state()).toBe('busy-alive')
    FakeContext.microphone = 0
    await pass(1_500)
    expect(speaker.state()).toBe('busy')
    // What phones are sent falls silent with it, for those that don't know the word.
    speaker.end('a')
    await speaking('b')
    expect(sent.at(-1)).toBe('silence')
    FakeContext.microphone = 1e-4
    await pass(500)
    expect(speaker.state()).toBe('busy-alive')
    expect(changed.mock.calls.map(([state]) => state)).toEqual(['busy', 'busy-alive', 'busy', 'busy-alive'])
  })

  it('doesn’t vouch for a microphone that died since the last talk', async () => {
    await speaking()
    speaker.end('a')
    await pass(3_000)
    FakeContext.microphone = 0
    changed.mockClear()
    void speaker.begin(turn('b'))
    await pass(600)
    expect(changed.mock.calls.map(([state]) => state)).toEqual(['busy'])
  })

  it('listens to the microphone that there is now', async () => {
    await speaking()
    const first = microphone
    microphone = null
    await pass(1_500)
    expect(speaker.state()).toBe('busy')
    microphone = {} as MediaStreamTrack
    await pass(1_000)
    expect(speaker.state()).toBe('busy-alive')
    const heard = FakeContext.all[0]!.createMediaStreamSource.mock.calls.map(([stream]) => (stream as { tracks: unknown[] }).tracks[0])
    expect(heard[0]).toBe(first)
    expect(heard.at(-1)).toBe(microphone)
  })

  it('is no longer sure of the microphone when its own sound has stopped', async () => {
    const mine = turn('a')
    await begins(mine)
    expect(speaker.state()).toBe('busy-alive')
    vi.spyOn(FakeContext.all[0]!, 'currentTime', 'get').mockReturnValue(1)
    await pass(1_500)
    expect(speaker.state()).toBe('busy')
  })

  it('isn’t ready before phones are sent the microphone again, and doesn’t vouch for it while that hangs', async () => {
    await speaking()
    let back = (): void => undefined
    givingBack = new Promise(resolve => { back = resolve })
    speaker.end('a')
    await pass(TAIL_MS + 500)
    expect(speaker.state()).toBe('busy-alive')
    await pass(10_000)
    expect(speaker.state()).toBe('busy')
    back()
    await pass(1)
    expect(speaker.state()).toBe('ready')
  })

  it('ends by the clock though the browser never takes the microphone away', async () => {
    const hangs = createTalkSpeaker({ muffle: instead => { sent.push(instead ? 'asked' : 'microphone'); return instead ? new Promise(() => undefined) : Promise.resolve() }, microphone: () => microphone, ownSound, changed })
    const mine = turn('a')
    void hangs.begin(mine)
    await pass(GONE_MS + 2_000)
    expect(mine.over).toHaveBeenCalledOnce()
    expect(sent).toEqual(['microphone', 'asked', 'microphone'])
    expect(hangs.state()).toBe('ready')
    hangs.close()
  })

  it('says that the room can’t be heard from before the microphone is taken away until it is back', async () => {
    await speaking()
    speaker.end('a')
    expect(speaker.state()).toBe('busy-alive')
    await pass(TAIL_MS)
    expect(changed.mock.calls).toEqual([['busy', 'microphone'], ['busy-alive', 'microphone'], ['ready', 'microphone']])
    expect(sent).toEqual(['microphone', 'hiss', 'microphone'])
  })

  it('lets the room be heard for a while after somebody talked for as long as one may', async () => {
    const first = await speaking()
    await pass(TALK_LIMIT_MS + 1_000)
    expect(first.said).toContainEqual({ type: 'talk-refused', id: 'a', why: 'pause' })
    expect(changed.mock.calls.map(([state]) => state)).toEqual(['busy', 'busy-alive', 'pause'])
    expect(sent.at(-1)).toBe('microphone')
    const early = turn('b')
    expect(await speaker.begin(early)).toBe(false)
    expect(early.said).toEqual([{ type: 'talk-refused', id: 'b', why: 'pause' }])
    await pass(TALK_PAUSE_MS)
    expect(speaker.state()).toBe('ready')
    await speaking('c')
  })

  it('ends by the clock though the browser no longer says what arrives', async () => {
    const silent = turn('a')
    await begins(silent)
    speaker.play('a', {} as MediaStreamTrack, () => new Promise(() => undefined))
    await pass(GONE_MS + 1_000)
    expect(silent.over).toHaveBeenCalledOnce()
    await pass(10_000)
    // And the longest talk, with one that answers only now and then.
    const long = turn('b')
    await begins(long)
    let asked = 0
    speaker.play('b', {} as MediaStreamTrack, () => ++asked % 8 ? new Promise(() => undefined) : Promise.resolve({ packets: asked, samples: null }))
    await pass(TALK_LIMIT_MS - 1_000)
    expect(long.over).not.toHaveBeenCalled()
    await pass(2_000)
    expect(long.over).toHaveBeenCalledOnce()
    expect(speaker.state()).not.toBe('ready')
  })

  it('doesn’t start the limit over when the button is let go for a moment', async () => {
    await speaking()
    await pass(40_000)
    speaker.end('a')
    await pass(1_000)
    await speaking('b')
    await pass(21_000)
    expect(speaker.state()).toBe('pause')
  })

  it('starts the limit over once the room was heard', async () => {
    await speaking()
    await pass(40_000)
    speaker.end('a')
    await pass(3_000)
    await speaking('b')
    await pass(21_000)
    expect(speaker.state()).toBe('busy-alive')
  })

  it('stays silent if it was ended while the browser still started its sound', async () => {
    const mine = turn('a')
    const began = speaker.begin(mine)
    speaker.end('a')
    expect(await began).toBe(false)
    speaker.play('a', {} as MediaStreamTrack, async () => null)
    await pass(TAIL_MS)
    expect(playing()).toBe(0)
    expect(sent.at(-1)).toBe('microphone')
  })
})
