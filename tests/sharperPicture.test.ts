// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { middleBrightness } from '../utils/direct/brightness'
import { showsDetail } from '../utils/direct/shownSize'
import { createSharperPicture, DETAIL_HOLDS_MS, healthOf, isSoundLost, STEPS, TICK_MS, type ShownPicture, type StepName } from '../utils/direct/sharperPicture'

// What a nursery iPad sends a phone at home, by the size it is shown at, the light in the room and the connection.

const phone = (id = 'one', mimeType = 'video/H264') => {
  const stats = { video: { type: 'outbound-rtp', kind: 'video', framesEncoded: 0, qualityLimitationReason: 'none' }, pair: { type: 'candidate-pair', nominated: true, state: 'succeeded', availableOutgoingBitrate: 9e6, currentRoundTripTime: 0.01 }, sound: { type: 'remote-inbound-rtp', kind: 'audio', fractionLost: 0 } }
  const set: { maxBitrate?: number; keeps?: string } = {}
  const shape = vi.fn(async () => undefined)
  const own = {
    id, detail: false, moves: true, stats, set, shape,
    copy: { track: {} as MediaStreamTrack, giveBack: () => undefined, shape },
    sender: {
      getParameters: () => ({ encodings: [{}], codecs: [{ mimeType }] }),
      setParameters: async (given: any) => { set.maxBitrate = given.encodings[0].maxBitrate; set.keeps = given.degradationPreference }
    } as unknown as RTCRtpSender,
    peer: { getStats: async () => { if (own.moves) stats.video.framesEncoded++; return new Map(Object.entries(stats)) as unknown as RTCStatsReport } }
  }
  return own
}
/** The camera's last shape and the encoder's last settings, as one of the steps. */
const stepOf = ({ set, shape }: ReturnType<typeof phone>): StepName | undefined => {
  const last = shape.mock.lastCall as unknown as [object] | undefined
  if (!set.maxBitrate) return 'before'
  return (Object.keys(STEPS) as StepName[]).find(name => STEPS[name].maxBitrate === set.maxBitrate && STEPS[name].keeps === set.keeps && (last?.[0] ?? STEPS.usual.shape) === STEPS[name].shape)
}

