import { inLimit, TOKEN_LIMIT_MS } from '../inLimit'
import type { NoticeChoice } from './noticeSign'

// How a nursery iPad keeps to what phones chose. Our server says so with every answer
// to it, and through LiveKit when something changed. By itself the iPad asks only when
// an answer says it must: each time may wake the database, which costs money.

export interface ChoicesAnswer {
  /** None: nobody wants to be told. */
  notices?: Exclude<NoticeChoice, 'off'>
  noticesAskInMs?: number
  /** Everybody who wants to be told loses access by then. */
  noticesEndInMs?: number
  /** It couldn't be looked up, which is not Off. */
  noticesUnknown?: true
}

/** Whether alerts are there at all for this family. */
export const hasAlerts = ({ notices, noticesAskInMs, noticesUnknown }: ChoicesAnswer): boolean =>
  Boolean(notices || noticesUnknown) || noticesAskInMs !== undefined

/** After no answer. */
export const AGAIN_AFTER_MS = [60_000, 10 * 60_000, 60 * 60_000] as const
/** So long what phones chose holds without another real answer: a little over the day after which it asks, */
export const HOLDS_MS = 26 * 60 * 60_000
/** or, where everybody's access has ended by then, this long after that. */
export const HOLDS_AFTER_ACCESS_MS = 60 * 60_000
const LOOK_EVERY_MS = 5_000

export const createChoiceAsk = (options: {
  ask: (signal: AbortSignal) => Promise<ChoicesAnswer>
  /** Never called with an answer that says nothing. */
  heard: (answer: ChoicesAnswer) => void
  /** There was no answer for so long that nobody can say what phones want. */
  lapsed: () => void
}) => {
  let asked = 0
  /** The newest question with an answer. What comes back for an older one is over. */
  let answered = 0
  let unanswered = 0
  // By both clocks: one can be set back, and the other stands still while the iPad sleeps.
  type Moment = { date: number; steady: number } | null
  let due: Moment = null
  let holdsUntil: Moment = null
  let timer: ReturnType<typeof setInterval> | null = null
  let lastNews: string | undefined
  let asking: AbortController | null = null
  let onceMore = false

  const plan = (next: Moment): void => {
    due = next
    if (due || holdsUntil) return void (timer ??= setInterval(look, LOOK_EVERY_MS))
    if (timer) clearInterval(timer)
    timer = null
  }
  const within = (ms: number): { date: number; steady: number } => ({ date: Date.now() + ms, steady: performance.now() + ms })
  const isPast = (moment: Moment): boolean => moment !== null && (Date.now() >= moment.date || performance.now() >= moment.steady)

  /** Something is being asked. Call the result with its answer, or null if there was none. */
  const begin = (): ((answer: ChoicesAnswer | null) => void) => {
    const mine = ++asked
    return answer => {
      if (mine <= answered) return
      if (!answer || answer.noticesUnknown) {
        // Whatever was due sooner stays due.
        const next = within(AGAIN_AFTER_MS[Math.min(unanswered++, AGAIN_AFTER_MS.length - 1)]!)
        plan(due && due.steady < next.steady ? due : next)
        if (answer) options.heard(answer)
        return
      }
      answered = mine
      unanswered = 0
      holdsUntil = answer.notices ? within(Math.min(HOLDS_MS, (answer.noticesEndInMs ?? Infinity) + HOLDS_AFTER_ACCESS_MS)) : null
      plan(answer.noticesAskInMs === undefined ? null : within(answer.noticesAskInMs))
      options.heard(answer)
    }
  }

  const ask = async (): Promise<void> => {
    // What was just asked may have been answered before the change.
    if (asking) { onceMore = true; return }
    const own = asking = new AbortController()
    plan(null)
    const over = begin()
    const answer = await inLimit(options.ask(own.signal), TOKEN_LIMIT_MS, () => own.abort()).catch((cause: unknown) => {
      const { status } = (cause ?? {}) as { status?: unknown }
      // No longer this family's iPad: nobody may be told. It may be a passing fault all the same.
      if (status === 401 || status === 403) options.heard({ noticesAskInMs: 0 })
      return null
    })
    if (asking !== own) return
    asking = null
    over(answer)
    if (!onceMore) return
    onceMore = false
    void ask()
  }
  const look = (): void => {
    if (isPast(due)) void ask()
    // After a night asleep, or a clock set forward, it asks first.
    if (asking || !unanswered || !isPast(holdsUntil)) return
    holdsUntil = null
    options.lapsed()
  }

  return {
    begin,
    /** What the room says: another `id` each time phones may have chosen something else. */
    news: (id: string | undefined): void => {
      if (!id || id === lastNews) return
      lastNews = id
      void ask()
    },
    /** Nothing more is asked, and no answer counts that is still on its way. */
    stop: (): void => {
      answered = asked
      unanswered = 0
      asking?.abort()
      asking = null
      onceMore = false
      holdsUntil = null
      plan(null)
    }
  }
}
