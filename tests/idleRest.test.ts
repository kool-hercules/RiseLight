// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_EVERY_MS, createIdleRest, LONGEST_PAUSE_MS, PROOF_LIMIT_MS, QUIET_MS, TICK_MS, UNSEEN_MS } from '../utils/connection/idleRest'

// An iPad may be out of LiveKit only on fresh proof. Everything here that is
// not proof must keep it there, or bring it back.

const may = { rest: true, line: true }
let there = true
let said: string[] = []
/** What our server and the service do with a check and with `sleep`. */
let answer: () => Promise<{ reached: boolean }>
let sleepOk = true
let trouble: string | null = null
/** A service from before it knew of trouble. */
let old = false
/** The trouble named with each `sleep`. */
let named: (string | undefined)[] = []
const check = vi.fn(async (_pass: string) => answer())
const leave = vi.fn(() => { there = false })
const join = vi.fn(() => { there = true })
let rest: ReturnType<typeof createIdleRest>
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const reached = async () => { rest.heard('checked'); return { reached: true } }

const start = () => {
  rest = createIdleRest({
    mayRest: () => may.rest, inLiveKit: () => there, lineOpen: () => may.line, check, leave, join,
    trouble: () => trouble,
    say: message => {
      if (!may.line) return false
      said.push(message.type)
      if (message.type === 'sleep') {
        named.push(message.capture)
        if (sleepOk) queueMicrotask(() => rest.heard('sleep-ok', old ? undefined : message.capture))
      }
      return true
    }
  })
  rest.pass('p')
  rest.joined(true)
}
const asleep = async () => {
  start()
  await pass(UNSEEN_MS + TICK_MS)
  expect(leave).toHaveBeenCalledTimes(1)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  Object.assign(may, { rest: true, line: true })
  there = true
  said = []
  sleepOk = true
  trouble = null
  old = false
  named = []
  answer = reached
})
afterEach(() => { rest.stop(); vi.useRealTimers() })

describe('leaving LiveKit', () => {
  it('waits until no phone can be left that nobody would call it for', async () => {
    start()
    await pass(UNSEEN_MS - TICK_MS)
    expect(check).not.toHaveBeenCalled()
    await pass(2 * TICK_MS)
    expect(check).toHaveBeenCalledExactlyOnceWith('p')
    expect(said).toEqual(['sleep'])
    expect(leave).toHaveBeenCalledTimes(1)
  })

  it('leaves five minutes after the last phone, and fifteen after one that LiveKit lost', async () => {
    start()
    await pass(UNSEEN_MS - TICK_MS)
    may.rest = false
    rest.stirred()
    await pass(60_000)
    may.rest = true
    await pass(QUIET_MS - TICK_MS)
    expect(leave).not.toHaveBeenCalled()
    rest.unseen()
    await pass(UNSEEN_MS - TICK_MS)
    expect(leave).not.toHaveBeenCalled()
    await pass(2 * TICK_MS)
    expect(leave).toHaveBeenCalledTimes(1)
  })

  it.each<[string, () => void]>([
    ['the family is not listed', () => rest.joined(false)],
    ['the line is down', () => { may.line = false }],
    ['there is nothing to check it with', () => rest.pass(null)],
    ['something is open, or the camera might not open', () => { may.rest = false }]
  ])('asks for nothing and stays while %s', async (_why, change) => {
    start()
    change()
    await pass(4 * 60 * 60_000)
    expect(check).not.toHaveBeenCalled()
    expect(leave).not.toHaveBeenCalled()
  })

  it.each<[string, () => void]>([
    ['our server says it was not reached', () => { answer = async () => ({ reached: false }) }],
    ['only our server says it was reached', () => { answer = async () => ({ reached: true }) }],
    ['only the word itself arrives', () => { answer = async () => { rest.heard('checked'); return { reached: false } } }],
    ['our server never answers', () => { answer = () => { rest.heard('checked'); return new Promise(() => undefined) } }],
    ['the check fails', () => { answer = async () => { throw new Error('429') } }],
    ['the service says nothing to sleep', () => { sleepOk = false }]
  ])('stays when %s, and asks less and less', async (_why, change) => {
    start()
    change()
    await pass(UNSEEN_MS + 2 * PROOF_LIMIT_MS + 2 * TICK_MS)
    expect(check).toHaveBeenCalledTimes(1)
    expect(said.at(-1)).toBe('awake')
    await pass(2 * QUIET_MS - 60_000)
    expect(check).toHaveBeenCalledTimes(1)
    await pass(24 * 60 * 60_000)
    expect(check.mock.calls.length).toBeLessThan(30)
    expect(leave).not.toHaveBeenCalled()
    expect(LONGEST_PAUSE_MS).toBe(60 * 60_000)
  })

  it.each<[string, () => void]>([
    ['a phone comes', () => rest.stirred()],
    ['it is called', () => rest.heard('wake')],
    ['the line ends', () => rest.lineLost()],
    ['the camera is needed', () => { may.rest = false }],
    ['LiveKit is lost', () => { there = false }]
  ])('stays when %s at the last moment', async (_what, change) => {
    start()
    answer = async () => { rest.heard('checked'); change(); return { reached: true } }
    await pass(UNSEEN_MS + TICK_MS)
    expect(check).toHaveBeenCalledTimes(1)
    expect(leave).not.toHaveBeenCalled()
    expect(said).not.toContain('sleep')
  })

  it('stays when a phone comes between "sleep" and its answer, whatever the answer', async () => {
    sleepOk = false
    start()
    await pass(UNSEEN_MS + TICK_MS)
    expect(said).toEqual(['sleep'])
    rest.stirred()
    rest.heard('sleep-ok')
    await pass(PROOF_LIMIT_MS)
    expect(said).toEqual(['sleep', 'awake'])
    expect(leave).not.toHaveBeenCalled()
  })
})

