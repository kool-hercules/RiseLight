// A request may never be answered: the network took it, or the server is stuck.
// Whoever waits for one before connecting gives up here and asks again.

/**
 * For one answer from our server, body and all: one that takes longer won't come.
 * Without a limit one lost answer would keep a called iPad away, or a phone
 * connecting, for good.
 */
export const TOKEN_LIMIT_MS = 15_000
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
