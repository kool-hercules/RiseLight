// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeContext } from './helpers/fakeSound'
import { createTalkSpeaker, GONE_MS, TAIL_MS } from '../utils/talk/talkSpeaker'
import { TALK_LIMIT_MS, type TalkAnswer } from '../utils/talk/talkMessages'

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('a parent’s voice on the iPad', () => {
  /** What phones are sent: the microphone, or the hiss. */
  let sent: string[]
  let muffleFails = false
  let speaker: ReturnType<typeof createTalkSpeaker>
  const ownSound = vi.fn()
  const busy = vi.fn()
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
    vi.clearAllMocks()
    speaker = createTalkSpeaker({
      muffle: async hiss => { if (hiss && muffleFails) throw new Error('no'); sent.push(hiss ? 'hiss' : 'microphone') },
      ownSound, busy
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
    expect(busy).toHaveBeenLastCalledWith(false)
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
