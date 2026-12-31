import { soundMoment, type SoundMoment } from '../../utils/roomNotice/loudRule'

/** The same numbers on every run. */
export const seeded = (seed = 1) => (): number => {
  seed = (seed + 0x6D2B79F5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}

const RATE = 16_000
const amplitude = (level: number): number => 10 ** (level / 20)

/** Second-order Butterworth, as HighPass in SoundMoments.swift. */
const highPass = (frequency: number) => {
  const w = 2 * Math.PI * frequency / RATE
  const alpha = Math.sin(w) / Math.SQRT2
  const scale = 1 + alpha
  const b = (1 + Math.cos(w)) / 2 / scale
  let [one, two] = [0, 0]
  return (x: number): number => {
    const y = b * x + one
    one = -2 * b * x + 2 * Math.cos(w) / scale * y + two
    two = b * x - (1 - alpha) / scale * y
    return y
  }
}

interface Second { noise?: number; pitch?: number; level?: number; on?: (at: number) => boolean }

/** Sounds made here, second by second. */
export const createSound = (seed = 1) => {
  const random = seeded(seed)
  const [forLevel, forPitch] = [highPass(400), highPass(200)]
  let time = 0
  /** White noise at `noise` dB, and on top of it a voice of that `pitch`, or more noise: how loud, and whether it sounds now. */
  const second = ({ noise = -65, pitch = 0, level = -20, on = () => false }: Second = {}): SoundMoment[] =>
    Array.from({ length: 10 }, () => {
      const [levels, pitches] = [new Float32Array(RATE / 10), new Float32Array(RATE / 10)]
      for (let index = 0; index < levels.length; index++) {
        const at = time++ / RATE
        let value = (random() * 2 - 1) * 1.732 * amplitude(noise)
        if (on(at % 1)) {
          if (pitch > 0) {
            const turn = 2 * Math.PI * pitch * at + 3 * Math.sin(2 * Math.PI * 5 * at)
            for (let part = 1; part <= 4; part++) value += Math.sin(turn * part) / part * amplitude(level)
          } else value += (random() * 2 - 1) * 1.732 * amplitude(level)
        }
        const heard = Math.max(-1, Math.min(1, value))
        levels[index] = forLevel(heard)
        pitches[index] = forPitch(heard)
      }
      return soundMoment(levels, pitches, RATE)
    })
  /** Noise without pauses, for tests of many minutes. */
  const steady = (level: number): SoundMoment[] =>
    Array.from({ length: 10 }, () => ({ level: level + random() * 3 - 1.5, cryLike: false }))
  return { second, steady }
}
