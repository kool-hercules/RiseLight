import { USUAL_SHAPE, type CameraShape, type Copy } from '../nurseryCapture'
import { brightnessOf } from './brightness'

// How sharp a picture a nursery iPad sends straight to phones on the home Wi-Fi.
// Off unless our server says otherwise; the picture is then as it always was.
//
// - Sharp only for a phone that shows the picture large, and for one phone at a time.
// - In a dark room a slower camera, so that each picture gets more light. Safari holds
//   the camera to exactly the rate it is asked for, so no picture is exposed for longer
//   than 1/15 s at 15 a second (AVVideoCaptureSource.mm sets the shortest and the longest frame alike).
// - The picture gives way first. On a poor connection, or an iPad that can't keep up,
//   it goes back to what it always was. The sound is never touched here.

interface Step { shape: CameraShape; maxBitrate: number; keeps: 'maintain-framerate' | 'maintain-resolution' }
export const STEPS = {
  /** What is sent without this file. */
  before: { shape: USUAL_SHAPE, maxBitrate: 1_700_000, keeps: 'maintain-framerate' },
  usual: { shape: USUAL_SHAPE, maxBitrate: 2_500_000, keeps: 'maintain-resolution' },
  sharp: { shape: { width: 1920, height: 1080, frameRate: 15 }, maxBitrate: 4_000_000, keeps: 'maintain-resolution' },
  dark: { shape: { width: 1280, height: 720, frameRate: 5 }, maxBitrate: 1_700_000, keeps: 'maintain-resolution' }
} as const satisfies Record<string, Step>
export type StepName = keyof typeof STEPS

export const TICK_MS = 2_000
/** Ticks between looks at how bright the picture is. Each takes one frame. */
const LOOK_EVERY = 5
/** Of 255. A camera with enough light aims for about 110, so this one has no more to give. */
const DARK = 45
/** Slower pictures are up to 1.7 times as bright, so this is well above what they make of a dark room. */
const LIGHT = 100
const DARK_LOOKS = 3
const LIGHT_LOOKS = 2
/** By then the camera has settled at the slower rate. */
const PROOF_MS = 15_000
/** Slower but not at least this much lighter isn't worth it. */
const LIGHTER = 1.15
const NOT_LIGHTER_REST_MS = 30 * 60_000
/** Zooming in and out must not change the camera each time. */
export const DETAIL_HOLDS_MS = 60_000
/** A connection finds out what it can carry in its first seconds. */
const SETTLES_MS = 10_000
const POOR_TICKS = 3
const FIRST_REST_MS = 5 * 60_000
const LONGEST_REST_MS = 60 * 60_000
/** Below what the picture always was allowed. */
const POOR_BITRATE = 1_200_000
const POOR_ROUND_TRIP_S = 0.3
const POOR_SOUND_LOSS = 0.05
const REMEMBERED = 20
/** Ticks without one new frame. The phone calls it frozen after 5 seconds. */
const STALLED_TICKS = 2

/** One phone that is shown the picture now. */
export interface ShownPicture {
  id: string
  copy: Copy
  sender: RTCRtpSender
  peer: Pick<RTCPeerConnection, 'getStats'>
  /** What the same phone gets its sound on, where that is another one: the iPhone app. */
  soundPeer?: Pick<RTCPeerConnection, 'getStats'>
  /** The phone shows it larger than the usual picture is. */
  detail: boolean
}

interface Sent {
  copy: Copy
  sender: RTCRtpSender
  step: StepName
  shape: CameraShape
  changedAt: number
  detailAt: number
  frames: number | null
  stalled: number
  poor: number
  rests: number
  restsUntil: number
  /** This iPad didn't manage: as always, for as long as this phone is connected. */
  failed: boolean
}

interface Health { frames: number | null; poor: boolean }
/** Exported for its test. */
export const isSoundLost = (stats: Iterable<Record<string, any>>): boolean =>
  [...stats].some(stat => stat.type === 'remote-inbound-rtp' && stat.kind === 'audio' && stat.fractionLost > POOR_SOUND_LOSS)
/** Exported for its test. */
export const healthOf = (stats: Iterable<Record<string, any>>): Health => {
  let frames: number | null = null
  let poor = isSoundLost(stats)
  for (const stat of stats) {
    if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
      frames = stat.framesEncoded ?? null
      if (stat.qualityLimitationReason === 'cpu') poor = true
    }
    if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded') {
      if (stat.availableOutgoingBitrate < POOR_BITRATE || stat.currentRoundTripTime > POOR_ROUND_TRIP_S) poor = true
    }
  }
  return { frames, poor }
}

/** Encoded by the iPad's own chip. Anything else would be work for its processor, and heat. */
const isEncodedByChip = (sender: RTCRtpSender): boolean => /^video\/h26[45]$/i.test(sender.getParameters().codecs?.[0]?.mimeType ?? '')

