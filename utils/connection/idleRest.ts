// When a nursery iPad that nobody watches may leave LiveKit, and when it must
// go back. LiveKit bills for connected time, and monitoring depends on it.
//
// The rule: out of LiveKit only while there is fresh proof that our server can
// call this iPad back. An open line proves nothing. Only `checked` does: it
// comes from our server through the connection service, the way a call would.
// Whatever is missing, late, unclear or unexpected means going back.

/** Nobody has watched for this long. */
export const QUIET_MS = 5 * 60_000
/**
 * A phone that LiveKit lost sight of may rejoin without asking our server, so
 * nobody would call this iPad: the token LiveKit last renewed for it lasts 10
 * minutes. So this long after one may have gone unseen, and after joining.
 */
export const UNSEEN_MS = 15 * 60_000
/** How often it asks for new proof while it is away. Each time is one of the site's monthly calls. */
export const CHECK_EVERY_MS = 2 * 60_000
/** Proof that takes longer is none. */
export const PROOF_LIMIT_MS = 10_000
/** After trouble it stays longer each time, so that a poor connection isn't tested all night. */
export const LONGEST_PAUSE_MS = 60 * 60_000
export const TICK_MS = 5_000
/** Ticks further apart than this: the page was stopped, and nothing it knew still counts. */
const STOPPED_MS = 3 * TICK_MS

export interface IdleRestOptions {
  /** Nobody watches, nothing is open, and the camera would open by itself: what must hold all the time it is away. */
  mayRest: () => boolean
  inLiveKit: () => boolean
  /** Whether the line to the connection service is open, as far as is known. */
  lineOpen: () => boolean
  /** False if it can't be sent. */
  say: (message: { type: 'sleep'; capture?: string } | { type: 'awake' }) => boolean
  /** What phones must be told is wrong with the camera or microphone here; null for nothing. */
  trouble: () => string | null
  /** Asks our server for proof (POST /connection-check). */
  check: (pass: string) => Promise<{ reached: boolean }>
  leave: () => void
  join: () => void
}

type News = 'checked' | 'sleep-ok' | 'wake'

