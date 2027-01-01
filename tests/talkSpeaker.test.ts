// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeContext } from './helpers/fakeSound'
import { createTalkSpeaker, GONE_MS, TAIL_MS } from '../utils/talk/talkSpeaker'
import { TALK_LIMIT_MS, TALK_PAUSE_MS, type TalkAnswer } from '../utils/talk/talkMessages'

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('a parent’s voice on the iPad', () => {
  /** What phones are sent: the microphone, or the hiss. */
  let sent: string[]
  let muffleFails = false
  let speaker: ReturnType<typeof createTalkSpeaker>
  const ownSound = vi.fn()
  const changed = vi.fn()
  let alive: boolean | Error
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    vi.stubGlobal('AudioContext', FakeContext)
    vi.stubGlobal('MediaStream', class {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, writable: true, value: null })
    FakeContext.all = []
    FakeContext.allowed = true
    sent = ['microphone']
    muffleFails = false
    alive = true
    vi.clearAllMocks()
    speaker = createTalkSpeaker({
      muffle: async instead => {
        if (instead && muffleFails) throw new Error('no')
        sent.push(!instead ? 'microphone' : (instead as unknown as { hiss: boolean }).hiss ? 'hiss' : 'silence')
      },
      alive: async () => { if (alive instanceof Error) throw alive; return alive },
      ownSound, changed: state => { changed(state, sent.at(-1)) }
    })
  })
  afterEach(() => { speaker.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  const turn = (id: string) => {
    const said: TalkAnswer[] = []
    const over = vi.fn()
    return { id, said, over, say: (message: TalkAnswer) => { said.push(message) } }
  }
  const speaking = async (id = 'a') => {
    const mine = turn(id)
    const got = { packets: 0, samples: null }
    let arrives = true
    const more = setInterval(() => { if (arrives) got.packets++ }, 20)
    expect(await speaker.begin(mine)).toBe(true)
    speaker.play(id, {} as MediaStreamTrack, async () => ({ ...got }))
    return { ...mine, stops: () => { arrives = false }, more }
  }
  const playing = () => FakeContext.all[0]?.playing.size ?? 0

  it('takes the microphone away from phones before the voice plays, and gives it back once the room is quiet', async () => {
    const mine = turn('a')
    expect(await speaker.begin(mine)).toBe(true)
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
    expect(await speaker.begin(turn('b'))).toBe(true)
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
    expect(await speaker.begin(turn('b'))).toBe(true)
  })

  it('plays nothing if the microphone can’t be taken away', async () => {
    muffleFails = true
    const mine = turn('a')
    expect(await speaker.begin(mine)).toBe(false)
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

  it.each([['dead', false], ['not to be told', new Error('no')]] as const)('sends silence, never the hiss, in place of a microphone that is %s', async (_how, is) => {
    alive = is
    await speaking()
    await pass(1_000)
    speaker.end('a')
    // Nor for the next one, before phones are sent the microphone again.
    alive = true
    await speaking('b')
    speaker.end('b')
    await pass(TAIL_MS)
    expect(sent).toEqual(['microphone', 'silence', 'silence', 'microphone'])
    await speaking('c')
    expect(sent.at(-1)).toBe('hiss')
  })

  it('says that the room can’t be heard from before the microphone is taken away until it is back', async () => {
    await speaking()
    speaker.end('a')
    expect(speaker.state()).toBe('busy')
    await pass(TAIL_MS)
    expect(changed.mock.calls).toEqual([['busy', 'microphone'], ['ready', 'microphone']])
    expect(sent).toEqual(['microphone', 'hiss', 'microphone'])
  })

  it('lets the room be heard for a while after somebody talked for as long as one may', async () => {
    const first = await speaking()
    await pass(TALK_LIMIT_MS + 1_000)
    expect(first.said).toContainEqual({ type: 'talk-refused', id: 'a', why: 'pause' })
    expect(changed.mock.calls.map(([state]) => state)).toEqual(['busy', 'pause'])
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
    await speaker.begin(silent)
    speaker.play('a', {} as MediaStreamTrack, () => new Promise(() => undefined))
    await pass(GONE_MS + 1_000)
    expect(silent.over).toHaveBeenCalledOnce()
    await pass(10_000)
    // And the longest talk, with one that answers only now and then.
    const long = turn('b')
    await speaker.begin(long)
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
    expect(speaker.state()).toBe('busy')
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
