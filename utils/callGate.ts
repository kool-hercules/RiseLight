// The last line of defence for anything that asks the server again and again.
// The site's plan has a monthly limit on calls and pauses beyond it, so a
// mistake in deciding when to ask must never turn into a storm. Whatever a
// timer or an event wants, a gate lets through one call at a time, 5 seconds
// apart, and in the long run no more than one every 30 seconds.

/** Two calls on a timer never start closer together. */
export const MIN_GAP_MS = 5_000
/** A call without an answer by now has failed. */
export const GIVE_UP_MS = 30_000
/** Beyond its burst, a gate allows one more call this often. */
export const REFILL_MS = 30_000

// Not the time of day, which can be set back.
const clock = (): number => performance.now()
const since = (moment: number): number => {
  const passed = clock() - moment
  return passed >= 0 ? passed : Infinity
}

/**
 * Why a call is made. 'timer': by itself. 'event': something changed, or
 * somebody came back to the page, so it may go sooner, but not twice within 5
 * seconds. 'tap': somebody asked for it just now.
 */
export type CallReason = 'timer' | 'event' | 'tap'

export type CallGate = ReturnType<typeof createCallGate>

/** `burst`: how many calls it allows before it slows to one every 30 seconds. */
export const createCallGate = (burst: number) => {
  let running: { at: number; settled: Promise<void>; drop: () => void } | null = null
  let startedAt = -Infinity
  let earlyAt = -Infinity
  let left = burst
  let countedAt = clock()
  let resets = 0
  let hidden: { at: number; date: number } | null = null

  const refill = (): void => {
    left = Math.min(burst, left + since(countedAt) / REFILL_MS)
    countedAt = clock()
  }

  /** Milliseconds until a call may start; 0 is now. */
  const wait = (reason: CallReason = 'timer'): number => {
    refill()
    const busy = running ? GIVE_UP_MS - since(running.at) : 0
    const gap = reason === 'tap' || (reason === 'event' && since(earlyAt) >= MIN_GAP_MS) ? 0 : MIN_GAP_MS - since(startedAt)
    const budget = left >= 1 ? 0 : (1 - left) * REFILL_MS
    // Rounded up, so that a timer set for this long is never a moment too soon.
    return Math.max(0, Math.ceil(Math.max(busy, gap, budget)))
  }

  /** Starts now: only when wait() is 0. Fails if there is no answer in time. */
  const run = async <T>(call: () => Promise<T>): Promise<T> => {
    refill()
    left -= 1
    if (since(startedAt) < MIN_GAP_MS) earlyAt = clock()
    startedAt = clock()
    let drop!: () => void
    const mine = { at: startedAt, settled: new Promise<void>(resolve => { drop = resolve }), drop: () => drop() }
    running = mine
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([call(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('No answer in time')), GIVE_UP_MS)
      })])
    } finally {
      clearTimeout(timer)
      if (running === mine) running = null
      drop()
    }
  }

  /** Starts as soon as it may, or never if reset() comes first. */
  const enter = async <T>(call: () => Promise<T>, reason: CallReason = 'event'): Promise<T> => {
    const mine = resets
    for (;;) {
      if (running) await running.settled
      if (mine !== resets) throw new Error('No longer wanted')
      const ms = wait(reason)
      if (!ms) return run(call)
      if (!running) await new Promise(resolve => setTimeout(resolve, ms))
    }
  }

  return {
    wait,
    run,
    enter,
    isBusy: (): boolean => running !== null,
    hide: (): void => { hidden = { at: clock(), date: Date.now() } },
    /** Back on the page. A call from before a real pause is taken for lost: phones cut them off. */
    show: (): void => {
      if (hidden && running && running.at <= hidden.at && Math.abs(Date.now() - hidden.date) >= MIN_GAP_MS) {
        running.drop()
        running = null
      }
      hidden = null
    },
    /** For another family. */
    reset: (): void => {
      resets += 1
      running?.drop()
      running = null
      startedAt = earlyAt = -Infinity
      left = burst
      countedAt = clock()
      hidden = null
    }
  }
}
