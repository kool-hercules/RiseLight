import { USUAL_SHAPE, type CameraShape, type Copy } from '../nurseryCapture'
import { brightnessOf } from './brightness'

// How sharp a picture a nursery iPad sends straight to phones on the home Wi-Fi.
// Off unless our server says otherwise; the picture is then as it always was.
//
// - Sharp only for a phone that shows the picture large, and for one phone at a time.
// - In a dark room a slower camera, so that each picture gets more light. Safari holds
//   the camera to exactly the rate it is asked for, so no picture is exposed for longer
//   than 1/15 s at 15 a second (AVVideoCaptureSource.mm sets the shortest and the longest frame alike).
// - The picture gives way first. On a poor connection, when anybody's sound suffers, or on an
//   iPad that can't keep up, it goes back to what it always was. The sound is never touched here.
// - It knows only this iPad's own phones. Two iPads on one Wi-Fi each notice the other only by
//   what it does to their own connections, and then both give way.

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
/** Then it goes back for a moment, to see whether slower is still lighter. */
export const PROOF_LASTS_MS = 60 * 60_000
/** Zooming in and out must not change the camera each time. */
export const DETAIL_HOLDS_MS = 60_000
/** A new connection, or one that was poor, first has to carry the usual picture for so long. */
export const STEADY_MS = 20_000
/** A connection finds out what it can carry in its first seconds. */
const SETTLES_MS = 10_000
const POOR_TICKS = 3
/** Of one phone's last three: it says how it hears about every 5 seconds, and one may just be late. */
const POOR_SOUND_REPORTS = 2
const SOUND_REPORTS = 3
/**
 * How often the system may take the camera under 1080p. It does so for a call or another app, and
 * for an iPad that is too hot, and doesn't say which. Once is no reason, and again within FORGIVEN_MS is.
 */
const INTERRUPTIONS = 2
/** The iPad itself needs a rest, whoever watches. Kept with the phones' rests. */
const IPAD = ''
const FIRST_REST_MS = 5 * 60_000
const LONGEST_REST_MS = 60 * 60_000
/** Good for so long, a phone starts with the shortest rest again. */
export const FORGIVEN_MS = 4 * 60 * 60_000
/** Below what the picture always was allowed. */
const POOR_BITRATE = 1_200_000
const POOR_ROUND_TRIP_S = 0.3
const POOR_SOUND_LOSS = 0.05
/** So much later than this connection's sound has been at its best. */
const POOR_SOUND_DELAY_S = 0.1
/** Ticks without one new frame. The phone calls it frozen after 5 seconds. */
const STALLED_TICKS = 2
/** And after going back, before the camera is opened afresh. */
const STILL_STALLED_TICKS = 3
/** This iPad's camera didn't manage: as always, for every phone. */
export const CAMERA_REST_MS = 12 * 60 * 60_000

type Stats = Iterable<Record<string, any>>
type Peer = Pick<RTCPeerConnection, 'getStats'>

/** One phone that is shown the picture now. */
export interface ShownPicture {
  /** This connection. */
  id: string
  /** The phone, which stays the same when it connects again. */
  device: string
  copy: Copy
  sender: RTCRtpSender
  peer: Peer
  /** The phone shows it larger than the usual picture is. */
  detail: boolean
}
/** One phone that is sent the sound, whether or not it is shown the picture. */
export interface Listener { device: string; peer: Peer }

interface Sent {
  copy: Copy
  sender: RTCRtpSender
  step: StepName
  /** Null while it isn't known: the system silenced the camera during a change. */
  shape: CameraShape | null
  since: number
  changedAt: number
  detailAt: number
  camera: Count
  encoder: Count
  poor: number
  /** The camera was changed for it, and hasn't been opened afresh since. */
  reshaped: boolean
  /** The system has the camera, and that has been counted. */
  interrupted: boolean
  forget: () => void
}
interface Count { frames: number | null; stalled: number }
const noCount = (): Count => ({ frames: null, stalled: 0 })
const counted = (count: Count, frames: number | null): void => {
  count.stalled = frames !== null && frames === count.frames ? count.stalled + 1 : 0
  count.frames = frames
}

interface Health { camera: number | null; encoder: number | null; poor: boolean }
/** How the phone says its sound arrives. Null before it has said anything. Exported for its test. */
export const soundOf = (stats: Stats): { lost: boolean; delay: number; at: number } | null => {
  for (const stat of stats) {
    if (stat.type === 'remote-inbound-rtp' && stat.kind === 'audio') {
      return { lost: stat.fractionLost > POOR_SOUND_LOSS, delay: (stat.roundTripTime ?? 0) + (stat.jitter ?? 0), at: stat.timestamp }
    }
  }
  return null
}
/** Exported for its test. */
export const healthOf = (stats: Stats): Health => {
  const health: Health = { camera: null, encoder: null, poor: false }
  for (const stat of stats) {
    if (stat.type === 'media-source' && stat.kind === 'video') health.camera = stat.frames ?? null
    if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
      health.encoder = stat.framesEncoded ?? null
      if (stat.qualityLimitationReason === 'cpu') health.poor = true
    }
    if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded') {
      if (stat.availableOutgoingBitrate < POOR_BITRATE || stat.currentRoundTripTime > POOR_ROUND_TRIP_S) health.poor = true
    }
  }
  return health
}
const statsOf = async (peer: Peer): Promise<Record<string, any>[]> => [...(await peer.getStats()).values()]

