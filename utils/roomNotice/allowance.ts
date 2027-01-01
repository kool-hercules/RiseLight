import { getBrowserStorage, safeGetItem, safeSetItem } from '../safeStorage'
import type { LoudSound } from './loudRule'

// How many alerts this iPad asks for within an hour. Our server has the same limit, but
// asking it wakes the database, and it can't tell crying from other noise: it is only
// ever told 'sound'. So other noise stops here while crying still has its share there.
// Stored, as a reload or alerts turned off and on must not start the hour again.

/** Within an hour, of sound and of movement each: as many as the server passes on (MOST_PER_HOUR). */
export const MOST_AN_HOUR = 6
/** Of sound, what only crying gets: an hour of crying takes 3. */
export const FOR_CRYING = 3
const HOUR_MS = 3_600_000
export const ALLOWANCE_STORAGE_KEY = 'riselight-room-notices-sent-v1'

type Kind = LoudSound | 'motion'
const KINDS: readonly unknown[] = ['crying', 'noise', 'motion'] satisfies Kind[]
type Sent = [kind: Kind, at: number]

const isSent = (one: unknown): one is Sent => Array.isArray(one) && KINDS.includes(one[0]) && typeof one[1] === 'number'

let sent: Sent[] = []
export const forgetAllowanceForTests = (): void => { sent = [] }

const read = (): Sent[] => {
  try {
    const stored = JSON.parse(safeGetItem(getBrowserStorage(), ALLOWANCE_STORAGE_KEY) ?? 'null') as unknown
    return Array.isArray(stored) ? stored.filter(isSent) : sent
  } catch {
    return sent
  }
}

/** `clock` in milliseconds, and one that a reload doesn't start again. */
export const createAllowance = (clock = Date.now) => ({
  /** Whether one more may go out now; it then counts. */
  take: (kind: Kind): boolean => {
    const now = clock()
    // One from later than now is from before the clock was set back. It must not hold up a whole day.
    sent = read().filter(([, at]) => at <= now && now - at < HOUR_MS)
    const count = (...kinds: Kind[]): number => sent.filter(([one]) => kinds.includes(one)).length
    const may = kind === 'motion' ? count('motion') < MOST_AN_HOUR
      : count('crying', 'noise') < MOST_AN_HOUR && (kind === 'crying' || count('noise') < MOST_AN_HOUR - FOR_CRYING)
    if (!may) return false
    sent.push([kind, now])
    safeSetItem(getBrowserStorage(), ALLOWANCE_STORAGE_KEY, JSON.stringify(sent))
    return true
  }
})
