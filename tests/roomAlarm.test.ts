// @vitest-environment happy-dom
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRoomAlarm } from '../composables/useRoomAlarm'
import { RING_ON_IPAD_KEY, useAlarmHere } from '../composables/useAlarmHere'
import { holdNursery } from '../utils/nurseryHere'
import { alarmWave, createAlarmRule, GRACE_MS } from '../utils/roomAlarm'

const web = vi.hoisted(() => {
  class Context extends EventTarget {
    static all: Context[] = []
    static allowed = true
    state = 'suspended'
    sampleRate = 48_000
    frozenAt: number | null = null
    get currentTime() { return this.frozenAt ?? performance.now() / 1_000 }
    destination = {}
    onstatechange: (() => void) | null = null
    ringing = 0
    started = 0
    constructor() { super(); Context.all.push(this) }
    set(state: string) { this.state = state; this.onstatechange?.() }
    async resume() { if (Context.allowed) this.set('running') }
    async suspend() { this.set('suspended'); this.frozenAt = null }
    async close() { this.state = 'closed' }
    createBuffer() { return { copyToChannel: () => undefined } }
    createGain() { return { gain: { setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined }, connect: () => undefined, disconnect: () => undefined } }
    createBufferSource() {
      return { buffer: null, loop: false, connect: () => undefined, disconnect: () => undefined, start: () => { this.ringing++; this.started++ }, stop: () => { this.ringing-- } }
    }
  }
  return { Context }
})

describe('when the alarm rings', () => {
  const run = (rule: ReturnType<typeof createAlarmRule>, from: number, to: number, lost: boolean) => {
    let ringing = false
    for (let at = from; at <= to; at += 1_000) ringing = rule.look(lost, at)
    return ringing
  }
  it('rings until sound is back', () => {
    const rule = createAlarmRule(0)
    expect(run(rule, 1_000, 5_000, false)).toBe(false)
    expect(run(rule, 6_000, 3_600_000, true)).toBe(true)
    expect(rule.look(false, 3_601_000)).toBe(false)
  })
  it('stays stopped until sound has been back and is lost again', () => {
    const rule = createAlarmRule(0)
    run(rule, 1_000, 2_000, true)
    rule.stop()
    expect(run(rule, 3_000, 600_000, true)).toBe(false)
    run(rule, 601_000, 602_000, false)
    expect(rule.look(true, 603_000)).toBe(true)
  })
  it('gives the room a moment to be heard when the page was asleep', () => {
    const rule = createAlarmRule(0)
    run(rule, 1_000, 5_000, false)
    expect(run(rule, 600_000, 601_000, false)).toBe(false)
    expect(run(rule, 602_000, 602_000 + GRACE_MS - 1_000, true)).toBe(false)
    expect(rule.look(true, 602_000 + GRACE_MS)).toBe(true)
  })
  it('still rings where the browser looks only once a minute', () => {
    const rule = createAlarmRule(0)
    rule.look(false, 60_000)
    expect(rule.look(true, 120_000)).toBe(false)
    expect(rule.look(true, 180_000)).toBe(true)
  })
})

it('is a loud sound that never clips, and starts and ends without a click', () => {
  for (const pitch of [880, 1175]) {
    const wave = alarmWave(48_000, pitch)
    const loudest = wave.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0)
    expect(loudest).toBeGreaterThan(0.5)
    expect(loudest).toBeLessThanOrEqual(1)
    expect([wave[0], wave.at(-1)]).toEqual([0, 0])
  }
})

enableAutoUnmount(afterEach)

