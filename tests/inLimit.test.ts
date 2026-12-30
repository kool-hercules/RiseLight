// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPatience, QUIET_SPELL_MS, RESTART_EVERY_MS } from '../utils/inLimit'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const never = (): Promise<never> => new Promise(() => undefined)
/** How long it waits for an answer that never comes, in seconds. */
const limit = async (inTime: ReturnType<typeof createPatience>): Promise<number> => {
  const from = Date.now()
  let took = 0
  const done = inTime(never).catch(() => { took = (Date.now() - from) / 1_000 })
  await vi.advanceTimersByTimeAsync(60_000)
  await done
  // As if the next one was asked at once.
  vi.setSystemTime(from + took * 1_000)
  return took
}

it('waits longer after each request without an answer', async () => {
  const inTime = createPatience()
  expect([await limit(inTime), await limit(inTime), await limit(inTime), await limit(inTime)]).toEqual([15, 30, 60, 60])
})

it.each([
  ['an answer', () => Promise.resolve(1)],
  ['a refusal or a network that fails at once', () => Promise.reject(new Error('no'))]
])('starts from the shortest limit again after %s', async (_, ask) => {
  const inTime = createPatience()
  await limit(inTime)
  await limit(inTime)
  await inTime(ask).catch(() => undefined)
  expect(await limit(inTime)).toBe(15)
})

it('starts from the shortest limit again after a quiet spell, and not before', async () => {
  const inTime = createPatience()
  await limit(inTime)
  vi.setSystemTime(Date.now() + QUIET_SPELL_MS - 1)
  expect(await limit(inTime)).toBe(30)
  vi.setSystemTime(Date.now() + QUIET_SPELL_MS)
  expect(await limit(inTime)).toBe(15)
})

it('ends a request from before the network returned and asks again, not more often than every 10 seconds', async () => {
  const inTime = createPatience()
  const signals: AbortSignal[] = []
  let answer!: (value: string) => void
  const got = inTime(signal => {
    signals.push(signal)
    return new Promise<string>(resolve => { answer = resolve })
  })
  const back = () => window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(5_000)
  const late = answer
  back()
  await vi.advanceTimersByTimeAsync(0)
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, false])
  back()
  await vi.advanceTimersByTimeAsync(RESTART_EVERY_MS - 1)
  back()
  await vi.advanceTimersByTimeAsync(0)
  expect(signals).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(1)
  back()
  await vi.advanceTimersByTimeAsync(0)
  expect(signals).toHaveLength(3)
  late('old')
  answer('new')
  expect(await got).toBe('new')
  // Nothing listens any more.
  back()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(signals).toHaveLength(3)
})
