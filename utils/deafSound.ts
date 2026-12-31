import { readonly, shallowRef, type Ref } from 'vue'
import { AGAIN_WITHIN_MS, SOUND_STAYS_MS, type SoundHold } from './soundHold'

// The iPad says its microphone hears something and its sound arrives, yet what
// Web Audio gives is exact zeros: it has let go of the stream. No tap mends
// that, so this tries one way after another to play the room, by itself. It says
// the sound stopped until real sound was measured again, and says so plainly
// when no way works.

/** Loud enough that even encoded it can't come out as zeros. */
export const CLEARLY_LOUD = 8 / 32767
/** Loud looks since the last sound, one a second, before zeros count as a fault here. The iPad's word holds for 5. */
const DEAF_LOOKS = 8
/** Of those, one look with sound takes back this many: more than the 2 the iPad's word may be late. */
const SOUND_UNDOES = 3
/** Looks each way gets to bring sound. */
const WAY_LOOKS = 5
/** LiveKit has to be joined first, and the iPad may have to come back to it. */
const OTHER_LOOKS = 20
/** When nothing works, it is tried again this often. */
const RETRY_LOOKS = 30
/** A quiet room may come out as zeros, so it counts for less. */
const QUIET_LOOK = 1 / 3

/** `stopped`: the browser doesn't let the media element play, perhaps not before a tap. */
export type Output = 'sound' | 'zeros' | 'unmeasured' | 'stopped'
const WAYS = { none: 0, graph: 1, element: 2, other: 3, broken: 4 } as const

export const createDeafWatch = (ways: {
  /** Builds the Web Audio graph afresh. */
  graph(): void
  /** Plays the room through the media element, without Web Audio. */
  element(): void
  /** Has the sound come through LiveKit instead. False where that can't be. */
  other(): boolean
  /** There is sound after all: `other` needn't happen any more. */
  stay(): void
  changed(): void
}) => {
  const hold = shallowRef<SoundHold | null>(null)
  let deaf = false
  let again = false
  /** What is playing now has given real sound, and nothing since has put that in doubt. */
  let proven = false
  let way: number = WAYS.none
  let zeros = 0
  let loud = 0
  /** Looks in a row without the iPad's word, which LiveKit never brings. */
  let unsaid = 0
  let looks = 0
  let lastDeaf = -Infinity
  let soundSince: number | null = null
  /** The element was to play the room, and the browser didn't let it. */
  let stopped = false

  const tell = (): void => {
    const next: SoundHold | null = deaf
      ? { taken: false, again, oneRoom: true, tap: way === WAYS.broken || stopped, ...(way === WAYS.broken ? { broken: true } : {}) }
      : again ? { taken: false, again, oneRoom: true, tap: false, plays: true } : null
    if (JSON.stringify(next) === JSON.stringify(hold.value)) return
    hold.value = next
    ways.changed()
  }
  const tryNext = (): void => {
    looks = 0
    if (way === WAYS.broken) return ways.graph()
    way++
    if (way === WAYS.graph) ways.graph()
    else if (way === WAYS.element) ways.element()
    else if (way === WAYS.other && !ways.other()) way = WAYS.broken
  }
  const limit = (): number => way === WAYS.broken ? RETRY_LOOKS : way === WAYS.other ? OTHER_LOOKS : WAY_LOOKS

  return {
    hold: readonly(hold) as Readonly<Ref<SoundHold | null>>,
    /** Whether the room may be called heard, as far as this can tell. */
    proven: (): boolean => proven,
    /** For sure nothing of the room comes out here, although it arrives: true from then until there is sound. */
    silent: (): boolean => deaf,
    /** Something else plays it from now on, and hasn't given any sound yet. */
    fresh: (): void => {
      proven = false
      zeros = loud = unsaid = looks = 0
    },
    /** The room was connected to anew, straight from the iPad again. */
    reopened: (): void => { if (way >= WAYS.other) way = WAYS.none },
    /** One look at what comes out, once a second while it plays. `held`: muted here, which some browsers measure as silence. */
    look: (output: Output, said: number | null, held: boolean): void => {
      const now = performance.now()
      stopped = output === 'stopped' && deaf && !held
      if (output === 'sound') {
        ways.stay()
        proven = true
        zeros = unsaid = looks = 0
        // A blip of sound now and then is no working sound. After a repair it begins anew.
        loud = deaf ? 0 : Math.max(0, loud - SOUND_UNDOES)
        soundSince ??= now
        deaf = false
        if (now - soundSince >= SOUND_STAYS_MS) again = false
        if (now - soundSince >= AGAIN_WITHIN_MS) way = WAYS.none
        return tell()
      }
      if ((output === 'unmeasured' || output === 'stopped') && !deaf) return
      const isLoud = said === null ? way >= WAYS.other : said > CLEARLY_LOUD
      zeros++
      if (isLoud || zeros >= DEAF_LOOKS) proven = false
      if (held) return
      if (deaf) {
        looks += isLoud || output !== 'zeros' ? 1 : QUIET_LOOK
        if (looks >= limit()) tryNext()
        return tell()
      }
      // Pauses between cries don't start this over.
      if (said !== null) unsaid = 0
      else if (isLoud) unsaid++
      if (said !== null && isLoud) loud++
      if (loud + unsaid < DEAF_LOOKS) return
      deaf = true
      soundSince = null
      again ||= now - lastDeaf < AGAIN_WITHIN_MS
      lastDeaf = now
      tryNext()
      tell()
    },
    /** From a tap: every way once more, saying nothing better until there is sound. */
    tap: (): void => {
      if (!deaf) return
      if (stopped) {
        // It was the tap that was missing.
        stopped = false
        looks = 0
        way = WAYS.element
        ways.element()
        return tell()
      }
      way = WAYS.none
      tryNext()
      tell()
    },
    /** Another room, or none. */
    stop: (): void => {
      deaf = again = proven = stopped = false
      way = WAYS.none
      zeros = loud = unsaid = looks = 0
      lastDeaf = -Infinity
      soundSince = null
      tell()
    }
  }
}
