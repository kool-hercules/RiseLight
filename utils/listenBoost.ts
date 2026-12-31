import { ref } from 'vue'
import { getBrowserStorage } from './safeStorage'

// Listening boost for the parent. The nursery's microphone arrives very quiet
// (a live iPad nursery measured at the parent peaked near -76 dBFS in a quiet
// room and about -49 dBFS for speech and claps right next to it), and nothing
// on the parent side could make it louder: an <audio> element tops out at
// volume 1 (iOS ignores the property entirely) and the iOS app played the
// track at unity gain. Each level adds gain before a leveller and limiter, so
// quiet stirring comes up while a cry is held under full scale instead of
// clipping.

export type ListenBoost = 'normal' | 'loud' | 'louder' | 'max'

export const LISTEN_BOOSTS: readonly ListenBoost[] = ['normal', 'loud', 'louder', 'max']

export const LISTEN_BOOST_LABELS: Record<ListenBoost, string> = {
  normal: 'Normal',
  loud: 'Loud',
  louder: 'Louder',
  max: 'Max'
}

/** Gain added before the leveller on the web, in dB. */
export const LISTEN_BOOST_DB: Record<ListenBoost, number> = {
  normal: 0,
  loud: 12,
  louder: 24,
  max: 36
}

/** Quiet nurseries are the norm, so a new device starts boosted. */
export const DEFAULT_LISTEN_BOOST: ListenBoost = 'louder'

export const LISTEN_BOOST_STORAGE_KEY = 'riselight-monitor-listen-boost'

/** The iOS app's ceiling: LiveKit's remote track volume stops at 10x (+20 dB). */
export const NATIVE_MAX_GAIN = 10

/**
 * Gain per level in the iOS app, in dB. The web's steps would put Louder and
 * Max both at the +20 dB ceiling, so here the four levels share the range the
 * app has and each one is louder than the last.
 */
export const NATIVE_BOOST_DB: Record<ListenBoost, number> = {
  normal: 0,
  loud: 10,
  louder: 15,
  max: 20
}

export const dbToGain = (db: number): number => 10 ** (db / 20)

/** The linear gain the iOS app applies for a level (it has its own clip guard). */
export const nativeBoostGain = (boost: ListenBoost): number =>
  Math.min(NATIVE_MAX_GAIN, dbToGain(NATIVE_BOOST_DB[boost]))

export const nextListenBoost = (boost: ListenBoost): ListenBoost =>
  LISTEN_BOOSTS[(LISTEN_BOOSTS.indexOf(boost) + 1) % LISTEN_BOOSTS.length]

const isListenBoost = (value: unknown): value is ListenBoost =>
  typeof value === 'string' && (LISTEN_BOOSTS as readonly string[]).includes(value)

/**
 * This device's loudness from when there was one for all rooms. Nothing writes
 * it any more: it is what a room without a volume of its own plays at.
 */
export const readListenBoost = (): ListenBoost => {
  try {
    const stored = getBrowserStorage()?.getItem(LISTEN_BOOST_STORAGE_KEY)
    return isListenBoost(stored) ? stored : DEFAULT_LISTEN_BOOST
  } catch {
    return DEFAULT_LISTEN_BOOST
  }
}

/** Each room's own volume on this device, by the room's ID. */
export const ROOM_BOOSTS_STORAGE_KEY = 'riselight-monitor-room-boosts'

/** Choices that storage didn't take (private mode, a full quota): they last until reload. */
const unsaved = new Map<string, ListenBoost>()
/** Lets what was computed from storage know that it changed. */
const written = ref(0)

const readRoomBoosts = (): Map<string, ListenBoost> => {
  try {
    const stored: unknown = JSON.parse(getBrowserStorage()?.getItem(ROOM_BOOSTS_STORAGE_KEY) ?? '{}')
    return new Map(Object.entries(stored ?? {}).filter((entry): entry is [string, ListenBoost] => isListenBoost(entry[1])))
  } catch {
    return new Map()
  }
}

/** The room's own volume, or else the device's. Null: which room it is isn't known yet. */
export const roomBoost = (room: string | null): ListenBoost => {
  void written.value
  return (room === null ? undefined : unsaved.get(room) ?? readRoomBoosts().get(room)) ?? readListenBoost()
}

