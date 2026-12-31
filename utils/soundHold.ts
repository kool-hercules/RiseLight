import { readonly, shallowRef, type Ref } from 'vue'

// Something took away sound that this page was allowed to play: another app, a
// call, the system. The page asks for it back by itself, and says so meanwhile. A
// tap is asked for only once that hasn't worked, and sound that keeps stopping is
// never shown as working.

export interface SoundHold {
  /** The system says something else has the sound. Otherwise nobody knows why it stopped. */
  taken: boolean
  /** It comes and goes, so even while it plays it can't be relied on. */
  again: boolean
  /** Asking for it back hasn't worked. A tap may. */
  tap: boolean
  /** It plays at this moment, though it can't be relied on yet (`again`). */
  plays?: boolean
  /** It arrives, and no way of playing it here gives any sound. */
  broken?: boolean
  /** Only this room's sound: another room may play on the same speaker. */
  oneRoom?: boolean
}

/** This device plays nothing of a room that arrives. A ring isn't part of that sound, and may still be heard. */
export const isDeaf = (hold: SoundHold | null | undefined): boolean => Boolean(hold?.oneRoom && !hold.plays)

const LOOK_EVERY_MS = 1_000
/** Between one try and the next. The last one goes on for as long as it takes. */
const TRY_AFTER_MS = [1_000, 2_000, 4_000, 8_000, 15_000]
/** Without sound for this long, a tap is asked for. */
export const TAP_AFTER_MS = 5_000
/** Taken again within this, it keeps stopping. */
export const AGAIN_WITHIN_MS = 60_000
/** Sound that kept stopping has to stay for this long to count as back. */
export const SOUND_STAYS_MS = 15_000
/** What is missing this soon after the page is seen again was taken while nobody saw it. */
const JUST_BACK_MS = 2_000

export const createSoundHold = (sound: {
  plays(): boolean
  /** Whether the system says that something else has the sound. */
  taken(): boolean
  /** Asks for it back, without a tap. Allowed only where a tap has allowed it before. */
  ask(): unknown
  changed(): void
}) => {
  const hold = shallowRef<SoundHold | null>(null)
  let timer: ReturnType<typeof setInterval> | null = null
  /** It has played, so whatever the browser wanted for that has happened. */
  let allowed = false
  let lostAt: number | null = null
  let lastLoss = -Infinity
  let playsSince = 0
  let again = false
  let taken = false
  let tries = 0
  let nextTry = 0
  let seenAt = -Infinity

  const set = (next: SoundHold | null): void => {
    const now = hold.value
    if (now === next || (now && next && now.taken === next.taken && now.again === next.again && now.tap === next.tap && now.plays === next.plays)) return
    hold.value = next
    sound.changed()
  }
  const look = (): void => {
    const now = performance.now()
    if (sound.plays()) {
      allowed = true
      if (lostAt !== null) playsSince = now
      lostAt = null
      if (now - playsSince >= SOUND_STAYS_MS) {
        again = false
        tries = 0
      }
      return set(again ? { taken, again, tap: false, plays: true } : null)
    }
    // Before the first tap there is nothing to get back. A page nobody sees may not ask.
    if (!allowed || document.visibilityState === 'hidden') return
    if (lostAt === null) {
      // Phones take the sound from every page that is left. That is no trouble with the sound.
      if (now - seenAt >= JUST_BACK_MS) {
        again ||= now - lastLoss < AGAIN_WITHIN_MS
        lastLoss = now
      }
      lostAt = now
      taken = false
      // A moment later: whatever takes the sound is still taking it. Longer each
      // time, until sound has stayed: two apps must not go on taking it from each other.
      nextTry = now + TRY_AFTER_MS[Math.min(tries, TRY_AFTER_MS.length - 1)]!
    }
    taken ||= sound.taken()
    if (now >= nextTry) {
      nextTry = now + TRY_AFTER_MS[Math.min(tries++, TRY_AFTER_MS.length - 1)]!
      sound.ask()
    }
    set({ taken, again, tap: now - lostAt >= TAP_AFTER_MS })
  }

  return {
    hold: readonly(hold) as Readonly<Ref<SoundHold | null>>,
    look,
    start: (): void => { timer ??= setInterval(look, LOOK_EVERY_MS) },
    /** Forgets everything: the next sound has to be allowed anew. */
    stop: (): void => {
      if (timer) clearInterval(timer)
      timer = null
      allowed = again = false
      lostAt = null
      lastLoss = seenAt = -Infinity
      tries = 0
      hold.value = null
    },
    /** The page is seen again: a wait from before says nothing now. */
    seen: (): void => {
      seenAt = performance.now()
      nextTry = 0
      if (!again) tries = 0
    }
  }
}
