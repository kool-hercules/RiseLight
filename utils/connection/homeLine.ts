// An iPad whose family has no LiveKit (`homeOnly`, netlify/functions/_lib/liveKitAccess.ts).
// It is in no room, so its line to the connection service is all there is: how
// phones find it, and where our server reads how its camera and microphone are.
// For the service it is always asleep, in the words of idleRest.ts.

/** Without the service's answer by then, it is told once more. */
export const ANSWER_LIMIT_MS = 10_000
/** A line that is only renewed is back well within this. Longer, and this screen says so. */
export const SLOW_LINE_MS = 10_000
/** A call may mean that something changed for this family. Our server is asked at most this often. */
export const ASK_EVERY_MS = 60_000

export interface HomeLineOptions {
  /** False if it can't be sent. */
  say: (message: { type: 'sleep'; capture?: string } | { type: 'awake' }) => boolean
  /** Whether the line is open, as far as is known. */
  lineOpen: () => boolean
  /** What is wrong with the camera or microphone here; null for nothing. */
  trouble: () => string | null
  /** Whether phones can find this iPad now. */
  reachable: (now: boolean) => void
  /** Ask our server how this family may watch. */
  askAgain: () => void
}

export const createHomeLine = (options: HomeLineOptions) => {
  let on = false
  /** What the service was told last, and hasn't repeated yet. */
  let asked: { trouble: string | null } | null = null
  let limit: ReturnType<typeof setTimeout> | undefined
  let slow: ReturnType<typeof setTimeout> | undefined
  let askedAt = -Infinity

  const tell = (): void => {
    if (!on) return
    clearTimeout(limit)
    const trouble = options.trouble()
    asked = null
    if (!options.say({ type: 'sleep', ...(trouble && { capture: trouble }) })) return
    asked = { trouble }
    limit = setTimeout(tell, ANSWER_LIMIT_MS)
  }
  let soon: ReturnType<typeof setTimeout> | undefined
  const askAgain = (): void => {
    clearTimeout(soon)
    soon = undefined
    askedAt = performance.now()
    options.askAgain()
  }

  return {
    /** Our server has just said that this family has no LiveKit. */
    start: (): void => {
      on = true
      askedAt = performance.now()
      tell()
      if (!options.lineOpen()) slow ??= setTimeout(() => options.reachable(false), SLOW_LINE_MS)
    },
    /** It has LiveKit, or monitoring is off. */
    stop: (): void => {
      if (!on) return
      on = false
      clearTimeout(limit)
      clearTimeout(slow)
      clearTimeout(soon)
      slow = soon = undefined
      options.say({ type: 'awake' })
    },
    /** Connected to the service, the first time or again: it knows nothing yet. */
    opened: tell,
    /** `trouble` may be another one. */
    changed: (): void => { if (on && (!asked || asked.trouble !== options.trouble())) tell() },
    lost: (): void => {
      if (!on) return
      clearTimeout(limit)
      asked = null
      slow ??= setTimeout(() => options.reachable(false), SLOW_LINE_MS)
    },
    heard: (news: 'checked' | 'sleep-ok' | 'wake', capture?: string): void => {
      if (!on || news === 'checked') return
      if (news === 'wake') {
        // Answered already (signal.ts), which also ended what it was told before.
        tell()
        const wait = askedAt + ASK_EVERY_MS - performance.now()
        if (wait <= 0) askAgain()
        else soon ??= setTimeout(askAgain, wait)
        return
      }
      if (!asked) return
      clearTimeout(limit)
      clearTimeout(slow)
      slow = undefined
      // A service from before it repeated trouble won't tell phones of it. Then they
      // may not read Ready either.
      if ((capture ?? null) !== asked.trouble) options.say({ type: 'awake' })
      options.reachable(true)
    }
  }
}