export const createIdleRest = (options: IdleRestOptions) => {
  let resting: 'no' | 'asking' | 'yes' = 'no'
  /** Raised whenever anything changes, so that an answer to an older question changes nothing. */
  let turn = 0
  let pass: string | null = null
  // Time left before it may leave. Counted in ticks, so no clock that is set can shorten it.
  let quiet = QUIET_MS
  let unseen = UNSEEN_MS
  let pause = 0
  let failures = 0
  let untilCheck = 0
  let timer: ReturnType<typeof setInterval> | null = null
  let last = { wall: 0, steady: 0 }
  const listening = new Map<News, (capture?: string) => void>()
  /** What the service last agreed to say is wrong here. */
  let told: string | null = null
  let telling = false

  const within = <T>(work: Promise<T>): Promise<T | null> => new Promise(resolve => {
    const limit = setTimeout(() => resolve(null), PROOF_LIMIT_MS)
    work.then(resolve, () => resolve(null)).finally(() => clearTimeout(limit))
  })
  const news = (type: News): Promise<{ capture?: string }> => new Promise(resolve => { listening.set(type, capture => resolve({ capture })) })

  /** Our server says it reached this iPad, and this iPad heard it. */
  const proven = async (): Promise<boolean> => {
    if (!pass) return false
    const heard = news('checked')
    const both = await within(Promise.all([options.check(pass), heard]))
    return both?.[0].reached === true
  }

  /** Asks to be away, or goes on being away, with this trouble. Only a service that repeats it will tell phones. */
  const mayBeAway = async (trouble: string | null): Promise<boolean> => {
    const heard = news('sleep-ok')
    if (!options.say({ type: 'sleep', ...(trouble && { capture: trouble }) })) return false
    const answer = await within(heard)
    told = trouble
    return answer !== null && (answer.capture ?? null) === trouble
  }

  /** Stays, or goes back. */
  const wake = (trouble: boolean): void => {
    const was = resting
    if (was === 'no') return
    turn++
    resting = 'no'
    quiet = QUIET_MS
    failures = trouble ? failures + 1 : 0
    pause = trouble ? Math.min(LONGEST_PAUSE_MS, QUIET_MS * 2 ** failures) : 0
    // From here on the service must not call it asleep. A call is answered once it is there.
    options.say({ type: 'awake' })
    if (was === 'yes') options.join()
  }

  const tryToRest = async (): Promise<void> => {
    resting = 'asking'
    const mine = ++turn
    const still = (): boolean => mine === turn && options.mayRest() && options.inLiveKit()
    // The service refuses while a call is open, and says so with `wake`.
    const agreed = await proven() && still() && await mayBeAway(options.trouble())
    if (mine !== turn) return
    if (!agreed || !still()) return wake(true)
    resting = 'yes'
    untilCheck = CHECK_EVERY_MS
    options.leave()
  }

  const checkAgain = async (): Promise<void> => {
    const mine = turn
    const fine = await proven()
    if (mine !== turn) return
    if (!fine) wake(true)
    // It has worked for a while: trouble later starts from the shortest pause.
    else failures = 0
  }

  /** Phones would go on reading Ready, or the old trouble. If they can't be told from here, they are from LiveKit. */
  const tellTrouble = async (): Promise<void> => {
    const mine = turn
    telling = true
    const agreed = await mayBeAway(options.trouble())
    telling = false
    if (mine === turn && !agreed) wake(true)
  }

  const tick = (): void => {
    const now = { wall: Date.now(), steady: performance.now() }
    const stopped = Math.max(now.wall - last.wall, now.steady - last.steady) > STOPPED_MS
    last = now
    if (resting === 'yes') {
      if (stopped || !options.mayRest()) return wake(true)
      if (!telling && options.trouble() !== told) void tellTrouble()
      untilCheck -= TICK_MS
      if (untilCheck > 0) return
      untilCheck = CHECK_EVERY_MS
      void checkAgain()
      return
    }
    if (stopped || !options.inLiveKit()) {
      if (resting === 'asking') wake(true)
      unseen = UNSEEN_MS
      quiet = QUIET_MS
      return
    }
    unseen -= TICK_MS
    pause -= TICK_MS
    quiet = options.mayRest() ? quiet - TICK_MS : QUIET_MS
    if (resting === 'no' && Math.max(quiet, unseen, pause) <= 0 && pass && options.lineOpen()) void tryToRest()
  }

  const stop = (): void => {
    turn++
    resting = 'no'
    if (timer) clearInterval(timer)
    timer = null
  }

  return {
    /** In LiveKit now. `allowed`: our server says this family's iPads may leave it. */
    joined: (allowed: boolean): void => {
      if (!allowed) return stop()
      // Whoever came for a while before this may have been missed.
      unseen = UNSEEN_MS
      quiet = QUIET_MS
      if (timer) return
      last = { wall: Date.now(), steady: performance.now() }
      timer = setInterval(tick, TICK_MS)
    },
    /** Someone else decided to connect. */
    joining: (): void => {
      if (resting === 'no') return
      resting = 'asking'
      wake(false)
    },
    /** Somebody watches, or is about to. */
    stirred: (): void => {
      quiet = QUIET_MS
      wake(false)
    },
    /** A phone may be gone without LiveKit knowing for sure. */
    unseen: (): void => { unseen = UNSEEN_MS },
    /** What this iPad checks the line with, new with every ticket. */
    pass: (next: string | null): void => { pass = next },
    lineLost: (): void => wake(true),
    heard: (type: News, capture?: string): void => {
      if (type === 'wake') {
        quiet = QUIET_MS
        return wake(false)
      }
      listening.get(type)?.(capture)
      listening.delete(type)
    },
    stop
  }
}
