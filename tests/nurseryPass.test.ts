import { describe, expect, it } from 'vitest'
import { PASS_LIFETIME_MS, passEnd } from '../netlify/functions/_lib/nurseryPass'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const at = (time: string) => Date.parse(`2027-01-01T${time}Z`)
const end = (time: string) => new Date(passEnd(at(time), null)).toISOString().slice(11, 19)

describe('how long a pass holds', () => {
  it('ends just after the next hourly run of the job that wakes the database, an hour away at most', () => {
    expect([end('20:00:20'), end('20:00:19'), end('20:07:00'), end('20:15:05'), end('20:59:59')])
      .toEqual(['21:00:20', '20:00:20', '21:00:20', '21:00:20', '21:00:20'])
    for (let now = at('20:00:00'); now < at('22:00:00'); now += 1_000) {
      const left = passEnd(now, null) - now
      expect(left).toBeGreaterThan(0)
      expect(left).toBeLessThanOrEqual(PASS_LIFETIME_MS)
    }
  })

  it("never outlives a babysitter's access", () => {
    expect(passEnd(at('20:01:00'), at('20:03:00'))).toBe(at('20:03:00'))
    expect(passEnd(at('20:01:00'), at('20:48:00'))).toBe(at('20:48:00'))
    expect(passEnd(at('20:01:00'), at('23:00:00'))).toBe(at('21:00:20'))
  })

  it('has every page ask the database in the minute after the job, each at its own second', () => {
    const asked = new Map<number, number[]>()
    for (let offset = 0; offset < MINUTE; offset += 1_000) {
      // Opened at that moment, which is somebody's doing.
      let pass = passEnd(at('00:05:00') + offset, null)
      for (let now = at('00:05:00') + offset; now < at('10:30:00'); now += MINUTE) {
        if (now < pass) continue
        const hour = Math.floor(now / HOUR)
        asked.set(hour, [...asked.get(hour) ?? [], now % HOUR])
        pass = passEnd(now, null)
      }
    }
    expect(asked.size).toBe(10)
    // Sixty pages, sixty different seconds: from 20 to 79 after the full hour, and the iPads ask at 30.
    const seconds = Array.from({ length: 60 }, (_, second) => (20 + second) * 1_000)
    for (const moments of asked.values()) expect(moments.sort((a, b) => a - b)).toEqual(seconds)
  })
})
