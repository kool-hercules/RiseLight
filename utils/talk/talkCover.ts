import { TALK_LIMIT_MS, type RoomTalkState } from './talkMessages'

/** What the iPad sent instead may still be on its way, or wait to be played. */
const AFTER_MS = 1_500
/**
 * No talk lasts longer than this with its two ends. An iPad that still says so has
 * lost count, and its room must not stay unchecked for that.
 */
const LONGEST_MS = TALK_LIMIT_MS + 10_000

/** On the phone: whether what arrives now is the room's sound, by what its iPad says. */
export const createTalkCover = () => {
  let from: number | null = null
  let until = -Infinity
  return {
    /** One look. `talks`: somebody does, as far as the iPad can be believed. `covered`: what arrives isn't the room's sound. */
    look: (state: RoomTalkState | null, now: number): { talks: boolean; covered: boolean } => {
      if (state !== 'busy') {
        from = null
        return { talks: false, covered: now < until }
      }
      from ??= now
      const talks = now - from < LONGEST_MS
      if (talks) until = now + AFTER_MS
      return { talks, covered: talks }
    }
  }
}