describe('how sharp a picture is sent', () => {
  let phones: ReturnType<typeof phone>[]
  let on: boolean
  let light: number | null
  let own: ReturnType<typeof createSharperPicture>
  const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000)
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] })
    ;[phones, on, light] = [[phone()], true, 110]
    own = createSharperPicture({ on: () => on, shown: () => phones as unknown as ShownPicture[], brightness: async () => light })
  })
  afterEach(() => {
    own.stop()
    vi.useRealTimers()
  })

  it('touches nothing where it is off', async () => {
    on = false
    phones[0].detail = true
    light = 5
    await seconds(120)
    expect(phones[0].set).toEqual({})
    expect(phones[0].shape).not.toHaveBeenCalled()
  })

  it('goes back to what it was when it is switched off', async () => {
    phones[0].detail = true
    await seconds(4)
    on = false
    await seconds(4)
    expect(stepOf(phones[0])).toBe('before')
  })

  it('leaves the camera alone for a phone that shows the picture at its usual size', async () => {
    await seconds(60)
    expect(stepOf(phones[0])).toBe('usual')
    expect(phones[0].shape).not.toHaveBeenCalled()
  })

  it('is sharp while a phone shows it large, and not at once usual again', async () => {
    phones[0].detail = true
    await seconds(TICK_MS / 1_000)
    expect(stepOf(phones[0])).toBe('sharp')
    phones[0].detail = false
    await seconds(DETAIL_HOLDS_MS / 1_000 - 4)
    expect(stepOf(phones[0])).toBe('sharp')
    await seconds(8)
    expect(stepOf(phones[0])).toBe('usual')
    expect(phones[0].shape).toHaveBeenCalledTimes(2)
  })

  it('is never sharp for two phones, or where the iPad’s processor would have to encode it', async () => {
    phones = [phone('one'), phone('two')]
    for (const each of phones) each.detail = true
    await seconds(10)
    expect(phones.map(stepOf)).toEqual(['usual', 'usual'])
    phones = [phone('three', 'video/VP8')]
    phones[0].detail = true
    await seconds(10)
    expect(stepOf(phones[0])).toBe('usual')
  })

  describe('in the dark', () => {
    it('slows the camera down after half a minute, stays so while that helps, and ends with the light', async () => {
      light = 20
      await seconds(28)
      expect(stepOf(phones[0])).toBe('usual')
      await seconds(4)
      expect(stepOf(phones[0])).toBe('dark')
      light = 33
      phones[0].detail = true
      await seconds(600)
      expect(stepOf(phones[0])).toBe('dark')
      light = 120
      await seconds(24)
      expect(stepOf(phones[0])).toBe('sharp')
    })

    it('goes back, and leaves it for half an hour, where slower isn’t lighter', async () => {
      light = 20
      await seconds(32)
      expect(stepOf(phones[0])).toBe('dark')
      await seconds(22)
      expect(stepOf(phones[0])).toBe('usual')
      await seconds(25 * 60)
      expect(phones[0].shape).toHaveBeenCalledTimes(2)
      await seconds(10 * 60)
      expect(phones[0].shape).toHaveBeenCalledTimes(4)
    })

    it('takes pitch black for no proof', async () => {
      light = 0
      await seconds(60)
      expect(stepOf(phones[0])).toBe('usual')
    })

    it('doesn’t slow it down for two phones, but asks again for the one that stays', async () => {
      phones = [phone('one'), phone('two')]
      light = 20
      await seconds(120)
      expect(phones.map(stepOf)).toEqual(['usual', 'usual'])
      phones = [phones[0]]
      await seconds(12)
      light = 33
      expect(stepOf(phones[0])).toBe('dark')
      await seconds(30)
      phones = [phones[0], phone('three')]
      await seconds(4)
      phones[0].shape.mockClear()
      phones = [phones[0]]
      await seconds(4)
      expect(phones[0].shape).toHaveBeenCalledExactlyOnceWith(STEPS.dark.shape)
    })

    it('knows nothing where no frame comes', async () => {
      light = null
      await seconds(120)
      expect(stepOf(phones[0])).toBe('usual')
    })
  })

  describe('gives way', () => {
    it('to a poor connection, for longer each time, but not in its first seconds', async () => {
      const [one] = phones
      one.detail = true
      one.stats.pair.availableOutgoingBitrate = 300_000
      await seconds(10)
      expect(stepOf(one)).toBe('sharp')
      await seconds(10)
      expect(stepOf(one)).toBe('before')
      one.stats.pair.availableOutgoingBitrate = 9e6
      await seconds(280)
      expect(stepOf(one)).toBe('before')
      await seconds(20)
      expect(stepOf(one)).toBe('sharp')
      one.stats.sound.fractionLost = 0.2
      await seconds(20)
      one.stats.sound.fractionLost = 0
      await seconds(9 * 60)
      expect(stepOf(one)).toBe('before')
      await seconds(60)
      expect(stepOf(one)).toBe('sharp')
    })

    it('for good, before the phone calls it frozen, when no frame comes at the new size', async () => {
      const [one] = phones
      one.detail = true
      await seconds(2)
      one.moves = false
      await seconds(5)
      one.moves = true
      await seconds(3_600)
      expect(stepOf(one)).toBe('before')
    })

    it('for good when the camera refuses', async () => {
      const [one] = phones
      one.detail = true
      one.shape.mockRejectedValueOnce(new Error('no') as never)
      await seconds(60)
      expect(stepOf(one)).toBe('before')
    })
  })

  it('sets the camera back for a phone that hides the picture', async () => {
    const [one] = phones
    one.detail = true
    await seconds(4)
    phones = []
    await seconds(2)
    expect(one.shape).toHaveBeenLastCalledWith(STEPS.before.shape)
    expect(stepOf(one)).toBe('before')
  })

  it('remembers what a phone couldn’t take while the picture is hidden', async () => {
    const [one] = phones
    one.detail = true
    one.shape.mockRejectedValueOnce(new Error('no') as never)
    await seconds(6)
    phones = []
    await seconds(4)
    phones = [one]
    await seconds(60)
    expect(stepOf(one)).toBe('before')
  })

  it('takes an overworked iPad for a reason too, and one moment of trouble for none', () => {
    const { stats } = phone()
    expect(healthOf(Object.values(stats)).poor).toBe(false)
    expect(healthOf([{ ...stats.video, qualityLimitationReason: 'cpu' }]).poor).toBe(true)
    expect(isSoundLost([{ ...stats.sound, fractionLost: 0.1 }])).toBe(true)
    expect(healthOf([{ ...stats.pair, currentRoundTripTime: 0.5 }]).poor).toBe(true)
    // Said of the best it can do, not of a poor line.
    expect(healthOf([{ ...stats.video, qualityLimitationReason: 'bandwidth' }]).poor).toBe(false)
    expect(healthOf([{ type: 'candidate-pair', nominated: true, state: 'succeeded' }]).poor).toBe(false)
  })
})

describe('what it goes by', () => {
  it('leaves a lamp and black corners out of how bright a room is', () => {
    const pixels = [...Array(5).fill(0), ...Array(90).fill(30), ...Array(5).fill(255)].flatMap(grey => [grey, grey, grey, 255])
    expect(middleBrightness(pixels)).toBeCloseTo(30)
  })

  it('counts the pixels on the screen, and none while nobody looks', () => {
    const video = document.createElement('video')
    const shown = (width: number, height: number, density: number) => {
      video.getBoundingClientRect = () => ({ width, height }) as DOMRect
      vi.stubGlobal('devicePixelRatio', density)
      return showsDetail(video)
    }
    // An iPhone held upright, on its side, and one of two pictures side by side.
    expect(shown(393, 221, 3)).toBe(false)
    expect(shown(699, 393, 3)).toBe(true)
    expect(shown(426, 240, 3)).toBe(false)
    video.dataset.unseen = 'true'
    expect(shown(699, 393, 3)).toBe(false)
    expect(showsDetail(null)).toBe(false)
    vi.unstubAllGlobals()
  })
})