export const createSharperPicture = (options: {
  on: () => boolean
  shown: () => ShownPicture[]
  brightness?: (track: MediaStreamTrack) => Promise<number | null>
}) => {
  const brightness = options.brightness ?? brightnessOf
  const now = (): number => performance.now()
  const sent = new Map<string, Sent>()
  /** Phones that hid the picture: one shown again picks up its rest or its failure where it was. */
  const hidden = new Map<string, Pick<Sent, 'rests' | 'restsUntil' | 'failed'>>()
  const room = { slow: false, proven: false, looks: 0, since: 0, before: 0, notBefore: 0 }
  let stopped = false
  let busy = false
  let ticks = 0
  let together = ''

  const look = async (shown: ShownPicture[]): Promise<void> => {
    const level = await brightness(shown[0]!.copy.track)
    if (level === null) return
    if (!room.slow) {
      room.looks = level < DARK ? room.looks + 1 : 0
      // With a second copy in use Safari doesn't slow the camera down, it only leaves frames out.
      if (room.looks < DARK_LOOKS || shown.length > 1 || now() < room.notBefore) return
      Object.assign(room, { slow: true, proven: false, looks: 0, since: now(), before: level })
    } else if (!room.proven) {
      if (now() - room.since < PROOF_MS) return
      room.proven = level >= Math.max(room.before * LIGHTER, room.before + 1)
      if (!room.proven) Object.assign(room, { slow: false, looks: 0, notBefore: now() + NOT_LIGHTER_REST_MS })
    } else {
      room.looks = level > LIGHT ? room.looks + 1 : 0
      if (room.looks >= LIGHT_LOOKS) Object.assign(room, { slow: false, looks: 0 })
    }
  }

  const watch = async ({ peer, soundPeer }: ShownPicture, own: Sent): Promise<void> => {
    if (own.failed) return
    const { frames, poor } = healthOf([...(await peer.getStats()).values()])
    own.stalled = frames !== null && frames === own.frames ? own.stalled + 1 : 0
    own.frames = frames
    if (own.step === 'before') return
    if (own.stalled >= STALLED_TICKS) own.failed = true
    if (now() - own.changedAt < SETTLES_MS) return
    const isPoor = poor || (soundPeer !== undefined && isSoundLost([...(await soundPeer.getStats()).values()]))
    own.poor = isPoor ? own.poor + 1 : 0
    if (own.poor < POOR_TICKS) return
    own.poor = 0
    own.restsUntil = now() + Math.min(LONGEST_REST_MS, FIRST_REST_MS * 2 ** own.rests++)
  }

  const stepFor = ({ detail, sender }: ShownPicture, own: Sent, alone: boolean): StepName => {
    if (detail) own.detailAt = now()
    if (!options.on() || own.failed) return 'before'
    if (room.slow) return 'dark'
    if (now() < own.restsUntil) return 'before'
    return alone && now() - own.detailAt < DETAIL_HOLDS_MS && isEncodedByChip(sender) ? 'sharp' : 'usual'
  }

  const limit = async (sender: RTCRtpSender, name: StepName): Promise<void> => {
    const parameters = sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string }
    if (parameters.encodings?.[0]) parameters.encodings[0].maxBitrate = STEPS[name].maxBitrate
    parameters.degradationPreference = STEPS[name].keeps
    await sender.setParameters(parameters).catch(() => undefined)
  }

  const take = async ({ sender }: ShownPicture, own: Sent, name: StepName): Promise<void> => {
    const { shape } = STEPS[name]
    if (own.step !== name) {
      own.step = name
      own.changedAt = now()
      own.stalled = own.poor = 0
      await limit(sender, name)
    }
    if (own.shape === shape) return
    own.shape = shape
    await own.copy.shape?.(shape).catch(() => { own.failed = true })
  }

  const tick = async (): Promise<void> => {
    const shown = options.shown()
    if (!options.on() && !sent.size) return
    for (const [id, own] of [...sent]) {
      if (shown.some(picture => picture.id === id && picture.copy === own.copy)) continue
      sent.delete(id)
      hidden.delete(id)
      hidden.set(id, { rests: own.rests, restsUntil: own.restsUntil, failed: own.failed })
      // Most have gone for good, and an iPad runs for weeks.
      if (hidden.size > REMEMBERED) hidden.delete(hidden.keys().next().value!)
      // Hidden, but its connection stays, and so may the camera.
      if (own.step !== 'before') await limit(own.sender, 'before')
      if (own.shape !== USUAL_SHAPE) void own.copy.shape?.(USUAL_SHAPE).catch(() => undefined)
    }
    if (!shown.length) return void Object.assign(room, { slow: false, looks: 0 })
    for (const { id, copy, sender } of shown) {
      if (!sent.has(id)) sent.set(id, {
        copy, sender, step: 'before', shape: USUAL_SHAPE, changedAt: now(), detailAt: -Infinity, frames: null, stalled: 0, poor: 0, rests: 0, restsUntil: 0, failed: false, ...hidden.get(id)
      })
    }
    // Whoever left set the camera back to its usual rate: ask for the slower one again.
    const ids = shown.map(({ id }) => id).join()
    if (ids !== together && room.slow) for (const own of sent.values()) own.shape = USUAL_SHAPE
    together = ids
    for (const picture of shown) await watch(picture, sent.get(picture.id)!).catch(() => undefined)
    if (options.on() && ++ticks % LOOK_EVERY === 0) await look(shown).catch(() => undefined)
    if (stopped) return
    for (const picture of shown) {
      const own = sent.get(picture.id)!
      await take(picture, own, stepFor(picture, own, shown.length === 1))
    }
  }

  const timer = setInterval(() => {
    if (busy) return
    busy = true
    void tick().catch(() => undefined).finally(() => { busy = false })
  }, TICK_MS)

  return {
    stop: (): void => {
      stopped = true
      clearInterval(timer)
    }
  }
}