export const setRoomBoost = (room: string, boost: ListenBoost): void => {
  try {
    const storage = getBrowserStorage()
    if (!storage) throw new Error('No storage')
    // Read again: another tab may have set another room.
    storage.setItem(ROOM_BOOSTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(readRoomBoosts().set(room, boost))))
    unsaved.delete(room)
  } catch {
    unsaved.set(room, boost)
  }
  written.value++
}

// Leveller: above -20 dBFS, 3:1. Boosted quiet sound passes untouched; a cry
// at Max (36 dB over a source at full scale) comes out near -1 dBFS for the
// limiter to hold. Attack is quick enough to catch a cry's onset, release
// slow enough not to pump on breathing.
export const LEVELLER = { threshold: -20, knee: 10, ratio: 3, attack: 0.005, release: 0.25 } as const

// Limiter: anything that still gets past the leveller is held near -2 dBFS.
export const LIMITER = { threshold: -2, knee: 0, ratio: 20, attack: 0.001, release: 0.1 } as const

/** Where the soft clip starts bending; below it samples pass unchanged. */
export const SOFT_CLIP_KNEE = 0.8

/** The soft clip's transfer: identity up to the knee, then a tanh shoulder that never reaches 1. */
export const softClip = (x: number, knee = SOFT_CLIP_KNEE): number => {
  const magnitude = Math.abs(x)
  if (magnitude <= knee) return x
  const headroom = 1 - knee
  return Math.sign(x) * (knee + headroom * Math.tanh((Math.min(magnitude, 1) - knee) / headroom))
}

/**
 * Soft clip as a WaveShaper curve: catches what the limiter's ~1 ms attack
 * lets through, so a transient rounds off instead of hard clipping. Input
 * beyond full scale maps to the curve's ends (about 0.95).
 */
export const softClipCurve = (samples = 2049, knee = SOFT_CLIP_KNEE): Float32Array => {
  const curve = new Float32Array(samples)
  for (let index = 0; index < samples; index++) curve[index] = softClip((index / (samples - 1)) * 2 - 1, knee)
  return curve
}

// Rooms heard together: each stays under full scale, but two loud ones add up
// to nearly twice that. What they share holds the sum. One room alone never
// reaches its threshold (its soft clip ends at 0.955), so it plays unchanged.
export const MIX_LIMITER = { threshold: -0.4, knee: 0, ratio: 20, attack: 0.001, release: 0.1 } as const
export const MIX_CLIP_KNEE = 0.955
/** Web Audio's compressor makes everything louder to make up for its curve: the gain that undoes it. */
export const MIX_MAKEUP_UNDONE = dbToGain(0.6 * MIX_LIMITER.threshold * (1 - 1 / MIX_LIMITER.ratio))

type ChainContext = Pick<BaseAudioContext, 'createGain' | 'createDynamicsCompressor' | 'createWaveShaper' | 'currentTime'>
type GraphContext = ChainContext & Pick<AudioContext, 'createMediaStreamSource' | 'createAnalyser' | 'destination' | 'sampleRate'>

export interface BoostChain {
  /** Boost gain: the first node; connect the source to it. */
  input: GainNode
  /** Mute gain: the last node; connect it to the speakers. */
  output: GainNode
  nodes: AudioNode[]
}

export interface ListenGraph {
  setBoost(boost: ListenBoost): void
  setMuted(muted: boolean): void
  /** The loudest of the last half second, or of the last `ms` of it, as it arrived, before boost and mute (1 is full scale). */
  peak(ms?: number): number
  disconnect(): void
}

const setParam = (param: AudioParam, value: number, context: ChainContext): void => {
  // A short ramp so a boost change or unmute does not click.
  param.setTargetAtTime(value, context.currentTime, 0.05)
}

// Runs `build`, and if it throws, disconnects every node it had created so a
// half-built graph leaves nothing behind.
const buildAll = <T>(build: (track: <N extends AudioNode>(node: N) => N) => T): T => {
  const created: AudioNode[] = []
  try {
    return build(node => { created.push(node); return node })
  } catch (cause) {
    for (const node of created) node.disconnect()
    throw cause
  }
}

const setCompressor = (node: DynamicsCompressorNode, settings: typeof LEVELLER | typeof LIMITER | typeof MIX_LIMITER): void => {
  node.threshold.value = settings.threshold
  node.knee.value = settings.knee
  node.ratio.value = settings.ratio
  node.attack.value = settings.attack
  node.release.value = settings.release
}