describe("a room's alarm on the page", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('AudioContext', web.Context)
    web.Context.all = []
    web.Context.allowed = true
  })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
  const room = (place = 0, start = true) => {
    const [on, lostSince, ended] = [ref(start), ref<Date | null>(null), ref(false)]
    let alarm!: ReturnType<typeof useRoomAlarm>
    const wrapper = mount(defineComponent({ setup() { alarm = useRoomAlarm({ on, lostSince, ended, place }); return () => null } }))
    return { on, lostSince, ended, alarm, wrapper }
  }
  const context = () => web.Context.all.at(-1)!

  it('does nothing at all until it is on', async () => {
    const { lostSince } = room(0, false)
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(web.Context.all).toHaveLength(0)
  })

  it('rings when the room is lost, and stops with real sound or the parent only', async () => {
    const { lostSince, alarm } = room()
    await vi.advanceTimersByTimeAsync(2_000)
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(context()).toMatchObject({ ringing: 1, started: 1 })
    lostSince.value = null
    await vi.advanceTimersByTimeAsync(1_000)
    expect(context().ringing).toBe(0)
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(context().ringing).toBe(1)
    alarm.stop()
    expect(context().ringing).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(context().ringing).toBe(0)
  })

  it('says beforehand that it is blocked, and any tap unlocks it', async () => {
    web.Context.allowed = false
    const { alarm } = room()
    await vi.advanceTimersByTimeAsync(0)
    expect(alarm.blocked.value).toBe(true)
    web.Context.allowed = true
    document.body.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(alarm.blocked.value).toBe(false)
    context().set('interrupted')
    expect(alarm.blocked.value).toBe(true)
  })

  it('is blocked when the phone calls it running but its clock stands still, until a tap restarts it', async () => {
    const { alarm } = room()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(alarm.blocked.value).toBe(false)
    context().frozenAt = context().currentTime
    await vi.advanceTimersByTimeAsync(3_000)
    expect(alarm.blocked.value).toBe(true)
    // Resuming what says it is running does nothing.
    const suspend = vi.spyOn(context(), 'suspend')
    alarm.unlock()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(suspend).toHaveBeenCalledTimes(1)
    expect(alarm.blocked.value).toBe(false)
  })

  it('takes the sound back by itself once it rings', async () => {
    const { lostSince, alarm } = room()
    await vi.advanceTimersByTimeAsync(1_000)
    context().set('interrupted')
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(context().state).toBe('running')
    expect(alarm.blocked.value).toBe(false)
  })

  it('rings for each room by itself', async () => {
    const [maya, leo] = [room(0), room(1)]
    await vi.advanceTimersByTimeAsync(1_000)
    maya.lostSince.value = leo.lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(context().ringing).toBe(2)
    maya.alarm.stop()
    expect([maya.alarm.ringing.value, leo.alarm.ringing.value]).toEqual([false, true])
    leo.wrapper.unmount()
    expect(context().ringing).toBe(0)
  })

  it('does not start because the family ended the view, but does not stop for it either', async () => {
    const { lostSince, ended, alarm } = room()
    await vi.advanceTimersByTimeAsync(1_000)
    ended.value = true
    lostSince.value = new Date()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(alarm.ringing.value).toBe(false)
    ended.value = false
    await vi.advanceTimersByTimeAsync(1_000)
    ended.value = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(alarm.ringing.value).toBe(true)
  })
})

const CREDENTIAL = 'riselight_riselight-monitor-credential-v1'
const AGENTS = {
  iPad: 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15',
  Mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  iPhone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15',
  Android: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36'
}

