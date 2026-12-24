// Proof that a room's picture is moving, rather than that a video track exists.
// Counts the frames the element has shown: its `currentTime` keeps advancing
// while a picture is frozen.

/** How long without one new frame before a picture counts as frozen. A nursery sends at least 5 a second. */
export const FROZEN_AFTER_MS = 5_000
/** Looks further apart than this say nothing about the time between: the page was asleep or stuck. */
const LATE_LOOK_MS = 3_000

/**
 * waiting: a track is there, but no new frame yet. missing: and none ever came.
 * frozen: what is on screen is old.
 */
export type PictureState = 'waiting' | 'moving' | 'missing' | 'frozen'

export interface PictureEvidence {
  /** One look at the frames shown so far (null where the browser doesn't count them). */
  look(frames: number | null, paused: boolean, now: number): PictureState
  /** The page was away, so frames may rightly have stopped: give them time to come back. */
  returned(): void
}

/** One per track. */
export const createPictureEvidence = (): PictureEvidence => {
  let state: PictureState = 'waiting'
  let baseline: number | null = null
  let shown = false
  let since: number | null = null
  let lastLook = 0

  return {
    look(frames, paused, now) {
      const late = since === null || now - lastLook > LATE_LOOK_MS
      lastLook = now
      // Not counted by this browser: only a pause can be told.
      const fresh = !late && !paused && (frames === null || (baseline !== null && frames > baseline))
      // Fewer than before is a new stream, which proves nothing yet.
      baseline = frames
      if (fresh) {
        shown = true
        since = now
        state = 'moving'
      } else if (late) {
        since = now
        if (state === 'moving') state = 'waiting'
      } else if ((paused && state === 'moving') || now - since! >= FROZEN_AFTER_MS) {
        state = shown ? 'frozen' : 'missing'
      }
      return state
    },
    returned() {
      since = null
      state = 'waiting'
    }
  }
}
