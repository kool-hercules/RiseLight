import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createChoiceAsk, HOLDS_AFTER_ACCESS_MS, HOLDS_MS, type ChoicesAnswer } from '../utils/roomNotice/askChoices'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const ON: ChoicesAnswer = { notices: 'sound', noticesAskInMs: DAY }
const OFF: ChoicesAnswer = { noticesAskInMs: DAY }

beforeEach(() => { vi.useFakeTimers({ now: new Date('2027-01-01T20:00:00Z') }) })
afterEach(() => vi.useRealTimers())

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const start = () => {
  const ask = vi.fn(async (_signal: AbortSignal): Promise<ChoicesAnswer> => { throw new Error('offline') })
  const [heard, lapsed] = [vi.fn(), vi.fn()]
  return { ask, heard, lapsed, ...createChoiceAsk({ ask, heard, lapsed }) }
}

it('goes by the newest question, in whatever order the answers come', () => {
  const choices = start()
  const [older, newer] = [choices.begin(), choices.begin()]
  newer(OFF)
  older(ON)
  expect(choices.heard.mock.calls).toEqual([[OFF]])
})

it('asks once more when something changes while it is asking', async () => {
  const choices = start()
  const answers: ((answer: ChoicesAnswer) => void)[] = []
  choices.ask.mockImplementation(() => new Promise(resolve => { answers.push(resolve) }))
  choices.news('one')
  choices.news('two')
  choices.news('three')
  await pass(0)
  expect(choices.ask).toHaveBeenCalledTimes(1)
  answers[0]!(ON)
  await pass(0)
  expect(choices.ask).toHaveBeenCalledTimes(2)
  answers[1]!(OFF)
  await pass(MINUTE)
  expect(choices.ask).toHaveBeenCalledTimes(2)
  expect(choices.heard).toHaveBeenLastCalledWith(OFF)
})

describe('with one clock that says nothing', () => {
  it('asks by the time of day when the other stood still, as while the iPad sleeps', async () => {
    const choices = start()
    vi.spyOn(performance, 'now').mockReturnValue(5)
    choices.begin()(ON)
    await pass(DAY + 5_000)
    expect(choices.ask).toHaveBeenCalled()
  })
  it('asks by the steady one when the time of day was set back', async () => {
    const choices = start()
    choices.begin()(ON)
    vi.setSystemTime(Date.now() - 300 * DAY)
    await pass(DAY + 5_000)
    expect(choices.ask).toHaveBeenCalled()
  })
})

describe('when our server stays silent', () => {
  it('stops 26 hours after its last answer, and not before, and goes on asking', async () => {
    const choices = start()
    choices.begin()(ON)
    await pass(HOLDS_MS - 10_000)
    expect(choices.lapsed).not.toHaveBeenCalled()
    await pass(20_000)
    expect(choices.lapsed).toHaveBeenCalledTimes(1)
    const asked = choices.ask.mock.calls.length
    await pass(3 * DAY)
    expect(choices.lapsed).toHaveBeenCalledTimes(1)
    expect(choices.ask.mock.calls.length - asked).toBe(72)
    choices.ask.mockResolvedValue(ON)
    await pass(HOUR)
    expect(choices.heard).toHaveBeenLastCalledWith(ON)
  })
  it('doesn’t take “can’t say” for an answer', async () => {
    const choices = start()
    choices.ask.mockResolvedValue({ noticesUnknown: true })
    choices.begin()(ON)
    await pass(HOLDS_MS + 10_000)
    expect(choices.lapsed).toHaveBeenCalledTimes(1)
  })
  it('stops an hour after the end of the only access there is', async () => {
    const choices = start()
    choices.begin()({ notices: 'sound', noticesAskInMs: 2 * HOUR, noticesEndInMs: 2 * HOUR })
    await pass(2 * HOUR + HOLDS_AFTER_ACCESS_MS - 10_000)
    expect(choices.lapsed).not.toHaveBeenCalled()
    await pass(20_000)
    expect(choices.lapsed).toHaveBeenCalledTimes(1)
  })
  it('starts the 26 hours again with each answer, and asks first after a long sleep', async () => {
    const choices = start()
    choices.ask.mockResolvedValue(ON)
    choices.begin()(ON)
    await pass(3 * DAY)
    vi.setSystemTime(Date.now() + 3 * DAY)
    await pass(10_000)
    expect(choices.lapsed).not.toHaveBeenCalled()
  })
  it('has nothing to stop where nothing is on, or nobody asks any more', async () => {
    const off = start()
    off.begin()(OFF)
    const over = start()
    over.begin()(ON)
    over.stop()
    await pass(2 * DAY)
    expect(off.lapsed).not.toHaveBeenCalled()
    expect(over.lapsed).not.toHaveBeenCalled()
    expect(over.ask).not.toHaveBeenCalled()
  })
})