describe('where no alarm may ring', () => {
  let held: { name: string }[] = []
  const device = (userAgent: string, maxTouchPoints: number, side: number) => {
    vi.stubGlobal('navigator', { userAgent, maxTouchPoints, onLine: true, audioSession: { type: 'auto' }, locks: {
      query: async () => ({ held }),
      request: async (name: string, _options: unknown, run: () => Promise<void>) => {
        const lock = { name }
        held.push(lock)
        await run()
        held = held.filter(other => other !== lock)
      }
    } })
    vi.stubGlobal('screen', { width: side, height: side * 1.4 })
  }
  const setUpAs = (role: string) => localStorage.setItem(CREDENTIAL, JSON.stringify({
    deviceId: 'd', secret: 's', role, monitorId: 'm', householdId: 'h', displayName: 'Device'
  }))
  // Storage is loaded on first use, which doesn't go by the stopped clock.
  beforeAll(() => useAlarmHere().recheck())
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('AudioContext', web.Context)
    web.Context.all = []
    web.Context.allowed = true
    localStorage.clear()
    held = []
    device(AGENTS.iPhone, 5, 390)
    setUpAs('viewer')
  })
  afterEach(async () => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    localStorage.clear()
    // One answer for the whole page, so it has to be taken back between tests.
    await useAlarmHere().recheck()
  })
  const lose = async (lostBefore = false) => {
    const [on, lostSince] = [ref(!lostBefore), ref<Date | null>(lostBefore ? new Date() : null)]
    let alarm!: ReturnType<typeof useRoomAlarm>
    mount(defineComponent({ setup() { alarm = useRoomAlarm({ on, lostSince, ended: ref(false), place: 0 }); return () => null } }))
    await vi.advanceTimersByTimeAsync(2_000)
    if (!lostBefore) lostSince.value = new Date()
    return { on, lostSince, alarm }
  }
  const started = () => web.Context.all.reduce((sum, context) => sum + context.started, 0)
  const ringing = () => web.Context.all.reduce((sum, context) => sum + context.ringing, 0)

  it.each([
    ['an iPhone', AGENTS.iPhone, 5, 390],
    ['an iPhone asking for desktop pages', AGENTS.Mac, 5, 440],
    ['a Mac', AGENTS.Mac, 0, 900],
    ['an Android phone', AGENTS.Android, 5, 412]
  ])('rings on %s', async (_, agent, touch, side) => {
    device(agent, touch, side)
    const { alarm } = await lose()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(ringing()).toBe(1)
    expect(alarm.quiet.value).toBeNull()
  })

  it.each([['an iPad', AGENTS.iPad, 744], ['an iPad that says it is a Mac', AGENTS.Mac, 820]])('stays silent on %s until a parent turns ringing on, and again once it is off', async (_, agent, side) => {
    device(agent, 5, side)
    const { alarm } = await lose()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(started()).toBe(0)
    expect([alarm.quiet.value, alarm.blocked.value, alarm.unable.value]).toEqual(['ipad', false, false])
    useAlarmHere().setRingOnIpad(true)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(ringing()).toBe(1)
    expect(localStorage.getItem(RING_ON_IPAD_KEY)).toBe('on')
    useAlarmHere().setRingOnIpad(false)
    expect(ringing()).toBe(0)
  })

  it('stops within moments, and stays silent, when another tab makes the device a nursery', async () => {
    await lose()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(ringing()).toBe(1)
    setUpAs('monitor')
    await vi.advanceTimersByTimeAsync(1_500)
    expect(ringing()).toBe(0)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(started()).toBe(1)
  })

  it('never rings on a nursery, not even on an iPad where ringing was turned on', async () => {
    device(AGENTS.iPad, 5, 820)
    localStorage.setItem(RING_ON_IPAD_KEY, 'on')
    setUpAs('monitor')
    const { alarm } = await lose()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(started()).toBe(0)
    expect(alarm.quiet.value).toBe('nursery')
  })

  it('stays silent while a nursery page is open in any tab, and rings again after it', async () => {
    const release = holdNursery()
    await lose()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(started()).toBe(0)
    release()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(ringing()).toBe(1)
  })

  it.each([['fails', () => Promise.reject(new Error('no'))], ['never answers', () => new Promise(() => undefined)]])('still rings on a phone where asking about other tabs %s', async (_, query) => {
    ;(navigator.locks as unknown as { query: unknown }).query = query
    await lose()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(ringing()).toBe(1)
  })

  it('never rings for a sound that is just arriving late, but does if it never comes', async () => {
    const late = await lose(true)
    late.on.value = true
    await vi.advanceTimersByTimeAsync(3_000)
    late.lostSince.value = null
    await vi.advanceTimersByTimeAsync(20_000)
    expect(started()).toBe(0)
    const never = await lose(true)
    never.on.value = true
    await vi.advanceTimersByTimeAsync(GRACE_MS + 2_000)
    expect(ringing()).toBe(1)
  })
})
