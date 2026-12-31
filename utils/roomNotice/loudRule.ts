// Whether a room is loud: crying that lasts about 10 seconds, or any other noise
// that goes on for at least 30. The iPhone app's rule (LoudRule.swift, LoudAlerts.swift
// and PitchDetector in ios/MonitorCore, which say why), for a nursery iPad that
// listens by itself. Change both together: tests/roomNoticeSound.test.ts has the same cases.

/** A tenth of a second of a room's sound. */
export interface SoundMoment {
  /** How loud it is without its low rumble, in dB (0 is full scale). */
  level: number
  /** It has the clear, high pitch of a cry. Laughter, a cat or a high voice can have it too. */
  cryLike: boolean
}
export type LoudSound = 'crying' | 'noise'

/** Below this nothing is loud, however quiet the room was. */
const MINIMUM = -50
const CRY_MARGIN = 8
const NOISE_MARGIN = 10
const BACKGROUND_MOMENTS = 60
/** This many of a second's ten moments make it a loud second. */
const SHARE = 3
const CRY = { seconds: 6, of: 20 }
const NOISE = { seconds: 30, of: 45 }
const WARM_UP_SECONDS = 10
const STEADY_SECONDS = 60
const USUAL_MINUTES = 120

const PITCHES = { from: 250, to: 800 }
const SEARCHED = { from: 80, to: 1000 }
const CLEARNESS = 0.6
/** Enough for a cry, and a sixth of the work. */
const WANTED_RATE = 8000

/** By pitch alone: a cry repeats itself clearly, 250 to 800 times a second. */
export const isCryLike = (samples: Float32Array, rate: number): boolean => {
  const shortest = Math.floor(rate / SEARCHED.to)
  const longest = Math.floor(rate / SEARCHED.from)
  if (shortest < 1 || samples.length <= 2 * longest) return false
  const likeness = new Float32Array(longest + 1)
  for (let lag = 0; lag <= longest; lag = lag === 0 ? shortest : lag + 1) {
    let sum = 0
    for (let index = 0; index < samples.length - lag; index++) sum += samples[index] * samples[index + lag]
    likeness[lag] = sum / (samples.length - lag)
  }
  const best = likeness.subarray(shortest).reduce((most, value) => Math.max(most, value), -Infinity)
  if (likeness[0] <= 0 || best < CLEARNESS * likeness[0]) return false
  // Every multiple of a repeat is one too: the shortest that is nearly as clear is the pitch.
  let lag = shortest
  while (likeness[lag] < 0.9 * best) lag++
  while (lag < longest && likeness[lag + 1] > likeness[lag]) lag++
  const pitch = rate / lag
  return pitch >= PITCHES.from && pitch <= PITCHES.to
}

const slower = (samples: Float32Array, step: number): Float32Array => {
  const out = new Float32Array(Math.floor(samples.length / step))
  for (let index = 0; index < out.length; index++) {
    let sum = 0
    for (let at = index * step; at < (index + 1) * step; at++) sum += Number.isFinite(samples[at]) ? samples[at] : 0
    out[index] = sum / step
  }
  return out
}

/** The same tenth of a second twice: without what is below 400 Hz (a fan, a lorry), and below 200 Hz. */
export const soundMoment = (forLevel: Float32Array, forPitch: Float32Array, rate: number): SoundMoment => {
  const step = Math.max(1, Math.floor(rate / WANTED_RATE))
  const samples = slower(forLevel, step)
  const energy = samples.reduce((sum, value) => sum + value * value, 0) / Math.max(1, samples.length)
  const level = 10 * Math.log10(Math.max(energy, 1e-14))
  // A pitch in what is far too quiet to count is not worth looking for.
  return { level, cryLike: level > MINIMUM && isCryLike(slower(forPitch, step), rate / step) }
}

/** What `share` of the levels stay under. */
const levelOf = (levels: readonly number[], share: number): number => {
  const sorted = [...levels].sort((one, other) => one - other)
  const place = (sorted.length - 1) * share
  const below = sorted[Math.floor(place)]
  return below + (sorted[Math.min(Math.floor(place) + 1, sorted.length - 1)] - below) * (place % 1)
}

export const createLoudRule = () => {
  let waiting: SoundMoment[] = []
  let levels: number[] = []
  /** The quietest moment of each second. */
  let lows: number[] = []
  /** The highest steady level of each minute. */
  let minutes: number[] = []
  let secondsInMinute = 0
  let known = 0
  let crying: boolean[] = []
  let noisy: boolean[] = []
  let sound: LoudSound | null = null

  const remember = (steady: number): void => {
    if (!minutes.length || secondsInMinute === 60) {
      minutes = [...minutes, steady].slice(-USUAL_MINUTES)
      secondsInMinute = 0
    } else minutes[minutes.length - 1] = Math.max(minutes[minutes.length - 1], steady)
    secondsInMinute++
  }

  const second = (moments: SoundMoment[]): void => {
    levels = [...levels, ...moments.map(moment => moment.level)].slice(-BACKGROUND_MOMENTS)
    lows = [...lows, Math.min(...moments.map(moment => moment.level))].slice(-STEADY_SECONDS)
    known++
    const floor = levelOf(levels, 0.2)
    const steady = levelOf(lows, 0.1)
    // Only a whole minute is worth remembering.
    if (lows.length === STEADY_SECONDS) remember(steady)
    const usual = minutes.length ? Math.max(...minutes) : steady
    const isKnown = known > WARM_UP_SECONDS
    const cryFrom = Math.max(Math.min(floor, steady) + CRY_MARGIN, MINIMUM)
    const noiseFrom = Math.max(Math.min(floor, usual) + NOISE_MARGIN, MINIMUM)
    crying = [...crying, isKnown && moments.filter(moment => moment.cryLike && moment.level > cryFrom).length >= SHARE].slice(-CRY.of)
    noisy = [...noisy, isKnown && moments.filter(moment => moment.level > noiseFrom).length >= SHARE].slice(-NOISE.of)
    sound = crying.filter(Boolean).length >= CRY.seconds ? 'crying' : noisy.filter(Boolean).length >= NOISE.seconds ? 'noise' : null
  }

  return {
    /** What was heard since the last call, however much that is. */
    hear: (moments: readonly SoundMoment[]): void => {
      waiting.push(...moments)
      while (waiting.length >= 10) second(waiting.splice(0, 10))
    },
    /** The room wasn't heard for a while. What it usually sounds like still holds, the rest doesn't. */
    forgetRecent: (): void => {
      [waiting, levels, lows, crying, noisy] = [[], [], [], [], []]
      secondsInMinute = 0
      known = 0
      sound = null
    },
    sound: (): LoudSound | null => sound
  }
}
