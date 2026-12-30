// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPatience, QUIET_SPELL_MS } from '../utils/inLimit'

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

const back = () => window.dispatchEvent(new Event('online'))

it('ends a request from before the network returned and asks again, once until something is answered', async () => {
  const inTime = createPatience()
  const signals: AbortSignal[] = []
  let answer!: { resolve: (value: string) => void; reject: (cause: unknown) => void }
  const ask = () => inTime(signal => {
    signals.push(signal)
    return new Promise<string>((resolve, reject) => { answer = { resolve, reject } })
  })
  const got = ask()
  await vi.advanceTimersByTimeAsync(5_000)
  const late = answer
  back()
  await vi.advanceTimersByTimeAsync(0)
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, false])
  await vi.advanceTimersByTimeAsync(14_000)
  back()
  await vi.advanceTimersByTimeAsync(0)
  expect(signals).toHaveLength(2)
  late.resolve('old')
  answer.resolve('new')
  expect(await got).toBe('new')
  // Nothing listens any more.
  back()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(signals).toHaveLength(2)

  // The server's error is an answer too, a network that fails is none.
  for (const [cause, more] of [[Object.assign(new Error('busy'), { status: 503 }), 2], [new TypeError('no network'), 1]] as const) {
    const first = ask().catch(() => undefined)
    back()
    await vi.advanceTimersByTimeAsync(0)
    answer.reject(cause)
    await first
    const asked = signals.length
    const second = ask().catch(() => undefined)
    back()
    await vi.advanceTimersByTimeAsync(0)
    expect(signals).toHaveLength(asked + more)
    answer.resolve('done')
    await second
  }
})

it('keeps the longer limit when it asks again for the network', async () => {
  const inTime = createPatience()
  await limit(inTime)
  const from = Date.now()
  let took = 0
  void inTime(never).catch(() => { took = (Date.now() - from) / 1_000 })
  await vi.advanceTimersByTimeAsync(5_000)
  back()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(took).toBe(35)
})