/** boost -> leveller -> limiter -> soft clip -> mute, connected in order. */
export const createBoostChain = (context: ChainContext, boost: ListenBoost, muted: boolean): BoostChain => buildAll(track => {
  const gain = track(context.createGain())
  const leveller = track(context.createDynamicsCompressor())
  const limiter = track(context.createDynamicsCompressor())
  const clip = track(context.createWaveShaper())
  const output = track(context.createGain())

  gain.gain.value = dbToGain(LISTEN_BOOST_DB[boost])
  setCompressor(leveller, LEVELLER)
  setCompressor(limiter, LIMITER)
  clip.curve = softClipCurve()
  clip.oversample = '2x'
  output.gain.value = muted ? 0 : 1

  gain.connect(leveller)
  leveller.connect(limiter)
  limiter.connect(clip)
  clip.connect(output)
  return { input: gain, output, nodes: [gain, leveller, limiter, clip, output] }
})

/** Every room of a context -> limiter -> soft clip -> speakers. */
export const createMix = (context: ChainContext & Pick<BaseAudioContext, 'destination'>): AudioNode => buildAll(track => {
  const limiter = track(context.createDynamicsCompressor())
  const level = track(context.createGain())
  const clip = track(context.createWaveShaper())
  setCompressor(limiter, MIX_LIMITER)
  level.gain.value = MIX_MAKEUP_UNDONE
  clip.curve = softClipCurve(4097, MIX_CLIP_KNEE)
  limiter.connect(level)
  level.connect(clip)
  clip.connect(context.destination)
  return limiter
})

const mixes = new WeakMap<object, AudioNode>()
/** One for each context, kept as long as it: a room that comes or goes never touches what another plays through. */
const mixOf = (context: GraphContext): AudioNode => {
  const mix = mixes.get(context) ?? createMix(context)
  mixes.set(context, mix)
  return mix
}

/**
 * The nursery's stream -> boost chain -> the mix of every room -> speakers. The caller keeps the
 * stream attached to a muted media element as well: Chrome only feeds a
 * remote WebRTC stream into Web Audio while an element consumes it.
 */
export const createListenGraph = (
  context: GraphContext,
  stream: MediaStream,
  boost: ListenBoost,
  muted: boolean
): ListenGraph => {
  const { source, chain } = buildAll(track => {
    const source = track(context.createMediaStreamSource(stream))
    const chain = createBoostChain(context, boost, muted)
    for (const node of chain.nodes) track(node)
    source.connect(chain.input)
    chain.output.connect(mixOf(context))
    return { source, chain }
  })
  let analyser: AnalyserNode | null = null
  return {
    peak: ms => {
      if (!analyser) {
        analyser = context.createAnalyser()
        analyser.fftSize = 32768
        source.connect(analyser)
      }
      const samples = new Float32Array(analyser.fftSize)
      analyser.getFloatTimeDomainData(samples)
      const latest = ms === undefined ? samples : samples.subarray(-Math.ceil(ms / 1_000 * context.sampleRate))
      return latest.reduce((loudest, sample) => Math.max(loudest, Math.abs(sample)), 0)
    },
    setBoost: next => setParam(chain.input.gain, dbToGain(LISTEN_BOOST_DB[next]), context),
    setMuted: next => setParam(chain.output.gain, next ? 0 : 1, context),
    disconnect: () => {
      for (const node of [source, ...chain.nodes]) node.disconnect()
      analyser?.disconnect()
    }
  }
}

type AudioSessionNavigator = Navigator & { audioSession?: { type: string } }

const isIOSWebKit = (): boolean =>
  /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

/**
 * Lets Web Audio play with the iPhone's ring/silent switch on silent, as the
 * media element did: 'playback' where Safari has the Audio Session API, and
 * 'auto' again when the monitor is done. False on iOS without the API, where
 * Web Audio would go quiet on silent, so the caller keeps the element instead.
 */
export const setPlaybackAudioSession = (playback: boolean): boolean => {
  if (typeof navigator === 'undefined') return true
  const session = (navigator as AudioSessionNavigator).audioSession
  if (!session) return !isIOSWebKit()
  try {
    session.type = playback ? 'playback' : 'auto'
  } catch {
    return !isIOSWebKit()
  }
  return true
}

/**
 * A fresh AudioContext, or null where Web Audio is missing or would obey the
 * silent switch (the element plays instead, without the boost).
 */
export const createListenContext = (): AudioContext | null => {
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!setPlaybackAudioSession(true)) return null
  try {
    return new Ctor({ latencyHint: 'playback' })
  } catch {
    setPlaybackAudioSession(false)
    return null
  }
}