/** Encoded by the iPad's own chip. Anything else would be work for its processor, and heat. */
const isEncodedByChip = (sender: RTCRtpSender): boolean => /^video\/h26[45]$/i.test(sender.getParameters().codecs?.[0]?.mimeType ?? '')

export const createSharperPicture = (options: {
  on: () => boolean
  shown: () => ShownPicture[]
  /** Every phone this iPad sends its sound to. */
  listeners: () => Listener[]
  brightness?: (track: MediaStreamTrack) => Promise<number | null>
}) => {
  const brightness = options.brightness ?? brightnessOf
  const now = (): number => performance.now()
  const sent = new Map<string, Sent>()
  /** By phone: a connection that broke under the sharper picture is a new one afterwards. */
  const rests = new Map<string, { count: number; until: number }>()
  const heard = new WeakMap<Peer, { best: number; at: number; poor: boolean[] }>()
  const room = { slow: false, proven: false, looks: 0, since: 0, before: 0, notBefore: 0 }
  let cameraRestsUntil = -Infinity
  const interruptions = { count: 0, last: -Infinity }
  let stopped = false
  let busy = false
  let ticks = 0

  const restsUntil = (device: string): number => Math.max(cameraRestsUntil, ...[IPAD, device].map(one => rests.get(one)?.until ?? -Infinity))
  const rest = (device: string): void => {
    const last = rests.get(device)
    // What goes wrong meanwhile makes it no longer.
    if (last && now() < last.until) return
    const count = last && now() - last.until < FORGIVEN_MS ? last.count + 1 : 0
    rests.set(device, { count, until: now() + Math.min(LONGEST_REST_MS, FIRST_REST_MS * 2 ** count) })
  }
  const cameraFailed = (): void => { cameraRestsUntil = now() + CAMERA_REST_MS }
  const interrupted = (own: Sent): void => {
    if (own.interrupted) return
    own.interrupted = true
    if (own.step !== 'sharp') return
    interruptions.count = now() - interruptions.last < FORGIVEN_MS ? interruptions.count + 1 : 1
    interruptions.last = now()
    if (interruptions.count >= INTERRUPTIONS) rest(IPAD)
  }
  const endSlow = (notBefore = room.notBefore): void => { Object.assign(room, { slow: false, proven: false, looks: 0, notBefore }) }
  /** With another copy in use Safari doesn't slow the camera down, it only leaves frames out. */
  const mayBeSlow = (shown: ShownPicture[]): boolean =>
    shown.length === 1 && !shown[0]!.copy.others?.() && now() >= restsUntil(shown[0]!.device)

  const look = async (shown: ShownPicture[]): Promise<void> => {
    if (!mayBeSlow(shown) || shown[0]!.copy.track.muted) return
    const level = await brightness(shown[0]!.copy.track)
    if (level === null) return
    if (!room.slow) {
      room.looks = level < DARK ? room.looks + 1 : 0
      if (room.looks < DARK_LOOKS || now() < room.notBefore) return
      Object.assign(room, { slow: true, proven: false, looks: 0, since: now(), before: level })
    } else if (!room.proven) {
      if (now() - room.since < PROOF_MS) return
      room.proven = level >= Math.max(room.before * LIGHTER, room.before + 1)
      if (!room.proven) endSlow(now() + NOT_LIGHTER_REST_MS)
    } else {
      room.looks = level > LIGHT ? room.looks + 1 : 0
      if (room.looks >= LIGHT_LOOKS || now() - room.since >= PROOF_LASTS_MS) endSlow()
    }
  }

  /** Whoever hears the room, a locked phone too: its sound comes before anybody's picture. */
  const listen = async (listeners: Listener[], shown: ShownPicture[]): Promise<void> => {
    const poor = await Promise.all(listeners.map(async ({ peer }) => {
      const sound = soundOf(await statsOf(peer).catch(() => []))
      if (!sound) return false
      const last = heard.get(peer) ?? { best: Infinity, at: -1, poor: [] }
      // Still the same report as at the last look.
      if (sound.at === last.at) return false
      const best = Math.min(sound.delay, last.best)
      const isPoor = sound.lost || sound.delay - best > POOR_SOUND_DELAY_S
      const reports = [...last.poor, isPoor].slice(-SOUND_REPORTS)
      heard.set(peer, { best, at: sound.at, poor: reports })
      return isPoor && reports.filter(Boolean).length >= POOR_SOUND_REPORTS
    }))
    if (!poor.includes(true)) return
    // While the system has the camera no picture is sent, so it isn't the picture's doing.
    for (const { id, device, copy } of shown) if (sent.get(id)!.step !== 'before' && !copy.track.muted) rest(device)
  }

  const watch = async ({ device, peer, copy }: ShownPicture, own: Sent): Promise<void> => {
    const { camera, encoder, poor } = healthOf(await statsOf(peer))
    // A call or another app has the camera: nobody's fault, and it starts counting afresh.
    if (copy.track.muted) {
      interrupted(own)
      Object.assign(own, { camera: noCount(), encoder: noCount(), poor: 0 })
      // A rest for the iPad lasts on after it has the camera back.
      const cooling = rests.get(IPAD)
      if (cooling && now() < cooling.until) cooling.until = Math.max(cooling.until, now() + FIRST_REST_MS)
      return
    }
    own.interrupted = false
    counted(own.camera, camera)
    counted(own.encoder, encoder)
    if (own.step === 'before') {
      const { stalled } = camera === null ? own.encoder : own.camera
      if (!own.reshaped || stalled < STILL_STALLED_TICKS) return
      own.reshaped = false
      void copy.reopen?.().catch(() => undefined)
      return
    }
    if (now() < restsUntil(device)) return
    if (own.camera.stalled >= STALLED_TICKS) return cameraFailed()
    // A phone out of reach looks the same, so this isn't held against the camera.
    if (own.encoder.stalled >= STALLED_TICKS) return rest(device)
    if (now() - own.changedAt < SETTLES_MS) return
    own.poor = poor ? own.poor + 1 : 0
    if (own.poor >= POOR_TICKS) rest(device)
  }

  const stepFor = ({ device, detail, sender }: ShownPicture, own: Sent, alone: boolean): StepName => {
    if (detail) own.detailAt = now()
    const rested = restsUntil(device)
    if (!options.on() || now() < rested) return 'before'
    if (room.slow) return 'dark'
    const steady = now() - Math.max(own.since, rested) >= STEADY_MS
    return alone && steady && now() - own.detailAt < DETAIL_HOLDS_MS && isEncodedByChip(sender) ? 'sharp' : 'usual'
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
      Object.assign(own, { step: name, changedAt: now(), camera: noCount(), encoder: noCount(), poor: 0 })
      await limit(sender, name)
    }
    if (own.shape === shape) return
    own.shape = shape
    own.reshaped = true
    // Refused, or not answered in time (nurseryCapture.ts).
    await own.copy.shape?.(shape).catch(() => {
      if (own.copy.track.muted) own.shape = null
      else cameraFailed()
    })
  }
  /** As it always was, for whoever else has a copy. */
  const setBack = (copy: Copy): void => {
    void copy.shape?.(USUAL_SHAPE).catch(() => {
      if (!copy.track.muted) return copy.reopen?.()
      copy.track.addEventListener('unmute', () => {
        if (![...sent.values()].some(own => own.copy === copy && own.shape !== USUAL_SHAPE)) setBack(copy)
      }, { once: true })
    }).catch(() => undefined)
  }

  const tick = async (): Promise<void> => {
    const shown = options.shown()
    if (!options.on() && !sent.size) return
    for (const [id, own] of [...sent]) {
      if (shown.some(picture => picture.id === id && picture.copy === own.copy)) continue
      sent.delete(id)
      own.forget()
      // Hidden, but its connection stays, and so may the camera.
      if (own.step !== 'before') await limit(own.sender, 'before')
      if (own.shape !== USUAL_SHAPE) setBack(own.copy)
    }
    if (!shown.length) return endSlow()
    for (const { id, copy, sender } of shown) {
      if (sent.has(id)) continue
      // One may be over before the next look.
      const taken = (): void => interrupted(own)
      copy.track.addEventListener('mute', taken)
      const own: Sent = {
        interrupted: copy.track.muted, forget: () => copy.track.removeEventListener('mute', taken),
        copy, sender, step: 'before', shape: USUAL_SHAPE, since: now(), changedAt: now(), detailAt: -Infinity, camera: noCount(), encoder: noCount(), poor: 0, reshaped: false
      }
      sent.set(id, own)
    }
    const listeners = options.listeners()
    for (const picture of shown) await watch(picture, sent.get(picture.id)!).catch(() => undefined)
    await listen(listeners, shown)
    // Whoever joined gets the camera as it always was, and afterwards it is found out afresh.
    if (room.slow && !mayBeSlow(shown)) endSlow()
    if (options.on() && ++ticks % LOOK_EVERY === 0) await look(shown).catch(() => undefined)
    if (stopped) return
    const alone = new Set([...shown, ...listeners].map(({ device }) => device)).size === 1
    for (const picture of shown) {
      const own = sent.get(picture.id)!
      // It answers no change now.
      if (picture.copy.track.muted) continue
      await take(picture, own, stepFor(picture, own, alone))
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
      for (const own of sent.values()) own.forget()
    }
  }
}
