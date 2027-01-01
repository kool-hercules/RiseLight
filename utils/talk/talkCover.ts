import { isBusy, TALK_LIMIT_MS, type RoomTalkState } from './talkMessages'

/** What the iPad sent instead may still be on its way, or wait to be played. */
const AFTER_MS = 1_500
/**
 * No talk lasts longer than this with its two ends. An iPad that still says so has
 * lost count: it may send anything, and nothing it says of its microphone counts.
 */
const LONGEST_MS = TALK_LIMIT_MS + 10_000

/** On the phone: whether what arrives now is the room's sound, by what its iPad says. */
export const createTalkCover = () => {
  let from: number | null = null
  let until = -Infinity
  let alive = false
  return {
    /**
     * One look. `talks`: somebody does, as far as the iPad can be believed.
     * `covered`: what arrives isn't the room's sound. `alive`: but the iPad hears
     * that its microphone works.
     */
    look: (state: RoomTalkState | null, now: number): { talks: boolean; covered: boolean; alive: boolean } => {
      if (!isBusy(state)) {
        from = null
        const covered = now < until
        return { talks: false, covered, alive: covered && alive }
      }
      from ??= now
      const talks = now - from < LONGEST_MS
      until = now + AFTER_MS
      alive = talks && state === 'busy-alive'
      return { talks, covered: true, alive }
    }
  }
}
