import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAllowance, forgetAllowanceForTests } from '../utils/roomNotice/allowance'
import { apart, decodeNotices, encodeNotices, withNotices, type NoticesReport } from '../utils/roomNotice/noticeReport'

const REPORTS: NoticesReport[] = ['off', 'waits', ...([true, false, null] as const).flatMap(hears => ([true, false, 'dark', null] as const).map(sees => ({ hears, sees })))]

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

  it('outlives a reload, and never lets other noise have crying’s share', () => {
    const now = 1_000 * MINUTE
    const take = (kind: 'crying' | 'noise' | 'motion', at = now) => { forgetAllowanceForTests(); return createAllowance(() => at).take(kind) }
    expect(Array.from({ length: 5 }, () => take('noise'))).toEqual([true, true, true, false, false])
    expect(Array.from({ length: 4 }, () => take('crying'))).toEqual([true, true, true, false])
    expect(Array.from({ length: 7 }, () => take('motion')).filter(Boolean)).toHaveLength(6)
    expect(take('crying', now + 59 * MINUTE)).toBe(false)
    expect(take('crying', now + 60 * MINUTE)).toBe(true)
  })
  it('doesn’t hold up crying after the clock was set back', () => {
    const late = createAllowance(() => 3_000 * MINUTE)
    for (let one = 0; one < 6; one++) late.take('crying')
    expect(createAllowance(() => 1_000 * MINUTE).take('crying')).toBe(true)
  })
  it('goes on counting where nothing can be stored, or something else is', () => {
    stored.set('riselight-room-notices-sent-v1', '[["crying"],7,{"a":1}]')
    vi.stubGlobal('window', { localStorage: { getItem: () => 'damaged', setItem: () => { throw new Error('full') } } })
    const allowance = createAllowance(() => MINUTE)
    expect(Array.from({ length: 7 }, () => allowance.take('crying')).filter(Boolean)).toHaveLength(6)
  })
})
