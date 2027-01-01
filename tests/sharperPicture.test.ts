// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { middleBrightness } from '../utils/direct/brightness'
import { showsDetail } from '../utils/direct/shownSize'
import { createSharperPicture, CAMERA_REST_MS, DETAIL_HOLDS_MS, FORGIVEN_MS, healthOf, PROOF_LASTS_MS, soundOf, STEADY_MS, STEPS, type Listener, type ShownPicture, type StepName } from '../utils/direct/sharperPicture'

// What a nursery iPad sends a phone at home, by the size it is shown at, the light in the room and the connection.

const phone = (id = 'one', mimeType = 'video/H264', device = id) => {
  const stats = {
    camera: { type: 'media-source', kind: 'video', frames: 0 }, video: { type: 'outbound-rtp', kind: 'video', framesEncoded: 0, qualityLimitationReason: 'none' },
    pair: { type: 'candidate-pair', nominated: true, state: 'succeeded', availableOutgoingBitrate: 9e6, currentRoundTripTime: 0.01 },
    sound: { type: 'remote-inbound-rtp', kind: 'audio', fractionLost: 0, roundTripTime: 0.01, jitter: 0.005, timestamp: 0 }
  }
  const set: { maxBitrate?: number; keeps?: string } = {}
  const shape = vi.fn(async () => undefined)
  const reopen = vi.fn(async () => undefined)
  const own = {
    id, device, detail: false, others: 0, films: true, encodes: true, stats, set, shape, reopen,
    copy: { track: Object.assign(new EventTarget(), { muted: false }) as { muted: boolean } & MediaStreamTrack, giveBack: () => undefined, shape, reopen, others: () => own.others },
    sender: {
      getParameters: () => ({ encodings: [{}], codecs: [{ mimeType }] }),
      setParameters: async (given: any) => { set.maxBitrate = given.encodings[0].maxBitrate; set.keeps = given.degradationPreference }
    } as unknown as RTCRtpSender,
    peer: { getStats: async () => {
      if (own.films) stats.camera.frames++
      // The phone reports every 5 seconds.
      stats.sound.timestamp = Math.floor(performance.now() / 5_000)
      if (own.films && own.encodes) stats.video.framesEncoded++
      return new Map(Object.entries(stats)) as unknown as RTCStatsReport
    } }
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
  /** Phones that only listen. */
  let listening: Listener[]
  let own: ReturnType<typeof createSharperPicture>
  const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000)
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] })
    ;[phones, on, light, listening] = [[phone()], true, 110, []]
    own = createSharperPicture({ on: () => on, shown: () => phones as unknown as ShownPicture[], listeners: () => [...phones, ...listening], brightness: async () => light })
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
    await seconds(STEADY_MS / 1_000 + 4)
    expect(stepOf(phones[0])).toBe('sharp')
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
    await seconds(STEADY_MS / 1_000)
    expect(stepOf(phones[0])).toBe('usual')
    await seconds(2)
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
    await seconds(60)
    expect(phones.map(stepOf)).toEqual(['usual', 'usual'])
    phones = [phone('three', 'video/VP8')]
    phones[0].detail = true
    await seconds(60)
    expect(stepOf(phones[0])).toBe('usual')
    phones = [phone('four')]
    phones[0].detail = true
    listening = [phone('locked')]
    await seconds(60)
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

    it('leaves the camera as it was for anybody who joins, and finds out afresh afterwards', async () => {
      light = 20
      const slowed = async () => {
        await seconds(40)
        expect(stepOf(phones[0])).toBe('dark')
        light = 33
        await seconds(30)
        expect(stepOf(phones[0])).toBe('dark')
      }
      await slowed()
      // LiveKit, or the look-out for movement.
      phones[0].others = 1
      await seconds(2)
      expect(stepOf(phones[0])).toBe('usual')
      light = 20
      await seconds(120)
      expect(stepOf(phones[0])).toBe('usual')
      phones[0].others = 0
      await slowed()
      phones = [phones[0], phone('two')]
      await seconds(2)
      expect(phones.map(stepOf)).toEqual(['usual', 'usual'])
    })

    it('looks again after an hour whether slower is still lighter', async () => {
      light = 20
      await seconds(40)
      light = 33
      await seconds(PROOF_LASTS_MS / 1_000 - 60)
      expect(stepOf(phones[0])).toBe('dark')
      await seconds(60)
      expect(stepOf(phones[0])).toBe('usual')
      // It no longer is.
      await seconds(60)
      expect(stepOf(phones[0])).toBe('usual')
      expect(phones[0].shape).toHaveBeenCalledTimes(4)
    })

    it('goes back on a poor connection too', async () => {
      light = 20
      await seconds(32)
      light = 33
      phones[0].stats.pair.availableOutgoingBitrate = 300_000
      await seconds(20)
      expect(stepOf(phones[0])).toBe('before')
      expect(phones[0].shape).toHaveBeenLastCalledWith(STEPS.before.shape)
    })

    it('knows nothing where no frame comes', async () => {
      light = null
      await seconds(120)
      expect(stepOf(phones[0])).toBe('usual')
    })
  })

  describe('gives way', () => {
    const interrupt = ({ copy }: ReturnType<typeof phone>, muted: boolean) => {
      copy.track.muted = muted
      copy.track.dispatchEvent(new Event(muted ? 'mute' : 'unmute'))
    }
    const sharp = async (one = phones[0]) => {
      one.detail = true
      await seconds(STEADY_MS / 1_000 + 4)
      expect(stepOf(one)).toBe('sharp')
    }

    it('to a poor connection, for longer each time, and is steady first before it is sharp again', async () => {
      const [one] = phones
      await sharp()
      one.stats.pair.availableOutgoingBitrate = 300_000
      await seconds(16)
      expect(stepOf(one)).toBe('before')
      one.stats.pair.availableOutgoingBitrate = 9e6
      await seconds(280)
      expect(stepOf(one)).toBe('before')
      await seconds(20)
      expect(stepOf(one)).toBe('usual')
      await seconds(20)
      expect(stepOf(one)).toBe('sharp')
      one.stats.pair.availableOutgoingBitrate = 300_000
      await seconds(20)
      one.stats.pair.availableOutgoingBitrate = 9e6
      await seconds(9 * 60)
      expect(stepOf(one)).toBe('before')
    })

    it('for the same phone when it connects again, which broke under it', async () => {
      const [one] = phones
      await sharp()
      one.stats.pair.availableOutgoingBitrate = 300_000
      await seconds(16)
      phones = []
      await seconds(4)
      phones = [phone('again', undefined, 'one')]
      phones[0].detail = true
      await seconds(200)
      expect(stepOf(phones[0])).toBe('before')
      await seconds(110)
      expect(stepOf(phones[0])).toBe('usual')
    })

    it.each([
      ['loses some of it', { fractionLost: 0.2 }], ['hears it later and later', { roundTripTime: 0.12 }], ['hears it unevenly', { jitter: 0.12 }]
    ])('within seconds when a phone that only listens %s', async (_, trouble) => {
      const [one] = phones
      const two = phone('locked')
      await sharp()
      // It joins on the usual picture, and its trouble counts before anything has settled.
      listening = [two]
      await seconds(2)
      expect(stepOf(one)).toBe('usual')
      Object.assign(two.stats.sound, trouble)
      await seconds(11)
      expect(stepOf(one)).toBe('before')
    })

    it('when its own sound, on a connection of its own, is lost', async () => {
      const own = phone('sound', undefined, 'one')
      listening = [own]
      await sharp()
      own.stats.sound.fractionLost = 0.2
      await seconds(11)
      expect(stepOf(phones[0])).toBe('before')
    })

    it('but not to one late report, however often it is looked at', async () => {
      const [one] = phones
      await sharp()
      // In the middle of one report, for as long as the next one lasts.
      await seconds(7.5 - performance.now() / 1_000 % 5)
      one.stats.sound.jitter = 0.3
      await seconds(5)
      one.stats.sound.jitter = 0.005
      await seconds(20)
      expect(stepOf(one)).toBe('sharp')
    })

    it('to sound that is poor in every other report', async () => {
      const [one] = phones
      await sharp()
      await seconds(7.5 - performance.now() / 1_000 % 5)
      for (const loss of [0.2, 0, 0.2]) {
        one.stats.sound.fractionLost = loss
        await seconds(5)
      }
      expect(stepOf(one)).toBe('before')
    })

    it('for no longer after a call through which the sound stayed poor', async () => {
      const [one] = phones
      await sharp()
      one.films = false
      interrupt(one, true)
      one.stats.sound.fractionLost = 0.2
      await seconds(12 * 60)
      one.films = true
      interrupt(one, false)
      // Still poor with a picture beside it: now it counts, as the first time.
      await seconds(11)
      one.stats.sound.fractionLost = 0
      expect(stepOf(one)).toBe('before')
      await seconds(4 * 60)
      expect(stepOf(one)).toBe('before')
      await seconds(70)
      expect(stepOf(one)).not.toBe('before')
    })

    it('when the system takes the camera a second time under it, as an iPad that is too hot does, whoever watches', async () => {
      const [one] = phones
      await sharp()
      // Shorter than the time between two looks.
      interrupt(one, true)
      interrupt(one, false)
      await seconds(60)
      expect(stepOf(one)).toBe('sharp')
      interrupt(one, true)
      await seconds(20 * 60)
      // Cool enough to film again. It was opened afresh, and another phone watches.
      phones = [phone('two')]
      phones[0].detail = true
      await seconds(4 * 60)
      expect(stepOf(phones[0])).toBe('before')
      await seconds(90)
      expect(stepOf(phones[0])).toBe('sharp')
      // Once more is enough now, and the rest is longer.
      interrupt(phones[0], true)
      interrupt(phones[0], false)
      await seconds(9 * 60)
      expect(stepOf(phones[0])).toBe('before')
      await seconds(2 * 60)
      expect(stepOf(phones[0])).toBe('sharp')
    })

    it('also where only a look finds the camera taken', async () => {
      const [one] = phones
      await sharp()
      for (const _ of [1, 2]) {
        one.copy.track.muted = true
        await seconds(4)
        one.copy.track.muted = false
        await seconds(4)
      }
      expect(stepOf(one)).toBe('before')
    })

    it('with one rest at a time, also for a phone that has two connections for a moment', async () => {
      phones = [phone('old', undefined, 'one'), phone('new', undefined, 'one')]
      for (const each of phones) each.detail = true
      await seconds(STEADY_MS / 1_000 + 4)
      phones[1].stats.sound.fractionLost = 0.2
      await seconds(11)
      phones[1].stats.sound.fractionLost = 0
      expect(stepOf(phones[1])).toBe('before')
      await seconds(5 * 60)
      expect(stepOf(phones[1])).not.toBe('before')
    })

    it('to no calls that are hours apart, or that come while nothing sharper is sent', async () => {
      const [one] = phones
      for (const _ of [1, 2, 3]) {
        interrupt(one, true)
        interrupt(one, false)
        await seconds(4)
      }
      await sharp()
      interrupt(one, true)
      interrupt(one, false)
      await seconds(FORGIVEN_MS / 1_000 + 60)
      interrupt(one, true)
      interrupt(one, false)
      await seconds(10)
      expect(stepOf(one)).toBe('sharp')
    }, 30_000)

    it('for no longer than the system has the camera, for a call', async () => {
      const [one] = phones
      await sharp()
      const { track } = one.copy
      one.films = false
      track.muted = true
      // It wouldn't answer now, and isn't asked.
      one.shape.mockClear()
      one.detail = false
      await seconds(DETAIL_HOLDS_MS / 1_000 + 20)
      expect(one.shape).not.toHaveBeenCalled()
      track.muted = false
      await seconds(2)
      one.films = true
      await seconds(4)
      expect(stepOf(one)).toBe('usual')
      one.detail = true
      await seconds(4)
      expect(stepOf(one)).toBe('sharp')
      expect(one.reopen).not.toHaveBeenCalled()
    })

    it('not for a change the system cut short, which is made afterwards', async () => {
      const [one] = phones
      one.detail = true
      one.shape.mockImplementationOnce(async () => { one.copy.track.muted = true; throw new Error('no answer') })
      await seconds(40)
      expect(one.shape).toHaveBeenCalledOnce()
      one.copy.track.muted = false
      await seconds(4)
      expect(one.shape).toHaveBeenCalledTimes(2)
      expect(stepOf(one)).toBe('sharp')
    })

    it('for every phone when the camera gives nothing at the new size, and opens it afresh if it stays so', async () => {
      const [one] = phones
      await sharp()
      one.films = false
      await seconds(6)
      expect(stepOf(one)).toBe('before')
      expect(one.reopen).not.toHaveBeenCalled()
      await seconds(8)
      expect(one.reopen).toHaveBeenCalledOnce()
      await seconds(60)
      expect(one.reopen).toHaveBeenCalledOnce()
      phones = [phone('two')]
      phones[0].detail = true
      // Longer than any phone's own rest.
      expect(CAMERA_REST_MS).toBeGreaterThan(90 * 60_000)
      await seconds(90 * 60)
      expect(stepOf(phones[0])).toBe('before')
    })

    it('without opening the camera afresh when it works, or the system has silenced it', async () => {
      const [one] = phones
      await sharp()
      one.encodes = false
      await seconds(60)
      expect(stepOf(one)).toBe('before')
      one.films = false
      one.copy.track.muted = true
      await seconds(60)
      expect(one.reopen).not.toHaveBeenCalled()
    })

    it('for every phone when the camera refuses', async () => {
      const [one] = phones
      one.shape.mockRejectedValueOnce(new Error('no') as never)
      one.detail = true
      await seconds(60)
      expect(stepOf(one)).toBe('before')
      phones = [phone('two')]
      await seconds(60)
      expect(stepOf(phones[0])).toBe('before')
    })
  })

  it('sets the camera back for a phone that hides the picture', async () => {
    const [one] = phones
    one.detail = true
    await seconds(STEADY_MS / 1_000 + 4)
    expect(stepOf(one)).toBe('sharp')
    phones = []
    await seconds(2)
    expect(one.shape).toHaveBeenLastCalledWith(STEPS.before.shape)
    expect(stepOf(one)).toBe('before')
  })

  it('waits for a silenced camera to come back before it is set back, and doesn’t open it afresh', async () => {
    const [one] = phones
    one.detail = true
    await seconds(STEADY_MS / 1_000 + 4)
    one.copy.track.muted = true
    one.shape.mockClear()
    one.shape.mockRejectedValueOnce(new Error('no answer') as never)
    phones = []
    await seconds(10)
    expect(one.shape).toHaveBeenCalledOnce()
    one.copy.track.muted = false
    one.copy.track.dispatchEvent(new Event('unmute'))
    await seconds(0)
    expect(one.shape).toHaveBeenCalledTimes(2)
    expect(one.reopen).not.toHaveBeenCalled()
  })

  it('remembers what a phone couldn’t take while the picture is hidden', async () => {
    const [one] = phones
    one.detail = true
    one.shape.mockRejectedValueOnce(new Error('no') as never)
    await seconds(STEADY_MS / 1_000 + 6)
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
    expect(soundOf([{ ...stats.sound, fractionLost: 0.1 }])?.lost).toBe(true)
    expect(soundOf([stats.video])).toBeNull()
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
