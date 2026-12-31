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
  send: (to: To, notice: SentNotice, signal: AbortSignal) => Promise<unknown>
}) => {
  let latest = 0
  return async (notice: Notice): Promise<void> => {
    // Only the newest: a sound just after a movement says more.
    const mine = ++latest
    const [from, to, id] = [Date.now(), options.to(), newUuid()]
    const left = (): number => from + TOO_OLD_MS - Date.now()
    for (let tries = 0; mine === latest && left() > 0 && options.wanted(notice, to); tries++) {
      const asking = new AbortController()
      try {
        await inLimit(options.send(to, { id, notice }, asking.signal), Math.min(ANSWER_LIMIT_MS, left()), () => asking.abort())
        return
      } catch (cause) {
        if (isRefusal(cause)) return
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_AFTER_MS[Math.min(tries, RETRY_AFTER_MS.length - 1)]))
    }
  }
}
