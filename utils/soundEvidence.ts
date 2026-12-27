// Proof that a room's sound is really reaching this phone, rather than that a
// connection for it exists. The same rule as the iOS app's drop alarm: neither
// arriving bytes nor loudness is enough alone, because a connection can stay up
// with nothing arriving, and a dead microphone still sends encoded silence.
// One of these per room; it doesn't matter whether the room is being heard.

/** How long sound may pause before it counts as stopped. */
export const ARRIVAL_WINDOW_MS = 3_000
/** How long only digital silence may arrive before the microphone counts as dead. */
export const MICROPHONE_WINDOW_MS = 10_000
/** How long a room may go unheard before the parent is warned. */
export const WARN_AFTER_MS = 30_000
/**
 * The peak (1 is full scale) a live microphone exceeds even in a silent room.
 * Sound arrives as 16-bit samples: a dead microphone decodes to exact zeros, or
 * to what roomPeak() makes zeros, and noise at -88 dBFS, like an iPad's in a silent room
 * without automatic gain, peaks at several steps of 1/32767.
 */
export const MICROPHONE_FLOOR = 0.5 / 32767

/**
 * The peak of a room. Encoded, the zeros of a dead microphone may come out as a
 * constant 1/32767 (from Safari on the iPad), which would pass for a very quiet
 * room. What the iPad `said` of its microphone, which it does only on the home
 * Wi-Fi, counts for more than what was decoded.
 */
export const roomPeak = (decoded: number | null, said: number | null): number | null => {
  if (said !== null) return said > 0 ? 1 : 0
  return decoded !== null && decoded < 1.5 / 32767 ? 0 : decoded
}

export interface SoundReceived {
  /** Bytes of encoded sound so far. */
  bytes: number
  /** The loudest just now, before any volume or mute on this device; null if it can't be measured. */
  peak: number | null
}

export type Microphone = 'live' | 'dead' | 'unknown'

export interface SoundEvidence {
  /** One look at the sound received so far, at `now` (ms). Null: there is no sound track. */
  record(sample: SoundReceived | null, now: number): void
  isArriving(now: number): boolean
  /** What is known of the microphone. Unknown until it is heard, and wherever loudness can't be measured. */
  microphone(now: number): Microphone
}

export const createSoundEvidence = (): SoundEvidence => {
  let previousBytes = 0
  let lastArrival: number | null = null
  let silentSince: number | null = null
  /** Something louder than digital silence came, and nothing since has put it in doubt. */
  let heard = false

  const isArriving = (now: number): boolean => lastArrival !== null && now - lastArrival <= ARRIVAL_WINDOW_MS

  return {
    record(sample, now) {
      if (!sample) {
        lastArrival = null
        silentSince = null
        heard = false
        return
      }
      // Compared with the last count even after a gap in the looks, so bytes
      // counted long ago never pass for new ones. Fewer than before is a new
      // stream, which proves nothing yet.
      if (sample.bytes > previousBytes) lastArrival = now
      previousBytes = sample.bytes
      if (sample.peak === null || !isArriving(now)) {
        silentSince = null
        heard = false
      } else if (sample.peak > MICROPHONE_FLOOR) {
        silentSince = null
        heard = true
      } else {
        silentSince ??= now
      }
    },
    isArriving,
    microphone: now => {
      if (silentSince !== null && now - silentSince >= MICROPHONE_WINDOW_MS) return 'dead'
      return heard ? 'live' : 'unknown'
    }
  }
}
