// Proof that a room's picture is moving, rather than that a video track exists.
// Counts the frames the element has shown: its `currentTime` keeps advancing
// while a picture is frozen.

/** How long without one new frame before a picture counts as frozen. A nursery sends at least 5 a second. */
export const FROZEN_AFTER_MS = 5_000
/**
 * How long a picture that had stopped must keep giving new frames before it
 * counts as moving again. Starting a paused video shows a few old frames at once.
 */
const MOVES_AGAIN_MS = 1_500
/** Looks further apart than this say nothing about the time between: the page was asleep or stuck. */
const LATE_LOOK_MS = 3_000

/**
 * waiting: a track is there, but no new frame yet. missing: and none ever came.
 * frozen: what is on screen is old. unchecked: there is a picture, but this
 * browser doesn't count its frames, so nobody can say whether it moves.
 */
export type PictureState = 'waiting' | 'moving' | 'missing' | 'frozen' | 'unchecked'

export interface PictureLook {
  /** Frames shown so far; null where the browser has no way to count them. */
  frames: number | null
  /** The element has something to show. */
  picture: boolean
  paused: boolean
}

export interface PictureEvidence {
  look(seen: PictureLook, now: number): PictureState
  /** The page was away, so frames may rightly have stopped: give them time to come back. */
  returned(): void
}

/** One per track. */
export const createPictureEvidence = (): PictureEvidence => {
  let state: PictureState = 'waiting'
  let baseline: number | null = null
  let counted = false
  let shown = false
  let since: number | null = null
  let lastLook = 0
  // It has been frozen or missing, and hasn't proved since that it moves.
  let stopped = false
  let firstAgain: number | null = null
  let lastAgain = 0
  const movesAgain = (now: number): boolean => {
    if (firstAgain === null || now - lastAgain >= FROZEN_AFTER_MS) firstAgain = now
    lastAgain = now
    return now - firstAgain >= MOVES_AGAIN_MS
  }

  return {
    look({ frames, picture, paused }, now) {
      const late = since === null || now - lastLook > LATE_LOOK_MS
      lastLook = now
      const fresh = !late && !paused && frames !== null && baseline !== null && frames > baseline
      // Fewer than before is a new stream, which proves nothing yet.
      baseline = frames
      if (frames) counted = true
      if (picture || fresh) shown = true
      if (late || paused) firstAgain = null
      if (fresh && (!stopped || movesAgain(now))) {
        stopped = false
        firstAgain = null
        since = now
        return state = 'moving'
      }
      if (late) {
        since = now
        return state = state === 'frozen' ? state : 'waiting'
      }
      const live = state === 'moving' || state === 'unchecked'
      if (!(paused && live) && now - since! < FROZEN_AFTER_MS) return state
      stopped = true
      if (!shown) return state = 'missing'
      // Never one frame counted, though there is a picture: the count is what's missing.
      return state = counted || paused ? 'frozen' : 'unchecked'
    },
    returned() {
      since = null
      state = 'waiting'
    }
  }
}
