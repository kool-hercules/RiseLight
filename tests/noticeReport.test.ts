import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAllowance, forgetAllowanceForTests } from '../utils/roomNotice/allowance'
import { apart, decodeNotices, encodeNotices, withNotices, type NoticesReport } from '../utils/roomNotice/noticeReport'

const REPORTS: NoticesReport[] = ['off', 'waits', 'stopped', 'full', ...([true, false, null] as const).flatMap(hears => ([true, false, 'dark', null] as const).map(sees => ({ hears, sees })))]

describe('what an iPad says of alerts', () => {
  it('comes through whole, beside what it says of its camera, and short enough for the connection service', () => {
    for (const report of REPORTS) {
      expect(decodeNotices(encodeNotices(report))).toEqual(report)
      const word = withNotices('camera-blocked', report)
      expect(word.length).toBeLessThanOrEqual(40)
      expect(apart(word)).toEqual({ capture: 'camera-blocked', notices: report })
    }
  })
  it('is nothing from an iPad without alerts, or in words nobody knows', () => {
    expect(withNotices('ready', null)).toBe('ready')
    expect(apart('failed')).toEqual({ capture: 'failed', notices: null })
    for (const text of [undefined, null, '', 'y', 'yyy', 'dy', 'x-', 7]) expect(decodeNotices(text)).toBeNull()
  })
})

describe('how many alerts an iPad asks for within an hour', () => {
  const stored = new Map<string, string>()
  beforeEach(() => {
    forgetAllowanceForTests()
    stored.clear()
    vi.stubGlobal('window', { localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) } })
    return () => vi.unstubAllGlobals()
  })
  const MINUTE = 60_000

  /** As after a reload, each time. */
  const take = (kind: 'crying' | 'noise' | 'motion', at: number) => { forgetAllowanceForTests(); return createAllowance(() => at, () => 0).take(kind) }
  const NOW = 1_000 * MINUTE

  it('outlives a reload, lasts a minute longer than our server’s hour, and is never about crying', () => {
    expect(Array.from({ length: 5 }, () => take('noise', NOW))).toEqual([true, true, true, false, false])
    expect(Array.from({ length: 7 }, () => take('motion', NOW)).filter(Boolean)).toHaveLength(6)
    expect(Array.from({ length: 12 }, (_, at) => take('crying', NOW + at * 5 * MINUTE))).not.toContain(false)
    expect(take('crying', NOW + 59 * MINUTE)).toBe(false)
    expect(take('noise', NOW + 60.5 * MINUTE)).toBe(false)
    forgetAllowanceForTests()
    stored.clear()
    for (let one = 0; one < 3; one++) take('noise', NOW)
    expect(take('noise', NOW + 60.5 * MINUTE)).toBe(false)
    expect(take('noise', NOW + 61 * MINUTE)).toBe(true)
  })
  it('never holds up crying for a clock that was wrong', () => {
    let [clock, steady] = [3_000 * MINUTE, 0]
    const allowance = createAllowance(() => clock, () => steady)
    expect(allowance.take('crying')).toBe(true)
    clock = NOW
    expect(allowance.take('crying')).toBe(true)
    // And what was told at a later time never counts again once that time comes.
    clock = 3_000 * MINUTE + 1
    expect(allowance.take('crying')).toBe(true)
  })
  it('lets no more noise out when the clock is set', () => {
    let [clock, steady] = [NOW, 0]
    const allowance = createAllowance(() => clock, () => steady)
    for (let one = 0; one < 3; one++) expect(allowance.take('noise')).toBe(true)
    for (const at of [NOW - 600 * MINUTE, NOW + 600 * MINUTE]) { clock = at; expect(allowance.take('noise')).toBe(false) }
    steady = 61 * MINUTE
    clock = NOW + 700 * MINUTE
    expect(allowance.take('noise')).toBe(true)
  })
  it('goes on counting where nothing can be stored, or something else is', () => {
    stored.set('riselight-room-notices-sent-v1', '[["crying"],7,{"a":1}]')
    expect(take('crying', NOW)).toBe(true)
    vi.stubGlobal('window', { localStorage: { getItem: () => 'damaged', setItem: () => { throw new Error('full') } } })
    forgetAllowanceForTests()
    const allowance = createAllowance(() => MINUTE, () => 0)
    expect(Array.from({ length: 7 }, () => allowance.take('noise')).filter(Boolean)).toHaveLength(3)
  })
})
