import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createNoticeSender, SAME_FOR_MS, TOO_OLD_MS, type SentNotice } from '../utils/roomNotice/sendNotice'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => vi.useRealTimers())

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const sender = (answer: () => Promise<boolean>) => {
  const send = vi.fn((_to: string, _notice: SentNotice, _signal: AbortSignal) => answer())
  return { send, ...createNoticeSender({ to: () => 'room', wanted: () => true, send }) }
}
const refused = (status: number) => Object.assign(new Error('no'), { status })

it('sends one that gets through once', async () => {
  const { send, tell } = sender(async () => true)
  void tell('sound')
  await pass(10 * 60_000)
  expect(send).toHaveBeenCalledTimes(1)
})

it.each([['the network fails', new Error('offline')], ['our server fails', refused(503)]])('tries again when %s, as the same notice, and stops once it is through', async (_what, cause) => {
  let fails = 2
  const { send, tell } = sender(async () => { if (fails-- > 0) throw cause; return true })
  void tell('sound')
  await pass(10 * 60_000)
  expect(send).toHaveBeenCalledTimes(3)
  expect(new Set(send.mock.calls.map(([, { id }]) => id)).size).toBe(1)
})

it('gives every notice its own ID', async () => {
  const { send, tell } = sender(async () => true)
  await tell('sound')
  await tell('sound')
  expect(new Set(send.mock.calls.map(([, { id }]) => id)).size).toBe(2)
})

it('takes our server’s no for an answer', async () => {
  const { send, tell } = sender(async () => { throw refused(403) })
  void tell('sound')
  await pass(10 * 60_000)
  expect(send).toHaveBeenCalledTimes(1)
})

it.each([['fails', async () => { throw new Error('offline') }], ['never answers', () => new Promise<never>(() => undefined)]])('sends none that is too old when the network %s', async (_what, answer) => {
  const { send, tell } = sender(answer)
  const from = Date.now()
  const asked: number[] = []
  send.mockImplementation(() => { asked.push(Date.now() - from); return answer() })
  void tell('sound')
  await pass(10 * 60_000)
  expect(asked.length).toBeGreaterThan(1)
  expect(Math.max(...asked)).toBeLessThan(TOO_OLD_MS)
  // Nor may one still be on its way.
  const signal = send.mock.calls.at(-1)![2]
  if (_what === 'never answers') expect(signal.aborted).toBe(true)
})

it('sends none that is too old when the page was asleep in between', async () => {
  const { send, tell } = sender(async () => { throw new Error('offline') })
  void tell('sound')
  await pass(0)
  vi.setSystemTime(Date.now() + 60 * 60_000)
  await pass(60_000)
  expect(send).toHaveBeenCalledTimes(1)
})

it('sends none that is too old when the clock is set back in between', async () => {
  const { send, tell } = sender(async () => { throw new Error('offline') })
  void tell('sound')
  await pass(1_000)
  vi.setSystemTime(Date.now() - 60 * 60_000)
  await pass(2 * 60 * 60_000)
  expect(send.mock.calls.length).toBeLessThan(6)
})

it('is dropped for good, with the request that is on its way', async () => {
  const { send, tell, drop } = sender(() => new Promise<never>(() => undefined))
  void tell('sound')
  await pass(1_000)
  drop()
  expect(send.mock.calls[0][2].aborted).toBe(true)
  await pass(60_000)
  expect(send).toHaveBeenCalledTimes(1)
  // The next one is another matter.
  void tell('sound')
  await pass(0)
  expect(send).toHaveBeenCalledTimes(2)
})

it('tries only the newest again: a sound replaces a movement', async () => {
  const { send, tell } = sender(async () => { throw new Error('offline') })
  void tell('motion')
  await pass(0)
  void tell('sound')
  await pass(60_000)
  expect(send.mock.calls.map(([, { notice }]) => notice).filter(notice => notice === 'motion')).toHaveLength(1)
  expect(send.mock.calls.length).toBeGreaterThan(2)
})

it('says whether anybody was told: not when our server has passed on too many, or nothing gets through', async () => {
  expect(await sender(async () => true).tell('sound')).toBe('told')
  const full = sender(async () => false)
  expect(await full.tell('sound')).toBe('nobody')
  expect(full.send).toHaveBeenCalledTimes(1)
  const lost = sender(async () => { throw new Error('offline') }).tell('sound')
  await pass(60_000)
  expect(await lost).toBe('no answer')
  const failing = sender(async () => { throw refused(503) }).tell('sound')
  await pass(60_000)
  expect(await failing).toBe('nobody')
})

it('counts one that reached some phones as told, whatever comes of the others', async () => {
  const some = Object.assign(refused(503), { reason: 'some_told' })
  const causes = [refused(503), some, refused(503), new Error('offline')]
  const { send, tell } = sender(async () => { throw causes[Math.min(send.mock.calls.length, causes.length) - 1] })
  const told = tell('sound')
  await pass(60_000)
  expect(send.mock.calls.length).toBeGreaterThan(2)
  expect(await told).toBe('told')
  // The next one is for everybody.
  void tell('sound')
  await pass(0)
  expect(send.mock.calls.at(-1)![1].id).not.toBe(send.mock.calls[0][1].id)
})

it('tries an unanswered sound again as the same notice, which our server may have passed on, but not for long', async () => {
  const { send, tell, drop } = sender(async () => { throw new Error('offline') })
  const ids = () => [...new Set(send.mock.calls.map(([, { id }]) => id))]
  const after = async (ms: number) => { await pass(ms); void tell('sound'); await pass(0); return ids().length }
  expect(await after(0)).toBe(1)
  expect(await after(60_000)).toBe(1)
  expect(await after(SAME_FOR_MS - 60_000)).toBe(2)
  // Somebody looked in between: another matter.
  drop()
  expect(await after(60_000)).toBe(3)
  // Movement never goes by the name of a sound.
  void tell('motion')
  await pass(0)
  expect(ids()).toHaveLength(4)
})
