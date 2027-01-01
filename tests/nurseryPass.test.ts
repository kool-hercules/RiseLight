import { describe, expect, it } from 'vitest'
import { PASS_LIFETIME_MS, passEnd } from '../netlify/functions/_lib/nurseryPass'

const MINUTE = 60_000
const at = (time: string) => Date.parse(`2027-01-01T${time}Z`)
const end = (time: string) => new Date(passEnd(at(time), null)).toISOString().slice(11, 19)

describe('how long a pass holds', () => {
  it('ends just after the next run of the job that wakes the database, 15 minutes away at most', () => {
    expect([end('20:00:20'), end('20:00:19'), end('20:07:00'), end('20:15:05'), end('20:59:59')])
      .toEqual(['20:15:20', '20:00:20', '20:15:20', '20:15:20', '21:00:20'])
    for (let now = at('20:00:00'); now < at('21:00:00'); now += 1_000) {
      const left = passEnd(now, null) - now
      expect(left).toBeGreaterThan(0)
      expect(left).toBeLessThanOrEqual(PASS_LIFETIME_MS)
    }
  })

  it("never outlives a babysitter's access", () => {
    expect(passEnd(at('20:01:00'), at('20:03:00'))).toBe(at('20:03:00'))
    expect(passEnd(at('20:01:00'), at('23:00:00'))).toBe(at('20:15:20'))
  })

  it('leaves the database four moments an hour, however many phones ask every minute', () => {
    const asked = new Set<number>()
    for (const offset of [0, 17_000, 41_000]) {
      // Opened at that moment, which is somebody's doing.
      let pass = passEnd(at('00:00:00') + offset, null)
      for (let now = at('00:00:00') + offset; now < at('10:00:00'); now += MINUTE) {
        if (now < pass) continue
        asked.add(Math.floor((now - 20_000) / MINUTE) % 15)
        pass = passEnd(now, null)
      }
    }
    // Always within the minute after :00:20, :15:20, :30:20 and :45:20.
    expect([...asked]).toEqual([0])
  })
})
