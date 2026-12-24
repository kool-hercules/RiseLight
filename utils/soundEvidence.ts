import type { SoundReceived } from './roomSource'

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
 * The level (1 is full scale) a live microphone exceeds even in a silent room.
 * Browsers work it out from the peaks of 16-bit samples, so a dead microphone
 * reads as zero or a single step (1/32767), and anything above that is noise
 * a dead one can't make.
 */
export const MICROPHONE_FLOOR = 1.5 / 32767

export interface SoundEvidence {
  /** One look at the sound received so far, at `now` (ms). Null: there is no sound track. */
  record(sample: SoundReceived | null, now: number): void
  isArriving(now: number): boolean
  isMicrophoneDead(now: number): boolean
}

export const createSoundEvidence = (): SoundEvidence => {
  let previous: SoundReceived | null = null
  let lastArrival: number | null = null
  let silentSince: number | null = null

  const isArriving = (now: number): boolean => lastArrival !== null && now - lastArrival <= ARRIVAL_WINDOW_MS

  return {
    record(sample, now) {
      const before = previous
      previous = sample
      if (!sample) {
        lastArrival = null
        silentSince = null
        return
      }
      // Fewer bytes than before is a new stream, which proves nothing yet.
      if (sample.bytes > (before?.bytes ?? 0)) lastArrival = now
      const energy = (sample.energy ?? NaN) - (before?.energy ?? 0)
      const seconds = (sample.seconds ?? NaN) - (before?.seconds ?? 0)
      // Nothing decoded, or a browser that doesn't say: no judgement on the microphone.
      if (!(seconds > 0) || !(energy >= 0) || !isArriving(now)) silentSince = null
      else if (Math.sqrt(energy / seconds) > MICROPHONE_FLOOR) silentSince = null
      else silentSince ??= now
    },
    isArriving,
    isMicrophoneDead: now => silentSince !== null && now - silentSince >= MICROPHONE_WINDOW_MS
  }
}
