import { createLoudRule, type LoudSound, type SoundMoment } from './loudRule'
import { createPace, LOST_MS } from './pace'

export const MOMENT_MS = 100
/** Not heard for this long, the room's last minute says nothing any more. As on the iPhone (LoudWatch). */
const FORGET_MS = 10_000

/**
 * The loud-room rule, and whether the room is really heard. The rule takes ten moments for
 * a second, so it counts only while about as many come as time passes.
 *
 * One difference from the iPhone's LoudWatch, which tells of a loud room again after its
 * sound was lost: there the warning of lost sound has taken the first notification down.
 * Nothing is taken down here, so what was told still counts (noticeLimits.ts).
 */
export const createHearing = () => {
  let rule = createLoudRule()
  const pace = createPace(MOMENT_MS)
  let heardAt: number | null = null
  return {
    /** `ownVoice`: a parent talks through this iPad. The microphone works, but what it hears is no news of the room. */
    hear: (moments: readonly SoundMoment[], now: number, ownVoice = false): void => {
      pace.came(moments.length, now)
      if (!ownVoice) rule.hear(moments)
    },
    /** Once a second: what is loud, and whether that can be told at all. */
    look: (now: number): { hears: boolean; sound: LoudSound | null } => {
      if (!pace.keepsUp(now)) return { hears: false, sound: null }
      // It has been back for almost LOST_MS by the time that shows.
      if (heardAt !== null && now - heardAt > FORGET_MS + LOST_MS) rule.forgetRecent()
      heardAt = now
      return { hears: true, sound: rule.sound() }
    },
    /** Another microphone track: whether it is heard has to show again. What is known of the room stays. */
    startOver: pace.startOver,
    /** Gets to know the room afresh. */
    relearn: (): void => { rule = createLoudRule() }
  }
}
