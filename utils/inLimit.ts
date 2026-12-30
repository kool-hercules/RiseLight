// A request may never be answered: the network took it, or the server is stuck.
// Whoever waits for one before connecting gives up here and asks again.

/** For one answer from our server, body and all. Without a limit one lost answer would keep a called iPad away, or a phone connecting, for good. */
export const TOKEN_LIMIT_MS = 15_000
/** A phone's second try in a row without an answer gets longer, and every one after it longer still: a server that is slow every time must be heard too. */
export const ANSWER_LIMITS_MS = [TOKEN_LIMIT_MS, 30_000, 60_000] as const
/** Nothing asked for this long: how slow the server was says nothing any more. */
export const QUIET_SPELL_MS = 2 * 60_000
/** The network can come and go every few seconds, and each request costs. */
export const RESTART_EVERY_MS = 10_000
/**
 * Only a backstop, for a request of LiveKit's own that is never answered. One
 * connect() tries several regions, each with its own limits and pauses, and a
 * new room starts again at the first: cut off too soon, it would never get in.
 */
export const ROOM_LIMIT_MS = 3 * 60_000

/** Rejects after `limit`, having called `giveUp`. Whatever `work` comes to later changes nothing. */
export const inLimit = <T>(work: Promise<T>, limit: number, giveUp: () => void): Promise<T> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    reject(new Error('No answer. Trying again.'))
    giveUp()
  }, limit)
  work.then(resolve, reject).finally(() => clearTimeout(timer))
})

/**
 * One question a phone asks our server, from one try to the next. Each gets
 * longer after one that ran out, and the shortest limit again after any answer,
 * refusal or quick failure. When the network returns, a request from before is
 * ended and asked again at once: its answer would never come.
 */
export const createPatience = () => {
  let step = 0
  let endedAt = -Infinity
  return async <T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (Date.now() - endedAt >= QUIET_SPELL_MS) step = 0
    let restartedAt = -Infinity
    for (;;) {
      const mine = step
      const asking = new AbortController()
      let ranOut = false
      let restart = (): void => undefined
      const restarted = new Promise<'restarted'>(resolve => { restart = () => {
        if (Date.now() - restartedAt < RESTART_EVERY_MS) return
        restartedAt = Date.now()
        resolve('restarted')
      } })
      globalThis.window?.addEventListener('online', restart)
      try {
        const answer = await Promise.race([
          restarted,
          inLimit(ask(asking.signal), ANSWER_LIMITS_MS[mine]!, () => { ranOut = true }).then(value => ({ value }))
        ])
        step = 0
        if (answer !== 'restarted') return answer.value
      } catch (cause) {
        step = ranOut ? Math.max(step, Math.min(mine + 1, ANSWER_LIMITS_MS.length - 1)) : 0
        throw cause
      } finally {
        globalThis.window?.removeEventListener('online', restart)
        endedAt = Date.now()
        asking.abort()
      }
    }
  }
}