describe('while it is away', () => {
  it('checks every two minutes and stays away for as long as that works', async () => {
    await asleep()
    await pass(60 * 60_000)
    expect(check).toHaveBeenCalledTimes(31)
    expect(join).not.toHaveBeenCalled()
  })

  it.each<[string, () => void, number]>([
    ['it is called', () => rest.heard('wake'), 0],
    ['a phone watches directly', () => rest.stirred(), 0],
    ['the line ends', () => rest.lineLost(), 0],
    ['the camera might no longer open, or the page is hidden', () => { may.rest = false }, TICK_MS],
    ['the page was stopped', () => { vi.setSystemTime(Date.now() + 10 * 60_000) }, TICK_MS],
    ['the check says no', () => { answer = async () => ({ reached: false }) }, CHECK_EVERY_MS + PROOF_LIMIT_MS],
    ['the word never arrives', () => { answer = async () => ({ reached: true }) }, CHECK_EVERY_MS + PROOF_LIMIT_MS],
    ['our server is gone', () => { answer = async () => { throw new TypeError('no network') } }, CHECK_EVERY_MS + PROOF_LIMIT_MS]
  ])('goes back at once when %s', async (_what, change, within) => {
    await asleep()
    change()
    await pass(within)
    expect(join).toHaveBeenCalledTimes(1)
    expect(said).toEqual(['sleep', 'awake'])
    // And does not leave again on an answer to an old question.
    rest.heard('checked')
    rest.heard('sleep-ok')
    await pass(PROOF_LIMIT_MS)
    expect(leave).toHaveBeenCalledTimes(1)
  })

  it('goes back even if it can no longer say so', async () => {
    await asleep()
    may.line = false
    rest.lineLost()
    expect(join).toHaveBeenCalledTimes(1)
  })

  it('does not join twice when something else connects it, or once the monitor is off', async () => {
    await asleep()
    rest.joining()
    expect(join).not.toHaveBeenCalled()
    expect(said.at(-1)).toBe('awake')
    there = true
    rest.joined(true)
    await pass(UNSEEN_MS + TICK_MS)
    expect(leave).toHaveBeenCalledTimes(2)
    rest.stop()
    rest.lineLost()
    await pass(60 * 60_000)
    expect(join).not.toHaveBeenCalled()
  })
})

describe('trouble with the camera or microphone while it is away', () => {
  it('is told once at each change, also that it is over, without going back', async () => {
    await asleep()
    trouble = 'failed'
    await pass(3 * TICK_MS)
    trouble = 'camera'
    await pass(3 * TICK_MS)
    trouble = null
    await pass(60 * 60_000)
    expect(named).toEqual([undefined, 'failed', 'camera', undefined])
    expect(join).not.toHaveBeenCalled()
  })

  it('is told as it leaves', async () => {
    trouble = 'blocked'
    await asleep()
    expect(named).toEqual(['blocked'])
    await pass(60_000)
    expect(named).toHaveLength(1)
  })

  it.each([['doesn’t know of it', () => { old = true }], ['doesn’t answer', () => { sleepOk = false }], ['is gone', () => { may.line = false }]])(
    'brings it back when the service %s: phones would read Ready', async (_what, change) => {
      await asleep()
      change()
      trouble = 'failed'
      await pass(TICK_MS + PROOF_LIMIT_MS + 100)
      expect(join).toHaveBeenCalledTimes(1)
      expect(said.at(-1)).toBe(may.line ? 'awake' : 'sleep')
    })

  it('keeps it in LiveKit where the service doesn’t know of it', async () => {
    old = true
    trouble = 'failed'
    start()
    await pass(3 * 60 * 60_000)
    expect(leave).not.toHaveBeenCalled()
  })
})
