import { isBusy, TALK_ATTRIBUTE, TALK_BEAT_ATTRIBUTE, TALK_LIMIT_MS, type RoomTalkState } from './talkMessages'

/** What the iPad sent instead may still be on its way, or wait to be played. */
const AFTER_MS = 1_500
/**
 * No talk lasts longer than this with its two ends. An iPad that still says so has
 * lost count: it may send anything, and nothing it says of its microphone counts.
 */
const LONGEST_MS = TALK_LIMIT_MS + 10_000

/** Said every 5 seconds (TALK_BEAT_MS). One that is this old may be from an iPad that is gone, and no longer vouches for its microphone. */
export const TALK_BEAT_LASTS_MS = 15_000

/** On the phone: what the iPad says in LiveKit, by its attributes there. */
export const createTalkBeat = () => {
  let last: { beat: string | undefined; at: number } | null = null
  return (attributes: Readonly<Record<string, string>> | undefined, now: number): RoomTalkState | null => {
    const says = attributes?.[TALK_ATTRIBUTE]
    if (says !== 'busy-alive') {
      last = null
      return says === 'ready' || says === 'busy' || says === 'pause' ? says : null
    }
    const beat = attributes?.[TALK_BEAT_ATTRIBUTE]
    if (!last || last.beat !== beat) last = { beat, at: now }
    return now - last.at < TALK_BEAT_LASTS_MS ? says : 'busy'
  }
}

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
