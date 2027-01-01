// The ambient sound engine: white/pink/brown noise plus rain, ocean, fan, wind
// and a soft heartbeat. Like the chime (utils/chime.ts) the noise family and the
// nature approximations are *synthesized* with the Web Audio API, so they ship no
// audio asset, loop forever without a seam, and work fully offline. Optional CC0
// recordings can be layered in later per sound (see `assetUrl` in SOUND_DEFS): a
// recording is preferred when present and reachable, otherwise the synthesized
// approximation always plays, so a sound is never silent.
//
// The graph is always:  source subgraph → bus → master → destination
//                                          bus → analyser (feeds the sound icons)
// The master owns the user's volume. A sound that begins while another goes out
// gets a bus and a master of its own, so neither changes the other's volume.
//
// iOS autoplay: playback always *starts* from a user tap (picking a sound), so
// the unlock is the easy case. We still reuse the chime's prime() idea so a later
// programmatic operation (the sleep-timer fade, a resume after backgrounding)
// stays unlocked. Everything degrades to a silent no-op when Web Audio is
// missing or blocked — a bedside app must never throw because a sound failed.

import type { AmbientSoundId } from '../types'

const RESUME_TIMEOUT_MS = 400

export const resumeTimeout = (): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, RESUME_TIMEOUT_MS))

// A wider view of AudioContext than the chime needs. Kept local so the chime's
// narrow type (and its test fake) stay untouched.
export type AmbientAudioContext = Pick<
  AudioContext,
  | 'state'
  | 'currentTime'
  | 'sampleRate'
  | 'destination'
  | 'resume'
  | 'close'
  | 'createGain'
  | 'createBufferSource'
  | 'createBuffer'
  | 'createBiquadFilter'
  | 'createOscillator'
  | 'decodeAudioData'
> & {
  // Optional so a context without an analyser (and the test fakes) still plays;
  // the sound icons simply stay still.
  createAnalyser?: AudioContext['createAnalyser']
  // Optional for the same reason: without it, interruptions are only noticed
  // when the page becomes visible again.
  addEventListener?: (type: 'statechange', listener: () => void) => void
}

// iOS Safari moves a context to `interrupted` (not in the TS lib yet) during a
// phone call, Siri or an alarm, and may leave it there, or `suspended`, after
// the interruption ends. Anything but `running` or `closed` can be resumed.
export const isResumableState = (state: string): boolean =>
  state !== 'running' && state !== 'closed'

export type AmbientStateListener = (state: string) => void

export type AmbientContextFactory = () => AmbientAudioContext | null

export const defaultAmbientContextFactory: AmbientContextFactory = () => {
  if (typeof window === 'undefined') {
    return null
  }

  const Ctor = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) {
    return null
  }

  try {
    return new Ctor() as AmbientAudioContext
  } catch {
    return null
  }
}

// prime()/play() resolve false only when audio is blocked pending a user
// gesture (the context exists but isn't running), so the caller can ask for a
// tap. With no Web Audio at all there is nothing to unlock, so they resolve true.
export interface AmbientPlayer {
  prime: () => Promise<boolean>
  /** Comes in over `fadeSeconds`, at the volume `to`, while what played before goes out as loud as it was. */
  play: (id: AmbientSoundId, fadeSeconds?: number, to?: number) => Promise<boolean>
  stop: () => Promise<void>
  /** At once, also for what still goes out. `step`: one of many on a slow way, which leaves that alone. */
  setVolume: (volume: number, step?: boolean) => void
  fadeOutAndStop: (seconds: number) => Promise<void>
  isPlaying: () => boolean
  currentId: () => AmbientSoundId | null
  // Copy the live spectrum and waveform (before the volume control) into the
  // given arrays for the sound icons. False when nothing can be read: no
  // analyser, or nothing playing.
  readAudio: (frequency: Uint8Array, timeDomain: Float32Array) => boolean
  sampleRate: () => number
  // Try to bring an interrupted or suspended context back without replaying.
  // True when audio is running (or there is no Web Audio at all); false when it
  // still needs a user gesture.
  resume: () => Promise<boolean>
  // Called with the context's new state whenever it changes (e.g. iOS
  // interrupts it for a call). Returns an unsubscribe function.
  onStateChange: (listener: AmbientStateListener) => () => void
  dispose: () => Promise<void>
}

