// A request may never be answered: the network took it, or the server is stuck.
// Whoever waits for one before connecting gives up here and asks again.

/**
 * For one answer from our server, body and all. Without a limit one lost answer
 * would keep a called iPad away, or a phone connecting, for good. The second try
 * gets longer, and every one after it longer still: a server that is slow every
 * time must be heard too.
 */
export const ANSWER_LIMITS_MS = [15_000, 30_000, 60_000] as const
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

/** How long one question to our server may take, from one try to the next: longer after each that ran out, and the shortest again after an answer. */
export const createPatience = () => {
  let step = 0
  return async <T>(work: Promise<T>, giveUp: () => void): Promise<T> => {
    const mine = step
    let ranOut = false
    try {
      const answer = await inLimit(work, ANSWER_LIMITS_MS[mine]!, () => {
        ranOut = true
        giveUp()
      })
      step = 0
      return answer
    } catch (cause) {
      if (ranOut) step = Math.max(step, Math.min(mine + 1, ANSWER_LIMITS_MS.length - 1))
      throw cause
    }
  }
}
