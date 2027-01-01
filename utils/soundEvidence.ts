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
/** How long the sound may be lost before it rings, where someone turned that on. */
export const RING_AFTER_MS = 120_000
/** How long real sound must last to end a loss. The same number as the iOS app's (DropAlertTimer.swift). */
export const STEADY_MS = 10_000
/** What the iPad says of its microphone may still be about a sound that was just played. */
export const LEVEL_LAG_MS = 5_000
/** Looks further apart than this: the phone had stopped the page. */
export const STOPPED_AFTER_MS = 10_000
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
  /**
   * A parent talks to the room, and its iPad sends something else instead of the
   * microphone (utils/talk). That it arrives proves the connection, and nothing
   * it sounds like says anything about the room, good or bad. Only the iPad can
   * tell: `alive` if it hears that its microphone works. Without its word it
   * counts as one that gives nothing.
   */
  covered?: 'alive' | 'unknown'
  /**
   * What this device makes of it, where that can be told. `plays`: real sound
   * came out just now. `silent`: for sure none does, although it arrives.
   * `quiet` and `loud`: what the iPad says of its room; a nearly silent one may
   * come out as nothing, a loud one can't. `zeros`: that is what was measured just now.
   */
  speaker?: { plays: boolean; silent: boolean; quiet?: boolean; loud?: boolean; zeros?: boolean }
}

export type Microphone = 'live' | 'dead' | 'unknown'

export interface SoundEvidence {
  /** One look at the sound received so far, at `now` (ms). Null: there is no sound track. */
  record(sample: SoundReceived | null, now: number): void
  isArriving(now: number): boolean
  /** The latest look found real sound: louder than digital silence, or arriving where loudness can't be measured. */
  isReal(): boolean
  /** What is known of the microphone. Unknown until it is heard, and wherever loudness can't be measured. */
  microphone(now: number): Microphone
}

export const createSoundEvidence = (): SoundEvidence => {
  let previousBytes = 0
  let lastArrival: number | null = null
  let silentSince: number | null = null
  let looked = 0
  /** Something louder than digital silence came, and nothing since has put it in doubt. */
  let heard = false
  let real = false

  const isArriving = (now: number): boolean => lastArrival !== null && now - lastArrival <= ARRIVAL_WINDOW_MS

  return {
    record(sample, now) {
      real = false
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
      const passed = now - looked
      looked = now
      if (sample.covered === 'alive' && isArriving(now)) {
        if (silentSince !== null) silentSince += passed
        return
      }
      const peak = sample.covered ? 0 : sample.peak
      real = isArriving(now) && (peak === null || peak > MICROPHONE_FLOOR)
      if (peak === null || !isArriving(now)) {
        silentSince = null
        heard = false
      } else if (peak > MICROPHONE_FLOOR) {
        silentSince = null
        heard = true
      } else {
        silentSince ??= now
      }
    },
    isArriving,
    isReal: () => real,
    microphone: now => {
      if (silentSince !== null && now - silentSince >= MICROPHONE_WINDOW_MS) return 'dead'
      return heard ? 'live' : 'unknown'
    }
  }
}

/**
 * Since when a room has been lost, for the ring. Kept apart from the warning,
 * because a moment of sound now and then must not start the 2 minutes over: only
 * sound that lasts `STEADY_MS` does. `begin`: when the room began to be watched.
 */
export const createLossCount = (begin: number) => {
  let from = begin
  let looked = begin
  /** How much of the time since `from` had no sound. */
  let gone = 0
  let stretchFrom = 0
  let lastReal: number | null = null
  // The first sound ever, or after the page was stopped: nothing before it is
  // known to have been a loss.
  let fresh = true
  /** This stretch of sound ends the loss before it, however short it is. */
  let ends = false
  return {
    /** Returns whether there is no loss any more: sound has stayed, or the first came. */
    look(real: boolean, now: number): boolean {
      const passed = now - looked
      looked = now
      if (passed >= STOPPED_AFTER_MS) fresh = true
      const paused = lastReal === null || now - lastReal > ARRIVAL_WINDOW_MS
      if (!real) {
        if (paused) gone += passed
        return false
      }
      if (paused) {
        stretchFrom = now
        ends = fresh
        fresh = false
      }
      const over = ends || now - stretchFrom >= STEADY_MS
      if (over) {
        from = now
        gone = 0
      }
      lastReal = now
      return over
    },
    /** Nothing could be known since the last look: as if that time hadn't passed. */
    hold(now: number): void {
      const passed = now - looked
      looked = now
      from += passed
      stretchFrom += passed
      if (lastReal !== null) lastReal += passed
    },
    /** Null while there is sound, or when most of the time there was. */
    since(now: number): number | null {
      if (lastReal !== null && now - lastReal <= ARRIVAL_WINDOW_MS) return null
      return gone * 2 >= now - from - ARRIVAL_WINDOW_MS ? from : null
    }
  }
}

/**
 * From when a sound may have been missed. That can be long after the last one
 * was played: a nearly silent room has nothing to miss.
 */
export const createMissed = (begin: number) => {
  let fine = begin
  let from: number | null = null
  return {
    /** `fine`: nothing was missed up to `now`. `unsure`: the next looks say. `over`: what was missed before is no longer told. */
    look(found: 'fine' | 'missed' | 'unsure', now: number, over: boolean): void {
      if (over) from = null
      if (found === 'missed') from ??= fine
      else if (found === 'fine' && from === null) fine = now
    },
    since: (): number => from ?? fine
  }
}