// Analyser size: 512 gives 256 bins (~86 Hz each at 44.1 kHz), plenty for a
// handful of icon levels and cheap to read 20 times a second.
export const ANALYSER_FFT_SIZE = 512

export interface AmbientDeps {
  factory?: AmbientContextFactory
  // Fetch a recording's bytes. Injectable so the recording path is testable.
  loadArrayBuffer?: (url: string) => Promise<ArrayBuffer>
  // Resolve a sound to its recording URL, or undefined for synth-only.
  assetUrlFor?: (id: AmbientSoundId) => string | undefined
}

// ─── UI catalog ──────────────────────────────────────────────────────────────
// Metadata for the sound picker. `icon` maps to SoundIcon.vue glyphs.

export type SoundIconName = 'noise' | 'rain' | 'ocean' | 'fan' | 'wind' | 'heart'

export interface AmbientSoundMeta {
  id: AmbientSoundId
  label: string
  icon: SoundIconName
}

export const AMBIENT_SOUNDS: readonly AmbientSoundMeta[] = [
  { id: 'white', label: 'White noise', icon: 'noise' },
  { id: 'pink', label: 'Pink noise', icon: 'noise' },
  { id: 'brown', label: 'Brown noise', icon: 'noise' },
  { id: 'rain', label: 'Rain', icon: 'rain' },
  { id: 'ocean', label: 'Ocean', icon: 'ocean' },
  { id: 'fan', label: 'Fan', icon: 'fan' },
  { id: 'wind', label: 'Wind', icon: 'wind' },
  { id: 'heartbeat', label: 'Heartbeat', icon: 'heart' }
]

// ─── Noise generation (pure, unit-tested directly) ─────────────────────────────

// Center to remove any DC offset, then scale so the loudest sample sits at ~0.9.
// DC removal is what lets a finite noise buffer loop with no click at the seam.
const finalize = (data: Float32Array): Float32Array => {
  const length = data.length
  if (length === 0) {
    return data
  }

  let sum = 0
  for (let i = 0; i < length; i++) {
    sum += data[i]
  }
  const mean = sum / length

  let peak = 0
  for (let i = 0; i < length; i++) {
    data[i] -= mean
    const magnitude = Math.abs(data[i])
    if (magnitude > peak) {
      peak = magnitude
    }
  }

  if (peak > 0) {
    const scale = 0.9 / peak
    for (let i = 0; i < length; i++) {
      data[i] *= scale
    }
  }

  return data
}

export const generateWhite = (length: number): Float32Array => {
  const data = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    data[i] = Math.random() * 2 - 1
  }
  return finalize(data)
}

// Paul Kellet's economy pink-noise filter: a good 1/f spectrum for a few adds.
export const generatePink = (length: number): Float32Array => {
  const data = new Float32Array(length)
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1
    b0 = 0.99886 * b0 + white * 0.0555179
    b1 = 0.99332 * b1 + white * 0.0750759
    b2 = 0.96900 * b2 + white * 0.1538520
    b3 = 0.86650 * b3 + white * 0.3104856
    b4 = 0.55000 * b4 + white * 0.5329522
    b5 = -0.7616 * b5 - white * 0.0168980
    data[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362
    b6 = white * 0.115926
  }
  return finalize(data)
}

// Brown (red) noise: integrated white, gently leaked so it can't wander off.
export const generateBrown = (length: number): Float32Array => {
  const data = new Float32Array(length)
  let last = 0
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1
    last = (last + 0.02 * white) / 1.02
    data[i] = last * 3.5
  }
  return finalize(data)
}

// A looping heartbeat: a "lub-dub" of two low sine thumps per ~1.05s beat, baked
// into a buffer so it needs no JS timer and stays in the unified graph.
const generateHeartbeat = (length: number, sampleRate: number): Float32Array => {
  const data = new Float32Array(length)
  const thump = (startSec: number, freq: number, amp: number): void => {
    const start = Math.floor(startSec * sampleRate)
    const durationSamples = Math.floor(0.18 * sampleRate)
    for (let i = 0; i < durationSamples && start + i < length; i++) {
      const t = i / sampleRate
      const envelope = Math.exp(-t * 22)
      data[start + i] += Math.sin(2 * Math.PI * freq * t) * amp * envelope
    }
  }
  // One beat per buffer (buffer length defines the tempo when looped).
  thump(0.0, 58, 0.9) // lub
  thump(0.17, 46, 0.6) // dub
  return data
}

