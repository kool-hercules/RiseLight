import { inLimit } from '../inLimit'
import { newUuid } from '../uuid'
import type { Notice } from './noticeLimits'

/** One that gets through later than this would tell of a room as it no longer is. */
export const TOO_OLD_MS = 30_000
const ANSWER_LIMIT_MS = 10_000
const RETRY_AFTER_MS = [2_000, 5_000, 10_000]
/** So long the next sound is the same notice as one nobody knows the end of: our server may have passed that on. */
export const SAME_FOR_MS = 5 * 60_000

/** What our server is told: `id` stays the same from try to try, so that nobody is told twice. */
export interface SentNotice { id: string; notice: Notice }

/** What became of one. 'told': at least one phone was. 'nobody': our server told none. 'no answer': it couldn't be asked, or didn't get to say. */
export type Told = 'told' | 'nobody' | 'no answer'

const someTold = (cause: unknown): boolean => (cause as { reason?: unknown } | null)?.reason === 'some_told'
const hasStatus = (cause: unknown): boolean => typeof (cause as { status?: unknown } | null)?.status === 'number'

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
  /** The last sound that no phone is known to have been told of. */
  let open: { id: string; date: number; steady: number } | null = null
  const end = (): void => {
    latest++
    asking?.abort()
    asking = null
  }
  /** Ends whatever is still being told, for good. */
  const drop = (): void => {
    end()
    open = null
  }
  const tell = async (notice: Notice): Promise<Told> => {
    // Only the newest: a sound just after a movement says more.
    end()
    const mine = latest
    const to = options.to()
    // By both clocks: one can be set back, and the other stands still while the iPad sleeps.
    const [date, steady] = [Date.now(), performance.now()]
    const isSame = notice === 'sound' && open !== null && Math.max(date - open.date, steady - open.steady) < SAME_FOR_MS && date >= open.date
    const id = isSame ? open!.id : newUuid()
    if (notice === 'sound' && !isSame) open = { id, date, steady }
    const over = (told: Told): Told => {
      if (open?.id === id) open = null
      return told
    }
    let some = false
    let answered = false
    const left = (): number => TOO_OLD_MS - Math.max(Date.now() - date, performance.now() - steady)
    for (let tries = 0; mine === latest && left() > 0 && options.wanted(notice, to); tries++) {
      const own = asking = new AbortController()
      try {
        return over(await inLimit(options.send(to, { id, notice }, own.signal), Math.min(ANSWER_LIMIT_MS, left()), () => own.abort()) ? 'told' : 'nobody')
      } catch (cause) {
        if (isRefusal(cause)) return over(some ? 'told' : 'nobody')
        some ||= someTold(cause)
        answered = hasStatus(cause)
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_AFTER_MS[Math.min(tries, RETRY_AFTER_MS.length - 1)]))
    }
    // Another try, as another notice, would tell those again who know.
    return some ? over('told') : answered ? 'nobody' : 'no answer'
  }
  return { tell, drop }
}
