import { inLimit } from '../inLimit'
import { newUuid } from '../uuid'
import type { Notice } from './noticeLimits'

/** One that gets through later than this would tell of a room as it no longer is. */
export const TOO_OLD_MS = 30_000
const ANSWER_LIMIT_MS = 10_000
const RETRY_AFTER_MS = [2_000, 5_000, 10_000]

/** What our server is told: `id` stays the same from try to try, so that nobody is told twice. */
export interface SentNotice { id: string; notice: Notice }

/** A status from 400 to 499 is our server's own no: asking again changes nothing. */
const isRefusal = (cause: unknown): boolean => {
  const status = (cause as { status?: unknown } | null)?.status
  return typeof status === 'number' && status >= 400 && status < 500
}

/** Tells our server that the room was loud, or that something moved, and tries again for a moment if it doesn't get through. */
export const createNoticeSender = <To>(options: {
  /** Whom to tell for, as it is when it happens. */
  to: () => To
  /** Whether that is still so, and phones still want to know. */
  wanted: (notice: Notice, to: To) => boolean
  /** False if our server passes on no more for now. */
  send: (to: To, notice: SentNotice, signal: AbortSignal) => Promise<boolean>
}) => {
  let latest = 0
  let asking: AbortController | null = null
  /** Ends whatever is still being told, for good. */
  const drop = (): void => {
    latest++
    asking?.abort()
    asking = null
  }
  /** Whether our server took it. */
  const tell = async (notice: Notice): Promise<boolean> => {
    // Only the newest: a sound just after a movement says more.
    drop()
    const mine = latest
    const [to, id] = [options.to(), newUuid()]
    // By both clocks: one can be set back, and the other stands still while the iPad sleeps.
    const [date, steady] = [Date.now(), performance.now()]
    const left = (): number => TOO_OLD_MS - Math.max(Date.now() - date, performance.now() - steady)
    for (let tries = 0; mine === latest && left() > 0 && options.wanted(notice, to); tries++) {
      const own = asking = new AbortController()
      try {
        return await inLimit(options.send(to, { id, notice }, own.signal), Math.min(ANSWER_LIMIT_MS, left()), () => own.abort())
      } catch (cause) {
        if (isRefusal(cause)) return false
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_AFTER_MS[Math.min(tries, RETRY_AFTER_MS.length - 1)]))
    }
    return false
  }
  return { tell, drop }
}