type NoiseKind = 'white' | 'pink' | 'brown'

const generateNoise = (kind: NoiseKind, length: number): Float32Array => {
  switch (kind) {
    case 'white':
      return generateWhite(length)
    case 'pink':
      return generatePink(length)
    case 'brown':
      return generateBrown(length)
  }
}

// ─── Voice building ────────────────────────────────────────────────────────────

// An active sound: its own local gain (for declick / fade), the scheduled source
// nodes (buffer sources + any LFO oscillators), and the base gain we ramp from.
interface Voice {
  gain: GainNode
  sources: Array<AudioBufferSourceNode | OscillatorNode>
  baseGain: number
  // Its way in or out, in the context's time.
  ramp?: { at: number; until: number; from: number; to: number }
}

// A volume of its own, with the bus in front of it that voices feed. A sound
// that goes out keeps its outlet while the next one begins at another volume.
interface Outlet {
  bus: GainNode
  master: GainNode
  volume: number
}

interface FilterConfig {
  type: BiquadFilterType
  frequency: number
  Q?: number
}

interface LfoConfig {
  target: 'gain' | 'frequency'
  rate: number // Hz
  depth: number
}

// One noise stream in a layered nature sound: e.g. a bright modulated top over a
// low steady bed. Layering reads far more like real rain/ocean than a single
// filtered noise stream.
interface Layer {
  noise: NoiseKind
  gain: number
  filter?: FilterConfig
  lfo?: LfoConfig
}

const NOISE_SECONDS = 6
const HEARTBEAT_SECONDS = 1.05
// Long enough that a switch doesn't click.
const DECLICK_SECONDS = 0.04
const SILENT = 0.0001

