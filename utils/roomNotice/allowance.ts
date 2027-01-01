import { getBrowserStorage, safeGetItem, safeSetItem } from '../safeStorage'
import type { LoudSound } from './loudRule'

// How many alerts this iPad asks for. Our server has a limit too, but asking it wakes the
// database, and it can't tell crying from other noise: it is only ever told 'sound'. So
// other noise and movement are counted here. Crying isn't: it only keeps a distance, and
// our server lets through all that can come of both (MOST_PER_HOUR in notices.ts).
// Stored, as a reload or alerts turned off and on must not start the hour again.

/** Of sound and of movement each: after so many, no more noise or movement within an hour. */
export const MOST_AN_HOUR = 6
/** Of other noise. */
export const MOST_NOISE = 3
/** A minute more than our server's, which counts from when it was told. */
const HOUR_MS = 61 * 60_000
/** Also after a parent's short look, or a reload. Crying that starts anew after five calm minutes never has to wait. */
export const CRYING_APART_MS = 5 * 60_000
export const ALLOWANCE_STORAGE_KEY = 'riselight-room-notices-sent-v1'

type Kind = LoudSound | 'motion'
const KINDS: readonly unknown[] = ['crying', 'noise', 'motion'] satisfies Kind[]
type Sent = [kind: Kind, at: number]

const isSent = (one: unknown): one is Sent => Array.isArray(one) && KINDS.includes(one[0]) && typeof one[1] === 'number'

let sent: Sent[] = []
/** The same since this page opened, by a clock that nobody can set. */
let steadily: Sent[] = []
export const forgetAllowanceForTests = (): void => { [sent, steadily] = [[], []] }

const read = (): Sent[] => {
  try {
    const stored = JSON.parse(safeGetItem(getBrowserStorage(), ALLOWANCE_STORAGE_KEY) ?? 'null') as unknown
    return Array.isArray(stored) ? stored.filter(isSent) : sent
  } catch {
    return sent
  }
}
const save = (): void => { safeSetItem(getBrowserStorage(), ALLOWANCE_STORAGE_KEY, JSON.stringify(sent)) }

/** `clock` in milliseconds, one that a reload doesn't start again, and `steady`, one that nobody sets. */
export const createAllowance = (clock = Date.now, steady = (): number => performance.now()) => ({
  /** Whether one more may go out now; it then counts. */
  take: (kind: Kind): boolean => {
    const [now, here] = [clock(), steady()]
    const known = read()
    // One from later than now is from before the clock was set back. It must not hold up anything.
    sent = known.filter(([, at]) => at <= now && now - at < HOUR_MS)
    if (sent.length !== known.length) save()
    steadily = steadily.filter(([, at]) => here - at < HOUR_MS)
    const count = (...kinds: Kind[]): number => Math.max(...[sent, steadily].map(list => list.filter(([one]) => kinds.includes(one)).length))
    const may = kind === 'motion' ? count('motion') < MOST_AN_HOUR
      : kind === 'noise' ? count('noise') < MOST_NOISE && count('crying', 'noise') < MOST_AN_HOUR
        : !sent.some(([one, at]) => one === 'crying' && now - at < CRYING_APART_MS)
    if (!may) return false
    sent.push([kind, now])
    steadily.push([kind, here])
    save()
    return true
  },
  /** The last one of these reached nobody, so it doesn't count. */
  giveBack: (kind: Kind): void => {
    sent = read()
    for (const list of [sent, steadily]) {
      const at = list.map(([one]) => one).lastIndexOf(kind)
      if (at >= 0) list.splice(at, 1)
    }
    save()
  }
})