export const createAmbientPlayer = (deps: AmbientDeps = {}): AmbientPlayer => {
  const factory = deps.factory ?? defaultAmbientContextFactory
  const loadArrayBuffer = deps.loadArrayBuffer
    ?? (async (url: string) => {
      const response = await fetch(url)
      return response.arrayBuffer()
    })
  const assetUrlFor = deps.assetUrlFor ?? (() => undefined)

  let context: AmbientAudioContext | null = null
  // Every voice feeds a bus; the bus feeds its master volume and, in
  // parallel, the analyser, so the icons see the sound regardless of volume.
  let outlet: Outlet | null = null
  let analyser: AnalyserNode | null = null
  let current: { id: AmbientSoundId; voice: Voice; outlet: Outlet } | null = null
  let going: Array<{ voice: Voice; outlet: Outlet }> = []
  let volume = 1
  let volumeChanges = 0
  let playToken = 0

  const noiseBuffers = new Map<NoiseKind, AudioBuffer>()
  const decodedBuffers = new Map<string, AudioBuffer>()
  const stateListeners = new Set<AmbientStateListener>()

  const ensureContext = (): AmbientAudioContext | null => {
    if (context) {
      return context
    }
    try {
      context = factory()
    } catch {
      context = null
    }
    const created = context
    if (created) {
      try {
        created.addEventListener?.('statechange', () => {
          if (context !== created) {
            return
          }
          for (const listener of stateListeners) {
            listener(String(created.state))
          }
        })
      } catch {
        // No state events: the visibility check still recovers audio.
      }
    }
    return context
  }

  const createOutlet = (ctx: AmbientAudioContext, level: number): Outlet => {
    const master = ctx.createGain()
    master.gain.setValueAtTime(level, ctx.currentTime)
    master.connect(ctx.destination)

    const bus = ctx.createGain()
    bus.gain.setValueAtTime(1, ctx.currentTime)
    bus.connect(master)

    try {
      if (!analyser) {
        analyser = ctx.createAnalyser?.() ?? null
        if (analyser) {
          analyser.fftSize = ANALYSER_FFT_SIZE
          analyser.smoothingTimeConstant = 0.6
        }
      }
      if (analyser) {
        bus.connect(analyser)
      }
    } catch {
      analyser = null
    }
    return { bus, master, volume: level }
  }

  const ensureOutlet = (ctx: AmbientAudioContext): Outlet => {
    outlet ??= createOutlet(ctx, volume)
    return outlet
  }

  // For a sound that begins at this volume at once, wherever the one before
  // it is, or is on its way to.
  const outletAt = (ctx: AmbientAudioContext, level: number): Outlet => {
    const now = ctx.currentTime
    going = going.filter(({ voice }) => voice.ramp && voice.ramp.until > now)
    if (!outlet || current || going.length) {
      outlet = createOutlet(ctx, level)
    } else {
      outlet.volume = level
      outlet.master.gain.cancelScheduledValues(now)
      outlet.master.gain.setValueAtTime(level, now)
    }
    return outlet
  }

  const resumeIfNeeded = async (ctx: AmbientAudioContext): Promise<void> => {
    if (isResumableState(String(ctx.state))) {
      try {
        // Without a user gesture some browsers leave resume() pending forever,
        // so don't wait on it indefinitely.
        await Promise.race([ctx.resume(), resumeTimeout()])
      } catch {
        // Autoplay still blocked — callers check state before scheduling.
      }
    }
  }

  const noiseBuffer = (ctx: AmbientAudioContext, kind: NoiseKind): AudioBuffer => {
    const cached = noiseBuffers.get(kind)
    if (cached) {
      return cached
    }
    const length = Math.max(1, Math.floor(ctx.sampleRate * NOISE_SECONDS))
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate)
    buffer.getChannelData(0).set(generateNoise(kind, length))
    noiseBuffers.set(kind, buffer)
    return buffer
  }

  // A single looping buffer at a fixed gain — used for the flat noise family and
  // the pre-rendered heartbeat. Filtered/modulated sounds use startLayeredVoice.
  const startBufferVoice = (
    ctx: AmbientAudioContext,
    master: GainNode,
    buffer: AudioBuffer,
    baseGain: number
  ): Voice => {
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.loop = true

    const gain = ctx.createGain()
    gain.gain.setValueAtTime(baseGain, ctx.currentTime)
    source.connect(gain)
    gain.connect(master)
    source.start()

    return { gain, sources: [source], baseGain }
  }

  // Build a nature sound from several noise layers into one shared voice gain
  // (the fade/declick handle). Each layer is an independent noise stream, so
  // their peaks rarely align and the sum stays clear of clipping.
  const startLayeredVoice = (
    ctx: AmbientAudioContext,
    master: GainNode,
    layers: Layer[]
  ): Voice => {
    const voiceGain = ctx.createGain()
    voiceGain.gain.setValueAtTime(1, ctx.currentTime)
    voiceGain.connect(master)

    const sources: Array<AudioBufferSourceNode | OscillatorNode> = []

    for (const layer of layers) {
      const source = ctx.createBufferSource()
      source.buffer = noiseBuffer(ctx, layer.noise)
      source.loop = true

      const layerGain = ctx.createGain()
      layerGain.gain.setValueAtTime(layer.gain, ctx.currentTime)

      let head: AudioNode = source
      let modTarget: AudioParam = layerGain.gain

      if (layer.filter) {
        const node = ctx.createBiquadFilter()
        node.type = layer.filter.type
        node.frequency.setValueAtTime(layer.filter.frequency, ctx.currentTime)
        if (typeof layer.filter.Q === 'number') {
          node.Q.setValueAtTime(layer.filter.Q, ctx.currentTime)
        }
        source.connect(node)
        head = node
        if (layer.lfo?.target === 'frequency') {
          modTarget = node.frequency
        }
      }

      head.connect(layerGain)
      layerGain.connect(voiceGain)

      if (layer.lfo) {
        const osc = ctx.createOscillator()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(layer.lfo.rate, ctx.currentTime)
        const lfoGain = ctx.createGain()
        lfoGain.gain.setValueAtTime(layer.lfo.depth, ctx.currentTime)
        osc.connect(lfoGain)
        lfoGain.connect(modTarget)
        osc.start()
        sources.push(osc)
      }

      source.start()
      sources.push(source)
    }

    return { gain: voiceGain, sources, baseGain: 1 }
  }

  // Synthesized approximation for every sound, so there is always an offline
  // fallback. The noise family is flat; nature sounds layer a low bed under a
  // filtered/modulated top; heartbeat is a pre-rendered buffer.
  const buildSynthVoice = (
    ctx: AmbientAudioContext,
    master: GainNode,
    id: AmbientSoundId
  ): Voice => {
    switch (id) {
      case 'white':
      case 'pink':
      case 'brown':
        return startBufferVoice(ctx, master, noiseBuffer(ctx, id), 0.6)
      case 'rain':
        // Bright shimmering hiss over a low patter bed.
        return startLayeredVoice(ctx, master, [
          { noise: 'pink', gain: 0.4, filter: { type: 'highpass', frequency: 1800 }, lfo: { target: 'gain', rate: 0.9, depth: 0.08 } },
          { noise: 'brown', gain: 0.28, filter: { type: 'lowpass', frequency: 450 } }
        ])
      case 'ocean':
        // A slow swell washing in and out, over a deep steady bed.
        return startLayeredVoice(ctx, master, [
          { noise: 'brown', gain: 0.5, filter: { type: 'lowpass', frequency: 500, Q: 0.8 }, lfo: { target: 'gain', rate: 0.09, depth: 0.4 } },
          { noise: 'brown', gain: 0.22, filter: { type: 'lowpass', frequency: 200 } }
        ])
      case 'wind':
        // Gusting band-passed noise over a low howl.
        return startLayeredVoice(ctx, master, [
          { noise: 'pink', gain: 0.42, filter: { type: 'bandpass', frequency: 480, Q: 0.9 }, lfo: { target: 'frequency', rate: 0.13, depth: 320 } },
          { noise: 'brown', gain: 0.2, filter: { type: 'lowpass', frequency: 300 } }
        ])
      case 'fan':
        // Steady whir over a low motor hum.
        return startLayeredVoice(ctx, master, [
          { noise: 'pink', gain: 0.5, filter: { type: 'bandpass', frequency: 500, Q: 1.4 } },
          { noise: 'brown', gain: 0.24, filter: { type: 'lowpass', frequency: 180 } }
        ])
      case 'heartbeat': {
        const length = Math.max(1, Math.floor(ctx.sampleRate * HEARTBEAT_SECONDS))
        const buffer = ctx.createBuffer(1, length, ctx.sampleRate)
        buffer.getChannelData(0).set(generateHeartbeat(length, ctx.sampleRate))
        return startBufferVoice(ctx, master, buffer, 0.9)
      }
    }
  }

  const loadBuffer = async (ctx: AmbientAudioContext, url: string): Promise<AudioBuffer> => {
    const cached = decodedBuffers.get(url)
    if (cached) {
      return cached
    }
    const bytes = await loadArrayBuffer(url)
    const decoded = await ctx.decodeAudioData(bytes)
    decodedBuffers.set(url, decoded)
    return decoded
  }

  const gainNow = ({ baseGain, ramp }: Voice, now: number): number => ramp
    ? ramp.from + (ramp.to - ramp.from) * Math.min(1, Math.max(0, (now - ramp.at) / (ramp.until - ramp.at)))
    : baseGain

  const rampVoice = (voice: Voice, now: number, from: number, to: number, seconds: number): void => {
    voice.ramp = { at: now, until: now + seconds, from, to }
    voice.gain.gain.cancelScheduledValues(now)
    voice.gain.gain.setValueAtTime(from, now)
    voice.gain.gain.linearRampToValueAtTime(to, now + seconds)
  }

  // Ramp a voice to silence over `fadeSeconds` from where it is now, then stop
  // its sources. A short fade (≈40ms) de-clicks a switch; a long one is the
  // sleep-timer fade-out.
  const stopVoice = (ctx: AmbientAudioContext, voice: Voice, fadeSeconds: number): void => {
    const now = ctx.currentTime
    const seconds = Math.max(0.001, fadeSeconds)
    try {
      rampVoice(voice, now, Math.max(SILENT, gainNow(voice, now)), SILENT, seconds)
    } catch {
      // Ignore scheduling errors — we still stop the sources below.
    }
    for (const source of voice.sources) {
      try {
        source.stop(now + seconds)
      } catch {
        // Already stopped.
      }
    }
  }

  const stopCurrent = (ctx: AmbientAudioContext, fadeSeconds: number): void => {
    if (!current) {
      return
    }
    stopVoice(ctx, current.voice, fadeSeconds)
    going.push({ voice: current.voice, outlet: current.outlet })
    current = null
  }

  const prime = async (): Promise<boolean> => {
    const ctx = ensureContext()
    if (!ctx) {
      return true
    }
    await resumeIfNeeded(ctx)
    ensureOutlet(ctx)
    return ctx.state === 'running'
  }

  const play = async (id: AmbientSoundId, fadeSeconds = 0, to?: number): Promise<boolean> => {
    const ctx = ensureContext()
    if (!ctx) {
      return true
    }

    const token = ++playToken
    const changes = volumeChanges
    await resumeIfNeeded(ctx)
    if (ctx.state !== 'running') {
      return false
    }
    // A newer play()/stop() superseded us while awaiting the resume.
    if (token !== playToken) {
      return true
    }

    // Load the recording first, if there is one. This may await a fetch/decode,
    // so re-check the token before mutating state.
    let recording: AudioBuffer | null = null
    const url = assetUrlFor(id)
    if (url) {
      try {
        recording = await loadBuffer(ctx, url)
      } catch {
        // The synthesized one plays instead.
      }
      if (token !== playToken) {
        return true
      }
    }

    // Somebody may have changed the volume meanwhile: then that one counts.
    if (to !== undefined && changes === volumeChanges) {
      volume = Math.min(1, Math.max(0, to))
    }
    const out = outletAt(ctx, volume)
    const voice = recording
      ? startBufferVoice(ctx, out.bus, recording, 0.8)
      : buildSynthVoice(ctx, out.bus, id)

    // The new one comes in just as fast as all others go out, so that together
    // they are never louder than one of them.
    const now = ctx.currentTime
    const seconds = Math.max(DECLICK_SECONDS, fadeSeconds)
    if (fadeSeconds > 0 || current || going.length) {
      rampVoice(voice, now, SILENT, voice.baseGain, seconds)
    }
    for (const { voice: other } of going) {
      if (other.ramp && other.ramp.until > now + seconds) {
        stopVoice(ctx, other, seconds)
      }
    }
    stopCurrent(ctx, seconds)
    current = { id, voice, outlet: out }
    return true
  }

  const stop = (): Promise<void> => fadeOutAndStop(0)

  const fadeOutAndStop = async (seconds: number): Promise<void> => {
    playToken++
    if (context) {
      stopCurrent(context, Math.max(DECLICK_SECONDS, seconds))
    }
    current = null
  }

  const turnTo = (out: Outlet, level: number, now: number): void => {
    out.volume = level
    try {
      // A short glide avoids zipper noise on slider drags.
      out.master.gain.setTargetAtTime(level, now, 0.02)
    } catch {
      try {
        out.master.gain.setValueAtTime(level, now)
      } catch {
        // Give up silently.
      }
    }
  }

  const setVolume = (value: number, step = false): void => {
    volume = Math.min(1, Math.max(0, value))
    volumeChanges++
    if (!outlet || !context) {
      return
    }
    const now = context.currentTime
    turnTo(outlet, volume, now)
    // What goes out never gets louder, and quieter only if somebody wants it
    // quiet at once.
    for (const { outlet: other } of step ? [] : going) {
      if (other.volume > volume) {
        turnTo(other, volume, now)
      }
    }
  }

  const readAudio = (frequency: Uint8Array, timeDomain: Float32Array): boolean => {
    if (!analyser || !current) {
      return false
    }
    try {
      analyser.getByteFrequencyData(frequency)
      analyser.getFloatTimeDomainData(timeDomain)
      return true
    } catch {
      return false
    }
  }

  const resume = async (): Promise<boolean> => {
    const ctx = context
    if (!ctx) {
      return true
    }
    await resumeIfNeeded(ctx)
    return ctx.state === 'running'
  }

  const onStateChange = (listener: AmbientStateListener): (() => void) => {
    stateListeners.add(listener)
    return () => {
      stateListeners.delete(listener)
    }
  }

  const dispose = async (): Promise<void> => {
    playToken++
    current = null
    going = []
    outlet = null
    analyser = null
    noiseBuffers.clear()
    decodedBuffers.clear()
    const ctx = context
    context = null
    if (ctx) {
      try {
        await ctx.close()
      } catch {
        // Already closed.
      }
    }
  }

  return {
    prime,
    play,
    stop,
    setVolume,
    fadeOutAndStop,
    isPlaying: () => current !== null,
    currentId: () => current?.id ?? null,
    readAudio,
    sampleRate: () => context?.sampleRate ?? 44_100,
    resume,
    onStateChange,
    dispose
  }
}
